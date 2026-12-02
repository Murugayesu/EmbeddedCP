/**
 * Resetting an STM32 without touching its flash.
 *
 * Attaches in hot-plug mode by default, so the attach itself does not reset or
 * halt the chip before the reset that was asked for. Takes only the probe: a
 * serial monitor on the board's VCP stays open on purpose, since reading the
 * boot output is usually why a reset was wanted.
 *
 * Over a bootloader `port` there is no reset line or debug link, so "reset"
 * becomes a jump out of the ROM bootloader into the application. [R]
 */

import { z } from 'zod';
import type { ToolRegistrar } from '../../../mcp/registrar.js';
import type { ResetKind } from '../argv.js';
import { resetArgv } from '../argv.js';
import type { ResolvedTarget, Stm32ToolDeps } from './common.js';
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
  targetLabel,
} from './common.js';

const RESET_TIMEOUT_MS = 30_000;

interface ResetData {
  executed: boolean;
  kind: ResetKind;
  target: string;
  probe?: string;
  probeSource: ResolvedTarget['source'];
  board?: string;
  args: string[];
  display: string;
  notes: string[];
  output?: string;
}

export function registerResetTool(reg: ToolRegistrar, deps: Stm32ToolDeps): void {
  reg.tool({
    name: 'stm32_reset',
    title: 'Reset an STM32',
    output: z.object({
      executed: z.boolean(),
      kind: z.enum(['software', 'hardware']),
      target: z.string(),
      probe: z.string().optional(),
      probeSource: z.enum(['argument', 'detected', 'unresolved']),
      board: z.string().optional(),
      args: z.array(z.string()),
      display: z.string(),
      notes: z.array(z.string()),
      output: z.string().optional(),
    }),
    description:
      'Resets the chip through the ST-Link so the firmware starts again; flash is not changed. ' +
      'software (default) resets the core over SWD; hardware pulses NRST, which must be wired ' +
      '(always on a Nucleo, often not on a Blue Pill dongle). An open serial monitor keeps running. ' +
      'With a bootloader `port`, it leaves the ROM bootloader and starts the application instead.',
    input: z.object({
      kind: z
        .enum(['software', 'hardware'])
        .optional()
        .describe('software resets over SWD; hardware pulses the NRST pin. Default software.'),
      probe: probeField,
      frequencyKHz: frequencyField,
      connectMode: connectModeField,
      accessPort: accessPortField,
      port: portField,
      baudRate: baudRateField,
    }),
    destructive: 'normal',
    summarize: (data: ResetData) => summarizeReset(data),
    handler: async (args, tool): Promise<ResetData> => {
      const dryRun = isDryRun(args);
      const cli = await deps.runtime.requireProgrammer();
      const target = await resolveTarget(deps, args, { dryRun, signal: tool.signal });
      const kind = args.kind ?? 'software';
      const argv = resetArgv(connectOptions(target, args, 'hotplug'), kind);

      const plan: ResetData = {
        executed: false,
        kind,
        target: targetLabel(target),
        probeSource: target.source,
        args: argv,
        display: deps.runtime.display(cli.path, argv),
        notes: target.notes,
      };
      if (target.serial !== undefined) plan.probe = target.serial;
      if (target.probe?.boardName) plan.board = target.probe.boardName;
      if (dryRun) return plan;

      const lease = await acquireDevice(deps, target, 'probe');
      try {
        const { stdout } = await deps.runtime.run(argv, {
          timeoutMs: RESET_TIMEOUT_MS,
          signal: tool.signal,
          operation: 'reset',
          connectMode: args.connectMode ?? 'hotplug',
        });
        return {
          ...plan,
          executed: true,
          output: stdout.trim().split(/\r?\n/).slice(-4).join('\n'),
        };
      } finally {
        await lease.release();
      }
    },
  });
}

function summarizeReset(data: ResetData): string {
  const target = data.target;
  if (!data.executed) {
    return [
      `Dry run. Would perform a ${data.kind} reset through ${target}.`,
      ...data.notes,
      `Command: ${data.display}`,
    ].join('\n');
  }
  return `Performed a ${data.kind} reset through ${target}; the firmware is starting again.`;
}
