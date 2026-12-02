/**
 * Writing firmware through a debug probe, for chips no vendor tool here covers.
 *
 * The backend is chosen once, before anything runs, and never swapped after a
 * failure: flashing with a second tool after the first failed halfway would hide
 * what happened. probe-rs is primary. OpenOCD is the fallback, and it asks more of
 * the caller because it cannot list probes: it opens the first one matching the
 * interface, which is how a board gets overwritten by accident. So it needs the
 * interface named, and either the probe's serial or `anyProbe: true` as a stated
 * choice; nothing is inferred on that path.
 *
 * Every address the file would write is checked against protected memory first, so
 * a backend is never even chosen for a file that reaches option bytes or UICR.
 *
 * `dryRun` resolves all of it and returns the exact command, without a lease.
 *
 * [R] probe-rs has never been run, and OpenOCD's `program` has never completed
 * against a chip. See `argv.ts` and `openocd.ts` for what was and was not verified.
 */

import fs from 'node:fs/promises';
import { z } from 'zod';
import { EmbeddedError, isEmbeddedError } from '../../../core/errors.js';
import { assertFirmwareAllowed } from '../../../core/firmware/guard.js';
import { targetFromNames } from '../../../core/firmware/protected.js';
import { displayCommand } from '../../../core/process/runner.js';
import type { ToolRegistrar } from '../../../mcp/registrar.js';
import { resolveInsideRoots } from '../../arduino/index.js';
import type { FirmwareFormat } from '../argv.js';
import { assertChip, FIRMWARE_FORMATS, resolveAddress } from '../argv.js';
import type { BackendName } from '../errors.js';
import { OPENOCD_INTERFACES } from '../openocd.js';
import { compactOutput, parseFinished, parseProgramOutcome } from '../parse.js';
import type { ProbeToolDeps, ResolvedProbe, SuspendedSession } from './common.js';
import {
  acquireProbe,
  connectUnderResetField,
  isDryRun,
  probeField,
  protocolField,
  speedField,
  stateAfterRelease,
} from './common.js';
import type { FlashArgs, Plan } from './flash-plan.js';
import { chooseBackend, openocdPlan, probeRsPlan } from './flash-plan.js';

/** A 2 MB part over a slow clock with verify takes a few minutes on a CMSIS-DAP. */
const FLASH_TIMEOUT_MS = 300_000;
const RESET_TIMEOUT_MS = 30_000;

interface FlashData {
  executed: boolean;
  backend: BackendName;
  file: string;
  format: FirmwareFormat;
  chip: string;
  address?: string;
  probe?: string;
  probeSource: ResolvedProbe['source'];
  verify: boolean;
  reset: boolean;
  args: string[];
  resetArgs?: string[];
  display: string;
  notes: string[];
  durationMs?: number;
  /** Set when the tool itself reported the verify passing. */
  verified?: boolean;
  resetPerformed?: boolean;
  warnings?: string[];
  output?: string;
  suspendedSessions?: SuspendedSession[];
}

