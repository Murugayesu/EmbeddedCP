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
 *
 * Whatever the chip reports is joined with the device table, so the answer also
 * says how its flash is numbered: sector codes mean different things on every
 * family, and this is where a caller learns them before asking to erase one.
 */

import { z } from 'zod';
import type { ToolRegistrar } from '../../../mcp/registrar.js';
import { infoArgv } from '../argv.js';
import type { DeviceEntry, FlashLayout } from '../devices.js';
import {
  candidateLayouts,
  DEVICE_TABLE_SOURCE,
  eraseUnit,
  familyNotes,
  findDevice,
} from '../devices.js';
import type { DeviceInfo, OptionByte, ProductState, ReadoutProtection } from '../parse.js';
import {
  parseDeviceInfo,
  parseOptionBytes,
  productState,
  readoutProtection,
  warningLines,
} from '../parse.js';
import type { Stm32ToolDeps } from './common.js';
import {
  accessPortField,
  acquireDevice,
  baudRateField,
  connectModeField,
  connectOptions,
  frequencyField,
  portField,
  probeField,
  resolveTarget,
  targetLabel,
} from './common.js';

const INFO_TIMEOUT_MS = 45_000;
const MAX_OPTION_BYTES = 80;
const LOW_VOLTAGE = 2.7;

interface FlashMap {
  unit: 'sector' | 'page';
  /** Every arrangement the chip could be in; dual-bank mode is an option byte. */
  layouts: Array<{
    dualBank: boolean;
    sizeBytes: number;
    regions: Array<{ codes: string; address: string; bytesEach: number }>;
  }>;
  hasEeprom: boolean;
}

interface FamilyInfo {
  series: string;
  name: string;
  cpu: string;
  /** Absent for a part with no internal flash. */
  flash?: FlashMap;
  source: string;
}

interface InfoData {
  probe: string;
  via: string;
  board?: string;
  device: Omit<DeviceInfo, 'fields'>;
  family?: FamilyInfo;
  readoutProtection?: ReadoutProtection;
  productState?: ProductState;
  optionBytes?: OptionByte[];
  vcpPorts: string[];
  warnings: string[];
}

export function registerInfoTool(reg: ToolRegistrar, deps: Stm32ToolDeps): void {
  reg.tool({
    name: 'stm32_info',
    title: 'Identify the connected STM32',
    output: z.object({
      probe: z.string(),
      via: z.string(),
      board: z.string().optional(),
      device: z.object({
        probeSerial: z.string().optional(),
        probeFirmware: z.string().optional(),
        board: z.string().optional(),
        voltage: z.number().optional(),
        swdFrequencyKHz: z.number().optional(),
        connectMode: z.string().optional(),
        resetMode: z.string().optional(),
        deviceId: z.string().optional(),
        revision: z.string().optional(),
        deviceName: z.string().optional(),
        flashSizeBytes: z.number().optional(),
        deviceType: z.string().optional(),
        cpu: z.string().optional(),
        bootloaderVersion: z.string().optional(),
      }),
      family: z
        .object({
          series: z.string(),
          name: z.string(),
          cpu: z.string(),
          flash: z
            .object({
              unit: z.enum(['sector', 'page']),
              layouts: z.array(
                z.object({
                  dualBank: z.boolean(),
                  sizeBytes: z.number(),
                  regions: z.array(
                    z.object({ codes: z.string(), address: z.string(), bytesEach: z.number() }),
                  ),
                }),
              ),
              hasEeprom: z.boolean(),
            })
            .optional(),
          source: z.string(),
        })
        .optional(),
      readoutProtection: z
        .object({
          level: z.union([z.literal(0), z.literal(0.5), z.literal(1), z.literal(2)]).optional(),
          raw: z.string(),
          description: z.string().optional(),
        })
        .optional(),
      productState: z
        .object({
          raw: z.string(),
          open: z.boolean(),
          description: z.string().optional(),
        })
        .optional(),
      optionBytes: z
        .array(
          z.object({
            name: z.string(),
            value: z.string(),
            description: z.string().optional(),
          }),
        )
        .optional(),
      vcpPorts: z.array(z.string()),
      warnings: z.array(z.string()),
    }),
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
      accessPort: accessPortField,
      port: portField,
      baudRate: baudRateField,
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
      const known = findDevice(device.deviceId);
      const rdp = readoutProtection(bytes, known?.rdp);
      const state = productState(bytes);
      const data: InfoData = {
        probe: target.bootloader?.port ?? target.serial ?? device.probeSerial ?? 'unknown',
        via: targetLabel(target),
        device,
        vcpPorts: target.vcp.ports,
        warnings: [
          ...warningLines(stdout),
          ...advice(device, rdp, state),
          ...(known ? familyNotes(known) : []),
        ],
      };
      if (known) data.family = familyInfo(known, device.flashSizeBytes);
      else if (device.deviceId) {
        data.warnings.push(
          `Device id ${device.deviceId} is not in the table generated from ${DEVICE_TABLE_SOURCE}; a newer STM32CubeProgrammer may know it.`,
        );
      }
      const board = target.probe?.boardName ?? device.board;
      if (board) data.board = board;
      if (rdp) data.readoutProtection = rdp;
      if (state) data.productState = state;
      if (bytes.length > 0) data.optionBytes = bytes.slice(0, MAX_OPTION_BYTES);
      if (optionBytes && bytes.length === 0) {
        data.warnings.push('The option bytes could not be parsed from the programmer output.');
      }
      return data;
    },
  });
}

