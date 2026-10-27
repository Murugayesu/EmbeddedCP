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
 */

import { z } from 'zod';
import { EmbeddedError } from '../../../core/errors.js';
import type { ToolRegistrar } from '../../../mcp/registrar.js';
import type { EraseTarget } from '../argv.js';
import { eraseArgv, MAX_SECTOR_CODE, MAX_SECTORS, normalizeSectors } from '../argv.js';
import { warningLines } from '../parse.js';
import type { ResolvedTarget, Stm32ToolDeps, SuspendedSession } from './common.js';
import {
  acquireDevice,
  connectModeField,
  connectOptions,
  frequencyField,
  isDryRun,
  probeField,
  resolveTarget,
  stateAfterRelease,
  summarizeSessions,
  vcpNote,
} from './common.js';

/** A full erase of a 2 MB part takes tens of seconds; sector erases far less. */
const ERASE_TIMEOUT_MS = 300_000;

interface EraseData {
  executed: boolean;
  scope: 'all' | 'sectors';
  sectors?: number[];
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
    description:
      'Erases flash sectors (or pages, on families that use pages) by number, or the whole chip ' +
      'with all: true. Whole-chip erase is refused unless the server was started with ' +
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
      const plan: EraseData = {
        executed: false,
        scope: erase.kind,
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
      try {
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
  const target = data.probe
    ? `ST-Link ${data.probe}${data.board ? ` (${data.board})` : ''}`
    : 'whichever single ST-Link is attached when it runs';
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
    ...summarizeSessions(data.suspendedSessions, data.vcpPorts),
    ...(data.warnings ?? []),
  ].join('\n');
}