export function registerFlashTool(reg: ToolRegistrar, deps: ProbeToolDeps): void {
  reg.tool({
    name: 'probe_flash',
    title: 'Flash firmware through a debug probe',
    output: z.object({
      executed: z.boolean(),
      backend: z.enum(['probe-rs', 'openocd']),
      file: z.string(),
      format: z.enum(['.elf', '.hex', '.bin']),
      chip: z.string(),
      address: z.string().optional(),
      probe: z.string().optional(),
      probeSource: z.enum(['argument', 'detected', 'unresolved']),
      verify: z.boolean(),
      reset: z.boolean(),
      args: z.array(z.string()),
      resetArgs: z.array(z.string()).optional(),
      display: z.string(),
      notes: z.array(z.string()),
      durationMs: z.number().optional(),
      verified: z.boolean().optional(),
      resetPerformed: z.boolean().optional(),
      warnings: z.array(z.string()).optional(),
      output: z.string().optional(),
      suspendedSessions: z
        .array(z.object({ sessionId: z.string(), stateAfter: z.string() }))
        .optional(),
    }),
    description:
      'Writes a .elf, .hex or .bin file through any debug probe, for chips such as nRF52/53/91, ' +
      'RP2040/RP2350, SAM and LPC, and for STM32 without ST tools. A .bin needs `address`. Any file ' +
      'that would write option bytes, OTP, UICR or FICR is refused. Uses probe-rs, or OpenOCD when ' +
      'probe-rs is missing, which needs openocdInterface plus the probe serial or anyProbe: true. ' +
      'Call with dryRun: true first to see the exact command and target.',
    input: z.object({
      file: z.string().min(1).describe('Firmware file inside a project directory.'),
      chip: z
        .string()
        .min(1)
        .describe('Chip name, e.g. STM32F407VGTx, nRF52840_xxAA or RP2040. See probe_info.'),
      address: z.string().optional().describe('Load address in hex, only for a .bin file.'),
      verify: z.boolean().optional().describe('Read back and compare after writing. Default true.'),
      reset: z.boolean().optional().describe('Start the new firmware afterwards. Default true.'),
      probe: probeField,
      protocol: protocolField,
      speedKHz: speedField,
      connectUnderReset: connectUnderResetField,
      backend: z
        .enum(['auto', 'probe-rs', 'openocd'])
        .optional()
        .describe('auto uses probe-rs if installed, otherwise OpenOCD. Default auto.'),
      openocdInterface: z
        .enum(OPENOCD_INTERFACES)
        .optional()
        .describe('OpenOCD only: which kind of probe. Never guessed.'),
      openocdTarget: z
        .string()
        .optional()
        .describe(
          'OpenOCD only: bare config name, e.g. stm32f4x. Worked out from chip when known.',
        ),
      anyProbe: z
        .boolean()
        .optional()
        .describe(
          'OpenOCD only: accept the first matching probe it opens, when no serial is given. ' +
            'Only safe with exactly one board attached.',
        ),
    }),
    destructive: 'normal',
    summarize: (data: FlashData) => summarizeFlash(data),
    handler: async (args, tool): Promise<FlashData> => {
      const chip = assertChip(args.chip);
      const file = await resolveInsideRoots(args.file, deps.ctx.config.projectRoots, {
        label: 'file',
      });
      const format = await firmwareFormat(file, deps.ctx.os.path.extname(file));
      const address = resolveAddress(format, args.address, chip);
      await assertFirmwareAllowed({
        file,
        extension: format,
        address,
        target: targetFromNames([chip, args.openocdTarget]),
      });
      const dryRun = isDryRun(args);

      const request: FlashArgs = {
        chip,
        file,
        format,
        address,
        verify: args.verify ?? true,
        reset: args.reset ?? true,
        probe: args.probe,
        protocol: args.protocol,
        speedKHz: args.speedKHz,
        connectUnderReset: args.connectUnderReset,
        openocdInterface: args.openocdInterface,
        openocdTarget: args.openocdTarget,
        anyProbe: args.anyProbe,
      };
      const backend = await chooseBackend(deps, args.backend ?? 'auto', request);
      const plan =
        backend.name === 'probe-rs'
          ? await probeRsPlan(deps, backend.tool, request, { dryRun, signal: tool.signal })
          : await openocdPlan(deps, backend.tool, request);

      const planned: FlashData = {
        executed: false,
        backend: plan.backend,
        file,
        format,
        chip,
        probeSource: plan.probeSource,
        verify: request.verify,
        reset: request.reset,
        args: plan.args,
        display: displayCommand(plan.tool.path, plan.args),
        notes: plan.notes,
      };
      if (address !== undefined) planned.address = address;
      if (plan.probe !== undefined) planned.probe = plan.probe;
      if (plan.resetArgs) planned.resetArgs = plan.resetArgs;
      if (dryRun) return planned;

      return await execute(deps, plan, planned, tool.signal);
    },
  });
}

