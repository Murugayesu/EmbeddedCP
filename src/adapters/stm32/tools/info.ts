/**
 * Identifying the STM32 behind an ST-Link.
 *
 * Read-only: it attaches, reports the device id, name, flash size and target
 * voltage, and reads the option bytes for the readout-protection level. It
 * attaches in hot-plug mode by default, because the CLI's normal mode resets
 * and halts the chip, which a "just tell me what this is" call must not do.
 *
 * It still takes a 'probe' lease: the attach occupies the ST-Link, and a flash
 * starting halfway through it would fail on a busy probe.
 */

import { z } from 'zod';
import type { ToolRegistrar } from '../../../mcp/registrar.js';
import { infoArgv } from '../argv.js';
import type { DeviceInfo, OptionByte, ReadoutProtection } from '../parse.js';
import { parseDeviceInfo, parseOptionBytes, readoutProtection, warningLines } from '../parse.js';
import type { Stm32ToolDeps } from './common.js';
import {
  acquireDevice,
  connectModeField,
  connectOptions,
  frequencyField,
  probeField,
  resolveTarget,
} from './common.js';

const INFO_TIMEOUT_MS = 45_000;
const MAX_OPTION_BYTES = 80;
const LOW_VOLTAGE = 2.7;

interface InfoData {
  probe: string;
  board?: string;
  device: Omit<DeviceInfo, 'fields'>;
  readoutProtection?: ReadoutProtection;
  optionBytes?: OptionByte[];
  vcpPorts: string[];
  warnings: string[];
}

export function registerInfoTool(reg: ToolRegistrar, deps: Stm32ToolDeps): void {
  reg.tool({
    name: 'stm32_info',
    title: 'Identify the connected STM32',
    description:
      'Attaches through the ST-Link without resetting the chip and reports the device name and id, ' +
      'flash size, CPU, target voltage and the readout-protection (RDP) level. Read-only. Run ' +
      'this before flashing an unfamiliar board, and when a flash fails.',
    input: z.object({
      optionBytes: z
        .boolean()
        .optional()
        .describe(
          'Also read the option bytes (read-only), which carry the RDP level. Default true.',
        ),
      probe: probeField,
      frequencyKHz: frequencyField,
      connectMode: connectModeField,
    }),
    summarize: (data: InfoData) => summarizeInfo(data),
    handler: async (args, tool): Promise<InfoData> => {
      const target = await resolveTarget(deps, args, { dryRun: false, signal: tool.signal });
      const optionBytes = args.optionBytes ?? true;
      const argv = infoArgv(connectOptions(target, args, 'hotplug'), { optionBytes });

      const lease = await acquireDevice(deps, target, 'probe');
      let stdout: string;
      try {
        ({ stdout } = await deps.runtime.run(argv, {
          timeoutMs: INFO_TIMEOUT_MS,
          signal: tool.signal,
          operation: 'connect',
          connectMode: args.connectMode ?? 'hotplug',
        }));
      } finally {
        await lease.release();
      }

      const { fields: _fields, ...device } = parseDeviceInfo(stdout);
      const bytes = optionBytes ? parseOptionBytes(stdout) : [];
      const rdp = readoutProtection(bytes);
      const data: InfoData = {
        probe: target.serial ?? device.probeSerial ?? 'unknown',
        device,
        vcpPorts: target.vcp.ports,
        warnings: [...warningLines(stdout), ...advice(device, rdp)],
      };
      const board = target.probe?.boardName ?? device.board;
      if (board) data.board = board;
      if (rdp) data.readoutProtection = rdp;
      if (bytes.length > 0) data.optionBytes = bytes.slice(0, MAX_OPTION_BYTES);
      if (optionBytes && bytes.length === 0) {
        data.warnings.push('The option bytes could not be parsed from the programmer output.');
      }
      return data;
    },
  });
}

function advice(device: Omit<DeviceInfo, 'fields'>, rdp: ReadoutProtection | undefined): string[] {
  const out: string[] = [];
  if (rdp?.level === 1) {
    out.push(
      'Readout protection is at level 1: flashing and reading will fail. Lowering it to level 0 mass-erases the whole flash; this server will not do that, see stm32_flash errors for how to do it yourself.',
    );
  }
  if (rdp?.level === 2) {
    out.push(
      'Readout protection is at level 2, which is permanent: the chip can no longer be debugged or reprogrammed over SWD.',
    );
  }
  if (device.voltage !== undefined && device.voltage < LOW_VOLTAGE) {
    out.push(
      `The target voltage is ${device.voltage} V, below the 2.7 V flash programming needs on many parts. Check the board's power.`,
    );
  }
  return out;
}

function summarizeInfo(data: InfoData): string {
  const d = data.device;
  const flash =
    d.flashSizeBytes === undefined ? '' : `, ${Math.round(d.flashSizeBytes / 1024)} KB flash`;
  const lines = [
    `${d.deviceName ?? 'Unknown STM32'}${d.deviceId ? ` (device id ${d.deviceId}${d.revision ? `, ${d.revision}` : ''})` : ''}${flash}${d.cpu ? `, ${d.cpu}` : ''}.`,
    `Through ST-Link ${data.probe}${data.board ? ` on ${data.board}` : ''}${d.voltage === undefined ? '' : `, target at ${d.voltage} V`}.`,
  ];
  if (data.readoutProtection) {
    const r = data.readoutProtection;
    lines.push(`Readout protection: level ${r.level ?? '?'} (RDP ${r.raw}).`);
  }
  if (data.vcpPorts.length > 0) lines.push(`Virtual COM port: ${data.vcpPorts.join(', ')}.`);
  lines.push(...data.warnings);
  return lines.join('\n');
}
