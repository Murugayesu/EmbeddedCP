/**
 * Erasing STM32 flash.
 *
 * `high` on the destructive scale: it needs `confirm: true`, and supports a
 * dry run that shows the exact sectors and command. Erasing the whole chip is a
 * second, separate permission: refused unless the operator has set
 * EMBEDDED_MCP_ALLOW_MASS_ERASE, because no confirmation a model can relay
 * substitutes for the person deciding in advance that it is ever acceptable.
 *
 * Readout-protection regression, which also erases everything, is not offered
 * at all; the error for a protected chip tells the person how to do it.
 *
 * Over an ST-Link, the real run first asks the chip what it is and checks the
 * codes against the device table, under the same lease. Sector 5 is 128 KB on an
 * F4 and 1 KB on an F1, so a number that was right for the last board is the
 * mistake to catch before anything is erased, not after. A dry run does not
 * attach, so it cannot do this. Over a bootloader port the check is skipped: the
 * UART bootloader answers one session per reset.
 */

import { z } from 'zod';
import { EmbeddedError } from '../../../core/errors.js';
import type { ToolRegistrar } from '../../../mcp/registrar.js';
import type { EraseTarget } from '../argv.js';
import { eraseArgv, infoArgv, MAX_SECTOR_CODE, MAX_SECTORS, normalizeSectors } from '../argv.js';
import type { SectorLocation } from '../devices.js';
import {
  checkSectors,
  DEVICE_TABLE_SOURCE,
  eraseUnit,
  familyNotes,
  findDevice,
} from '../devices.js';
import { parseDeviceInfo, warningLines } from '../parse.js';
import type { ConnectArgs, ResolvedTarget, Stm32ToolDeps, SuspendedSession } from './common.js';
import {
  accessPortField,
  acquireDevice,
  baudRateField,
  connectModeField,
  connectOptions,
  frequencyField,
  isDryRun,
  portField,
  probeField,
  resolveTarget,
  stateAfterRelease,
  summarizeSessions,
  targetLabel,
  vcpNote,
} from './common.js';

/** A full erase of a 2 MB part takes tens of seconds; sector erases far less. */
const ERASE_TIMEOUT_MS = 300_000;
const IDENTIFY_TIMEOUT_MS = 45_000;

interface EraseData {
  executed: boolean;
  scope: 'all' | 'sectors';
  sectors?: number[];
  /** Where each erased code really was, on chips the device table knows. */
  erased?: SectorLocation[];
  target: string;
  probe?: string;
  probeSource: ResolvedTarget['source'];
  board?: string;
  vcpPorts: string[];
  args: string[];
  display: string;
  notes: string[];
  durationMs?: number;
  warnings?: string[];
  output?: string;
  suspendedSessions?: SuspendedSession[];
}

