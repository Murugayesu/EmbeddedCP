/**
 * Restarting the firmware through a debug probe, without touching flash.
 *
 * Takes only the probe: a serial monitor on the board stays open on purpose, since
 * reading the boot output is usually why a reset was wanted. Needs probe-rs;
 * OpenOCD is a flashing fallback only.
 * [R] probe-rs has never been run here; only its source was read.
 */

import { z } from 'zod';
import { isEmbeddedError } from '../../../core/errors.js';
import { displayCommand } from '../../../core/process/runner.js';
import type { ToolRegistrar } from '../../../mcp/registrar.js';
import type { ResetMethod } from '../argv.js';
import { resetArgv } from '../argv.js';
import { unsupportedFlag } from '../errors.js';
import type { ProbeToolDeps, ResolvedProbe } from './common.js';
import {
  acquireProbe,
  connectUnderResetField,
  isDryRun,
  leaseKey,
  probeField,
  protocolField,
  resolveProbe,
  speedField,
} from './common.js';

const RESET_TIMEOUT_MS = 30_000;

interface ResetData {
  executed: boolean;
  method?: ResetMethod;
  probe?: string;
  probeSource: ResolvedProbe['source'];
  args: string[];
  display: string;
  notes: string[];
}

export function registerResetTool(reg: ToolRegistrar, deps: ProbeToolDeps): void {
  reg.tool({
    name: 'probe_reset',
    title: 'Reset a chip through a debug probe',
    description:
      'Resets the target so the firmware starts again; flash is not changed. An open serial monitor ' +
      'keeps running. Needs probe-rs, and the probe named by `probe`.',
    input: z.object({
      method: z
        .enum(['core', 'pin'])
        .optional()
        .describe(
          'core resets over the debug link; pin pulses the reset line, which must be wired.',
        ),
      chip: z.string().optional().describe('Chip name, if detection needs help.'),
      probe: probeField,
      protocol: protocolField,
      speedKHz: speedField,
      connectUnderReset: connectUnderResetField,
    }),
    destructive: 'normal',
    output: z.object({
      executed: z.boolean(),
      method: z.enum(['core', 'pin']).optional(),
      probe: z.string().optional(),
      probeSource: z.enum(['argument', 'detected', 'unresolved']),
      args: z.array(z.string()),
      display: z.string(),
      notes: z.array(z.string()),
    }),
    summarize: (data: ResetData) => summarizeReset(data),
    handler: async (args, tool): Promise<ResetData> => {
      const dryRun = isDryRun(args);
      const cli = await deps.runtime.requireProbeRs();
      const target = await resolveProbe(deps, args.probe, { dryRun, signal: tool.signal });
      const attach = {
        ...(args.chip !== undefined ? { chip: args.chip } : {}),
        ...(target.selector !== undefined ? { selector: target.selector } : {}),
        ...(args.protocol !== undefined ? { protocol: args.protocol } : {}),
        ...(args.speedKHz !== undefined ? { speedKHz: args.speedKHz } : {}),
        ...(args.connectUnderReset === true ? { connectUnderReset: true } : {}),
      };
      const argv = resetArgv({
        ...attach,
        ...(args.method !== undefined ? { method: args.method } : {}),
      });

      const plan: ResetData = {
        executed: false,
        probeSource: target.source,
        args: argv,
        display: displayCommand(cli.path, argv),
        notes: target.notes,
      };
      if (args.method !== undefined) plan.method = args.method;
      if (target.selector !== undefined) plan.probe = target.selector;
      if (dryRun) return plan;

      const lease = await acquireProbe(deps, leaseKey(target.probe ?? {}), 'probe', []);
      try {
        const run = (a: string[]) =>
          deps.runtime.run('probe-rs', cli, a, {
            timeoutMs: RESET_TIMEOUT_MS,
            signal: tool.signal,
            operation: 'reset',
          });
        try {
          await run(argv);
        } catch (err) {
          // probe-rs 0.32's `reset` has no --method and always resets through the
          // core, so for `core` the flag is redundant and dropping it is the same
          // reset. `pin` cannot be emulated, so that one stays an error.
          const refused =
            isEmbeddedError(err, 'VERSION_MISMATCH') &&
            unsupportedFlag(err.stderrTail ?? '') === '--method';
          if (!refused || args.method !== 'core') throw err;
          const without = resetArgv({ ...attach });
          await run(without);
          return {
            ...plan,
            args: without,
            display: displayCommand(cli.path, without),
            notes: [
              ...plan.notes,
              'This probe-rs has no --method for reset and resets through the core, which is what method: core asks for, so the flag was dropped.',
            ],
            executed: true,
          };
        }
        return { ...plan, executed: true };
      } finally {
        await lease.release();
      }
    },
  });
}

function summarizeReset(data: ResetData): string {
  const probe = data.probe ?? 'whichever single probe is attached when it runs';
  if (!data.executed) {
    return [
      `Dry run. Would reset through ${probe}.`,
      ...data.notes,
      `Command: ${data.display}`,
    ].join('\n');
  }
  return `Reset through ${probe}; the firmware is starting again.`;
}
