/**
 * Erasing an ESP chip's entire flash.
 *
 * Tier `high`: it destroys the application, the bootloader, the partition
 * table and every byte of NVS (stored Wi-Fi credentials, calibration data),
 * and cannot be undone. The registrar requires `confirm: true`; `dryRun`
 * reports the exact command and target without taking a port lease.
 *
 * esptool's `--force` is never passed: without it esptool refuses to erase a
 * chip with secure boot or flash encryption enabled, which is the refusal this
 * server wants (verified: `--force` is the only override, in 4.12 and 5.0).
 */

import { z } from 'zod';
import { toCliPath } from '../../../core/os/ports.js';
import { displayCommand } from '../../../core/process/runner.js';
import type { ToolRegistrar } from '../../../mcp/registrar.js';
import { eraseFlashArgv } from '../argv.js';
import type { SuspendedSession } from '../device.js';
import { describeSessions, runOnDevice } from '../device.js';
import type { PortSource } from '../ports.js';
import { resolveEspPort } from '../ports.js';
import type { EspToolDeps } from './deps.js';
import { CHIP, isDryRun, PORT } from './deps.js';

/** A 16 MB chip erase takes well over a minute on the ROM loader. */
const ERASE_TIMEOUT_MS = 300_000;

interface EraseData {
  executed: boolean;
  port: string;
  portSource: PortSource;
  args: string[];
  command: string;
  durationMs?: number;
  suspendedSessions?: SuspendedSession[];
  outputTail?: string;
}

export function registerEraseTool(reg: ToolRegistrar, deps: EspToolDeps): void {
  reg.tool({
    name: 'esp_erase_flash',
    title: 'Erase the whole flash of an ESP chip',
    description:
      'Erases the entire flash: firmware, bootloader, partition table and all stored data ' +
      '(NVS, Wi-Fi credentials). The board will not boot until flashed again. Requires ' +
      'confirm: true; call with dryRun: true first to show the user the target port.',
    destructive: 'high',
    input: z.object({
      port: PORT,
      chip: CHIP.optional(),
    }),
    summarize: (data: EraseData) => summarizeErase(data),
    handler: async (args, tool): Promise<EraseData> => {
      const esptool = await deps.runtime.esptool();
      const resolved = await resolveEspPort(deps.ctx, args.port);
      const argv = eraseFlashArgv(esptool.dialect, {
        port: toCliPath(resolved.port),
        before: 'default-reset',
        after: 'hard-reset',
        ...(args.chip ? { chip: args.chip } : {}),
      });
      const plan: EraseData = {
        executed: false,
        port: resolved.port,
        portSource: resolved.source,
        args: argv,
        command: displayCommand(esptool.tool.path, argv),
      };
      if (isDryRun(args)) return plan;

      const started = Date.now();
      // [R] Argv verified against esptool 4.12 and 5.0 --help; never yet run against a board.
      const run = await runOnDevice(deps.ctx, tool, {
        port: resolved.port,
        purpose: 'flash',
        esptool,
        argv,
        timeoutMs: ERASE_TIMEOUT_MS,
        operation: 'erase',
      });
      const data: EraseData = {
        ...plan,
        executed: true,
        durationMs: Date.now() - started,
        outputTail: run.output.trim().split(/\r?\n/).slice(-4).join('\n'),
      };
      if (run.suspendedSessions.length > 0) data.suspendedSessions = run.suspendedSessions;
      return data;
    },
  });
}

function summarizeErase(data: EraseData): string {
  if (!data.executed) {
    return [
      'Dry run. Nothing was erased.',
      `Would erase the entire flash of the chip on ${data.port}` +
        `${data.portSource === 'detected' ? ' (inferred: the only ESP-style USB serial port)' : ''}.`,
      `Command: ${data.command}`,
      'Call again with confirm: true and dryRun omitted to erase it. This cannot be undone.',
    ].join('\n');
  }
  return [
    `Erased the flash of the chip on ${data.port} in ${Math.round((data.durationMs ?? 0) / 1000)}s. It will not boot until flashed again (esp_flash).`,
    ...describeSessions(data.port, data.suspendedSessions ?? []),
  ].join('\n');
}