async function firmwareFormat(file: string, extension: string): Promise<FirmwareFormat> {
  const ext = extension.toLowerCase();
  const known = FIRMWARE_FORMATS.find((f) => f === ext);
  if (!known) {
    throw new EmbeddedError(
      'ARTIFACT_INVALID',
      `\`${file}\` is not a firmware file this tool takes.`,
      {
        remediation: [`Pass one of: ${FIRMWARE_FORMATS.join(', ')}.`],
        details: { file },
      },
    );
  }
  const stat = await fs.stat(file);
  if (!stat.isFile() || stat.size === 0) {
    throw new EmbeddedError('ARTIFACT_INVALID', `\`${file}\` is empty or not a file.`, {
      remediation: ['Rebuild the project; an interrupted link can leave an empty output.'],
      details: { file, size: stat.size },
    });
  }
  return known;
}

async function execute(
  deps: ProbeToolDeps,
  plan: Plan,
  planned: FlashData,
  signal: AbortSignal,
): Promise<FlashData> {
  const lease = await acquireProbe(deps, plan.key, 'flash', plan.related);
  const started = Date.now();
  const warnings: string[] = [];
  const data: FlashData = { ...planned, executed: true };
  try {
    const { stdout, stderr } = await deps.runtime.run(plan.backend, plan.tool, plan.args, {
      timeoutMs: FLASH_TIMEOUT_MS,
      signal,
      operation: 'flash',
      ...(plan.cwd ? { cwd: plan.cwd } : {}),
    });
    const output = `${stdout}\n${stderr}`;
    data.output = compactOutput(output);
    if (plan.backend === 'openocd') {
      const outcome = parseProgramOutcome(output);
      if (planned.verify) data.verified = outcome.verified;
      if (planned.reset) data.resetPerformed = outcome.reset;
    } else if (parseFinished(output) === undefined) {
      warnings.push('probe-rs exited cleanly but did not print its usual finish line.');
    }
    if (plan.resetArgs) {
      // The image is already in; a failed reset is a warning, not a failed flash.
      try {
        await deps.runtime.run(plan.backend, plan.tool, plan.resetArgs, {
          timeoutMs: RESET_TIMEOUT_MS,
          signal,
          operation: 'reset',
        });
        data.resetPerformed = true;
      } catch (err) {
        if (!isEmbeddedError(err)) throw err;
        data.resetPerformed = false;
        warnings.push(`The firmware was written, but the reset failed: ${err.message}`);
      }
    }
  } finally {
    // Released on failure too: a failed flash is when the boot log matters most.
    await lease.release();
  }
  data.durationMs = Date.now() - started;
  if (warnings.length > 0) data.warnings = warnings;
  if (lease.suspendedSessions.length > 0) {
    data.suspendedSessions = stateAfterRelease(deps, lease.suspendedSessions);
  }
  return data;
}

function summarizeFlash(data: FlashData): string {
  const via = data.probe ?? 'whichever single probe is attached when it runs';
  if (!data.executed) {
    return [
      'Dry run. Nothing was written to the chip.',
      `Would flash ${data.file}${data.address ? ` at ${data.address}` : ''} to ${data.chip} through ${via}, using ${data.backend}.`,
      ...data.notes,
      `Command: ${data.display}`,
      'Call again without dryRun to run it.',
    ].join('\n');
  }
  const lines = [
    `Flashed ${data.file} to ${data.chip} through ${via} with ${data.backend} in ${Math.round((data.durationMs ?? 0) / 1000)}s.`,
  ];
  if (data.verify) {
    lines.push(
      data.verified === false
        ? 'Verify was requested; the tool did not report its result.'
        : 'Verified: the flash reads back identical.',
    );
  }
  lines.push(data.resetPerformed ? 'The chip was reset.' : 'The chip was not reset.');
  for (const s of data.suspendedSessions ?? []) {
    lines.push(`Serial session ${s.sessionId} was paused and is now ${s.stateAfter}.`);
  }
  lines.push(...(data.warnings ?? []));
  return lines.join('\n');
}