export function registerEraseTool(reg: ToolRegistrar, deps: Stm32ToolDeps): void {
  reg.tool({
    name: 'stm32_erase',
    title: 'Erase STM32 flash',
    output: z.object({
      executed: z.boolean(),
      scope: z.enum(['all', 'sectors']),
      sectors: z.array(z.number()).optional(),
      erased: z
        .array(z.object({ code: z.number(), address: z.number(), sizeBytes: z.number() }))
        .optional(),
      target: z.string(),
      probe: z.string().optional(),
      probeSource: z.enum(['argument', 'detected', 'unresolved']),
      board: z.string().optional(),
      vcpPorts: z.array(z.string()),
      args: z.array(z.string()),
      display: z.string(),
      notes: z.array(z.string()),
      durationMs: z.number().optional(),
      warnings: z.array(z.string()).optional(),
      output: z.string().optional(),
      suspendedSessions: z
        .array(z.object({ sessionId: z.string(), stateAfter: z.string() }))
        .optional(),
    }),
    description:
      'Erases flash sectors (or pages, on families that use pages) by number, or the whole chip ' +
      'with all: true. Numbering differs by family, so call stm32_info first: it lists the codes ' +
      'and addresses for the attached chip, and codes the chip does not have are refused. ' +
      'Whole-chip erase is refused unless the server was started with ' +
      'EMBEDDED_MCP_ALLOW_MASS_ERASE=1. Cannot be undone. Call with dryRun: true first.',
    input: z.object({
      sectors: z
        .array(z.number().int().min(0).max(MAX_SECTOR_CODE))
        .max(MAX_SECTORS)
        .optional()
        .describe('Sector or page numbers as STM32CubeProgrammer numbers them, e.g. [1, 2].'),
      all: z.boolean().optional().describe('Erase the entire flash. Needs the mass-erase setting.'),
      probe: probeField,
      frequencyKHz: frequencyField,
      connectMode: connectModeField,
      accessPort: accessPortField,
      port: portField,
      baudRate: baudRateField,
    }),
    destructive: 'high',
    summarize: (data: EraseData) => summarizeErase(data),
    handler: async (args, tool): Promise<EraseData> => {
      const erase = eraseTarget(args, deps.ctx.config.safety.allowMassErase);
      const dryRun = isDryRun(args);
      const cli = await deps.runtime.requireProgrammer();
      const target = await resolveTarget(deps, args, { dryRun, signal: tool.signal });
      const argv = eraseArgv(connectOptions(target, args), erase);

      const notes = [...target.notes];
      const held = vcpNote(target);
      if (held) notes.push(held);
      if (dryRun && erase.kind === 'sectors') {
        notes.push(
          target.bootloader
            ? 'Over a bootloader port these numbers are not checked against the chip; confirm them with stm32_info first.'
            : 'A dry run does not attach, so these numbers are checked against the chip only on the real run.',
        );
      }
      const plan: EraseData = {
        executed: false,
        scope: erase.kind,
        target: targetLabel(target),
        probeSource: target.source,
        vcpPorts: target.vcp.ports,
        args: argv,
        display: deps.runtime.display(cli.path, argv),
        notes,
      };
      if (erase.kind === 'sectors') plan.sectors = erase.sectors;
      if (target.serial !== undefined) plan.probe = target.serial;
      if (target.probe?.boardName) plan.board = target.probe.boardName;
      if (dryRun) return plan;

      const lease = await acquireDevice(deps, target, 'flash');
      const started = Date.now();
      let stdout: string;
      let checked: Preflight = { notes: [] };
      try {
        if (!target.bootloader) {
          checked = await preflight(deps, target, args, erase, tool.signal);
        }
        ({ stdout } = await deps.runtime.run(argv, {
          timeoutMs: ERASE_TIMEOUT_MS,
          signal: tool.signal,
          operation: 'erase',
          ...(args.connectMode ? { connectMode: args.connectMode } : {}),
        }));
      } finally {
        await lease.release();
      }

      const data: EraseData = {
        ...plan,
        notes: [...plan.notes, ...checked.notes],
        ...(checked.located ? { erased: checked.located } : {}),
        executed: true,
        durationMs: Date.now() - started,
        output: stdout.trim().split(/\r?\n/).slice(-8).join('\n'),
      };
      const warnings = warningLines(stdout);
      if (warnings.length > 0) data.warnings = warnings;
      if (lease.suspendedSessions.length > 0) {
        data.suspendedSessions = stateAfterRelease(deps, lease.suspendedSessions);
      }
      return data;
    },
  });
}

interface Preflight {
  located?: SectorLocation[];
  notes: string[];
}

