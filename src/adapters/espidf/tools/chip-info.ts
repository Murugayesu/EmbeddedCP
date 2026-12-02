/**
 * Identifying the connected chip: model, revision, MAC, crystal and flash size.
 *
 * Tier `none`, deliberately. It writes nothing and changes no persistent state,
 * so gating it behind confirmation would only teach a model to pass
 * `confirm: true` reflexively. It is not read-only in the annotation sense,
 * though: entering download mode resets the chip, interrupting whatever it was
 * running, and the reset back to the application at the end restarts it. It
 * runs under a 'probe' lease so an open monitor is paused rather than fought.
 */

import { z } from 'zod';
import { toCliPath } from '../../../core/os/ports.js';
import type { ToolRegistrar } from '../../../mcp/registrar.js';
import { flashIdArgv, romLoaderConnection } from '../argv.js';
import { assertResetModes, chipFromDescription, ESP8266_NOT_IDF_REMEDIATION } from '../chips.js';
import type { SuspendedSession } from '../device.js';
import { describePortMove, describeRomLoader, describeSessions, runOnDevice } from '../device.js';
import type { ChipInfo } from '../parse-esptool.js';
import { parseChipInfo } from '../parse-esptool.js';
import type { PortSource } from '../ports.js';
import { assertPortChosen, resolveEspPort } from '../ports.js';
import type { EspToolDeps } from './deps.js';
import { AFTER, BEFORE, CHIP, PORT } from './deps.js';

const PROBE_TIMEOUT_MS = 60_000;

interface ChipInfoData extends ChipInfo {
  port: string;
  portSource: PortSource;
  esptool: { version?: string; dialect: string };
  command: string;
  /** Chip name for esp_set_target and `chip` arguments, e.g. `esp32s3` or `esp8266`. */
  target?: string;
  /** The port a native-USB board came back on, when that is not `port`. */
  portAfter?: string;
  suspendedSessions?: SuspendedSession[];
  /** Set when the stub got no answer and the ROM loader was used instead. */
  romLoaderRetry?: { reason: string };
}

export function registerChipInfoTool(reg: ToolRegistrar, deps: EspToolDeps): void {
  reg.tool({
    name: 'esp_chip_info',
    title: 'Identify the connected ESP chip',
    output: z.object({
      chip: z.string().optional(),
      revision: z.string().optional(),
      family: z.string().optional(),
      features: z.array(z.string()),
      crystalMHz: z.number().optional(),
      mac: z.string().optional(),
      usbMode: z.string().optional(),
      flashManufacturer: z.string().optional(),
      flashDevice: z.string().optional(),
      flashSize: z.string().optional(),
      secureDownloadMode: z.boolean(),
      port: z.string(),
      portSource: z.enum(['argument', 'config', 'detected']),
      esptool: z.object({ version: z.string().optional(), dialect: z.string() }),
      command: z.string(),
      target: z.string().optional(),
      portAfter: z.string().optional(),
      suspendedSessions: z
        .array(z.object({ sessionId: z.string(), stateAfter: z.string() }))
        .optional(),
      romLoaderRetry: z.object({ reason: z.string() }).optional(),
    }),
    description:
      'Connects with esptool and reports the chip model and revision, features, crystal, ' +
      'MAC address and detected flash size. Writes nothing, but resets the chip (it restarts ' +
      'its firmware afterwards). Use it to check which chip a board carries before esp_set_target.',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    input: z.object({
      port: PORT,
      chip: CHIP.optional(),
      baud: z.number().int().min(9600).max(5_000_000).optional().describe('Connection baud rate.'),
      before: BEFORE,
      after: AFTER,
      noStub: z
        .boolean()
        .optional()
        .describe(
          'Skip the flasher stub and talk to the ROM loader (esptool --no-stub). Slower, but the ' +
            'fix when a native-USB chip (ESP32-C3/S3 USB-Serial-JTAG) fails with "No serial data ' +
            'received". Retried automatically once on such ports.',
        ),
    }),
    summarize: (data: ChipInfoData) => summarizeChip(data),
    handler: async (args, tool): Promise<ChipInfoData> => {
      const reset = {
        before: args.before ?? 'default-reset',
        after: args.after ?? 'hard-reset',
      } as const;
      assertResetModes(args.chip, reset);
      const esptool = await deps.runtime.esptool();
      const resolved = await resolveEspPort(deps.ctx, args.port);
      // Read-only for the flash, but not for the board: connecting resets it.
      assertPortChosen(resolved);
      const connection = {
        port: toCliPath(resolved.port),
        ...reset,
        ...(args.chip ? { chip: args.chip } : {}),
        ...(args.baud ? { baud: args.baud } : {}),
        ...(args.noStub ? { noStub: true } : {}),
      };
      const argv = flashIdArgv(esptool.dialect, connection);
      const fallback = romLoaderConnection(connection);
      // [R] Argv verified against esptool 4.12 and 5.0 --help; never yet run against a board.
      const run = await runOnDevice(deps.ctx, tool, {
        port: resolved.port,
        purpose: 'probe',
        esptool,
        argv,
        timeoutMs: PROBE_TIMEOUT_MS,
        operation: 'chip-info',
        ...(fallback ? { romLoaderArgv: flashIdArgv(esptool.dialect, fallback) } : {}),
      });
      const info = parseChipInfo(run.output);
      const target = args.chip ?? targetFor(info);
      const data: ChipInfoData = {
        ...info,
        ...(target ? { target } : {}),
        port: resolved.port,
        portSource: resolved.source,
        esptool: {
          dialect: esptool.dialect,
          ...(esptool.tool.version ? { version: esptool.tool.version } : {}),
        },
        command: run.result.display,
      };
      if (run.romLoaderRetry) data.romLoaderRetry = run.romLoaderRetry;
      if (run.portAfter) data.portAfter = run.portAfter;
      if (run.suspendedSessions.length > 0) data.suspendedSessions = run.suspendedSessions;
      return data;
    },
  });
}

/**
 * The chip name for a report. `family` is only printed when esptool detected the
 * chip itself, so the part description has to be enough on its own.
 */
export function targetFor(info: Pick<ChipInfo, 'chip' | 'family'>): string | undefined {
  return chipFromDescription(info.family) ?? chipFromDescription(info.chip);
}

function summarizeChip(data: ChipInfoData): string {
  const lines = [
    `${data.chip ?? 'Unknown chip'}${data.revision ? ` (revision ${data.revision})` : ''} on ${data.port}.`,
  ];
  if (data.secureDownloadMode)
    lines.push('The chip is in Secure Download Mode: most details are hidden.');
  if (data.features.length > 0) lines.push(`Features: ${data.features.join(', ')}`);
  if (data.crystalMHz) lines.push(`Crystal: ${data.crystalMHz} MHz`);
  if (data.mac) lines.push(`MAC: ${data.mac}`);
  if (data.flashSize) lines.push(`Flash: ${data.flashSize}`);
  if (data.usbMode) lines.push(`USB mode: ${data.usbMode}`);
  if (data.target === 'esp8266') {
    lines.push('ESP-IDF cannot build for this chip.', ...ESP8266_NOT_IDF_REMEDIATION);
  } else if (data.target) {
    lines.push(`ESP-IDF target: ${data.target}`);
  }
  lines.push(
    ...describeRomLoader(data),
    ...describePortMove(data.port, data.portAfter),
    ...describeSessions(data.port, data.suspendedSessions ?? [], data.portAfter),
  );
  return lines.join('\n');
}