function hex(value: number): string {
  return `0x${value.toString(16).toUpperCase().padStart(8, '0')}`;
}

function describeLayout(layout: FlashLayout): FlashMap['layouts'][number] {
  return {
    dualBank: layout.dualBank,
    sizeBytes: layout.sizeBytes,
    regions: layout.runs.map((run) => ({
      codes:
        run.count === 1 ? `${run.firstCode}` : `${run.firstCode}-${run.firstCode + run.count - 1}`,
      address: hex(run.address),
      bytesEach: run.size,
    })),
  };
}

function familyInfo(device: DeviceEntry, flashSizeBytes: number | undefined): FamilyInfo {
  const info: FamilyInfo = {
    series: device.series,
    name: device.name,
    cpu: device.cpu,
    source: DEVICE_TABLE_SOURCE,
  };
  if (device.layouts.length > 0) {
    info.flash = {
      unit: eraseUnit(device),
      layouts: candidateLayouts(device, flashSizeBytes).map(describeLayout),
      hasEeprom: device.hasEeprom,
    };
  }
  return info;
}

function advice(
  device: Omit<DeviceInfo, 'fields'>,
  rdp: ReadoutProtection | undefined,
  state: ProductState | undefined,
): string[] {
  const out: string[] = [];
  if (state && !state.open) {
    out.push(
      `The product state is ${state.raw}${state.description ? ` (${state.description})` : ''}, not Open: debug access is restricted, and leaving this state is not something this server does.`,
    );
  }
  if (rdp?.level === 0.5) {
    out.push(
      'Readout protection is at level 0.5: only non-secure memory can be reached over debug.',
    );
  }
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
  const size =
    d.flashSizeBytes === undefined ? '' : `, ${Math.round(d.flashSizeBytes / 1024)} KB flash`;
  const lines = [
    `${d.deviceName ?? data.family?.name ?? 'Unknown STM32'}${d.deviceId ? ` (device id ${d.deviceId}${d.revision ? `, ${d.revision}` : ''})` : ''}${size}${d.cpu ? `, ${d.cpu}` : ''}.`,
    `Through ${data.via}${data.board && !data.via.includes(data.board) ? ` on ${data.board}` : ''}${d.voltage === undefined ? '' : `, target at ${d.voltage} V`}.`,
  ];
  const flash = data.family?.flash;
  if (flash) {
    const each = flash.layouts.map((l) =>
      l.regions.map((r) => `${r.codes} at ${r.address} (${r.bytesEach} bytes each)`).join(', '),
    );
    lines.push(
      `Erase ${flash.unit}s: ${[...new Set(each)].join(' or, in the other bank mode, ')}.`,
    );
  }
  if (data.readoutProtection) {
    const r = data.readoutProtection;
    lines.push(`Readout protection: level ${r.level ?? '?'} (RDP ${r.raw}).`);
  }
  if (data.vcpPorts.length > 0) lines.push(`Virtual COM port: ${data.vcpPorts.join(', ')}.`);
  lines.push(...data.warnings);
  return lines.join('\n');
}