/** Identifies the chip and refuses codes it does not have, before anything is erased. */
async function preflight(
  deps: Stm32ToolDeps,
  target: ResolvedTarget,
  args: ConnectArgs,
  erase: EraseTarget,
  signal: AbortSignal,
): Promise<Preflight> {
  const argv = infoArgv(connectOptions(target, args, 'hotplug'), { optionBytes: false });
  const { stdout } = await deps.runtime.run(argv, {
    timeoutMs: IDENTIFY_TIMEOUT_MS,
    signal,
    operation: 'connect',
    connectMode: args.connectMode ?? 'hotplug',
  });
  const info = parseDeviceInfo(stdout);
  const device = findDevice(info.deviceId);
  if (!device) {
    return {
      notes: [
        `Device id ${info.deviceId ?? 'unknown'} is not in the table from ${DEVICE_TABLE_SOURCE}, so the numbers could not be checked.`,
      ],
    };
  }
  if (device.layouts.length === 0) {
    throw new EmbeddedError('INVALID_ARGUMENT', `${device.name} has no internal flash to erase.`, {
      remediation: familyNotes(device),
      details: { deviceId: info.deviceId },
    });
  }
  const notes = familyNotes(device);
  if (erase.kind === 'all') return { notes };

  const check = checkSectors(device, info.flashSizeBytes, erase.sectors);
  if (check.invalid.length > 0) {
    const unit = eraseUnit(device);
    throw new EmbeddedError(
      'INVALID_ARGUMENT',
      `This ${device.name} has no ${unit} ${check.invalid.join(', ')}. Nothing was erased.`,
      {
        hint: `${unit} numbers differ between STM32 families.`,
        remediation: [`Valid ${unit}s here: ${check.validRanges.join(' or ')}.`],
        details: { deviceId: info.deviceId, invalid: check.invalid },
      },
    );
  }
  if (check.ambiguous.length > 0) {
    notes.push(
      `${check.ambiguous.join(', ')} sit at different addresses depending on the dual-bank option byte; read the option bytes with stm32_info to tell which.`,
    );
  }
  return { located: check.located, notes };
}

/** Exactly one of `sectors` and `all`; the schema cannot say so without a root combinator. */
export function eraseTarget(
  args: { sectors?: number[] | undefined; all?: boolean | undefined },
  allowMassErase: boolean,
): EraseTarget {
  const wantsAll = args.all === true;
  const hasSectors = args.sectors !== undefined && args.sectors.length > 0;
  if (wantsAll === hasSectors) {
    throw new EmbeddedError(
      'INVALID_ARGUMENT',
      wantsAll ? 'Give either `sectors` or `all: true`, not both.' : 'Nothing to erase was given.',
      {
        remediation: [
          'Pass `sectors` with the sector or page numbers to erase, or `all: true` for the whole chip.',
        ],
      },
    );
  }
  if (!wantsAll) return { kind: 'sectors', sectors: normalizeSectors(args.sectors ?? []) };
  if (!allowMassErase) {
    throw new EmbeddedError(
      'PERMISSION_DENIED',
      'Erasing the whole chip is disabled on this server.',
      {
        hint: 'Mass erase destroys every byte of flash, including any bootloader or stored data.',
        remediation: [
          'Erase only the sectors that need it with `sectors`; flashing a new image erases what it needs by itself.',
          'If whole-chip erase is genuinely wanted, the person running this server can set EMBEDDED_MCP_ALLOW_MASS_ERASE=1 and restart the MCP host.',
        ],
      },
    );
  }
  return { kind: 'all' };
}

function summarizeErase(data: EraseData): string {
  const what =
    data.scope === 'all' ? 'the entire flash' : `sector(s) ${(data.sectors ?? []).join(', ')}`;
  const target = data.target;
  if (!data.executed) {
    return [
      'Dry run. Nothing was erased.',
      `Would erase ${what} through ${target}. This cannot be undone.`,
      ...data.notes,
      `Command: ${data.display}`,
      'Call again with confirm: true and without dryRun to run it.',
    ].join('\n');
  }
  return [
    `Erased ${what} through ${target} in ${Math.round((data.durationMs ?? 0) / 1000)}s.`,
    ...(data.erased ?? []).map(
      (s) => `  ${s.code}: 0x${s.address.toString(16).toUpperCase()}, ${s.sizeBytes} bytes`,
    ),
    ...data.notes,
    ...summarizeSessions(data.suspendedSessions, data.vcpPorts),
    ...(data.warnings ?? []),
  ].join('\n');
}
