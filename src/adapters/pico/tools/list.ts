/**
 * pico_list: what is attached, from every view available.
 *
 * Three independent sources, because each one sees what the others cannot. A UF2
 * drive needs no tool at all, and it covers every UF2 bootloader rather than only
 * Raspberry Pi's. picotool sees a board in BOOTSEL when no drive is mounted, and
 * says when it can see a board but not reach it. The serial list finds boards that
 * are running firmware, which are not in bootloader mode at all.
 *
 * picotool being absent, or failing, is a line in the result. It can never stop the
 * volume scan from answering.
 */

import { z } from 'zod';
import type { ToolRegistrar } from '../../../mcp/registrar.js';
import type { BlockedDevice, PicotoolDevice } from '../parse.js';
import type { SkippedRoot, UnmountedBoard } from '../volumes.js';
import { didNotAnswer, mountRemediation, refusalText } from '../volumes.js';
import type { PicoToolDeps } from './common.js';
import { chipOfPort, describeFamilies, runningBoards } from './common.js';

export interface VolumeSummary {
  path: string;
  label: string;
  chip?: string;
  boardId?: string;
  model?: string;
  bootloader?: string;
  bootloaderVersion?: string;
  /** Empty when the board does not identify itself. */
  acceptedFamilies: string[];
}

interface RunningBoard {
  port: string;
  chip?: string;
  serialNumber?: string;
  usbId?: string;
}

interface PicotoolStatus {
  found: boolean;
  version?: string;
  path?: string;
  source?: string;
}

interface ListData {
  volumes: VolumeSummary[];
  runningBoards: RunningBoard[];
  picotool: PicotoolStatus;
  picotoolDevices: Array<Pick<PicotoolDevice, 'chip' | 'bus' | 'address'>>;
  blockedDevices: BlockedDevice[];
  unmounted: UnmountedBoard[];
  skippedDrives: SkippedRoot[];
  notes: string[];
}

export function summarizeVolume(volume: {
  path: string;
  label: string;
  info: {
    boardId?: string;
    model?: string;
    bootloader?: string;
    bootloaderVersion?: string;
  };
  board: { chip?: string; accepted: number[] };
}): VolumeSummary {
  const out: VolumeSummary = {
    path: volume.path,
    label: volume.label,
    acceptedFamilies: describeFamilies(volume.board.accepted),
  };
  if (volume.board.chip) out.chip = volume.board.chip;
  if (volume.info.boardId) out.boardId = volume.info.boardId;
  if (volume.info.model) out.model = volume.info.model;
  if (volume.info.bootloader) out.bootloader = volume.info.bootloader;
  if (volume.info.bootloaderVersion) out.bootloaderVersion = volume.info.bootloaderVersion;
  return out;
}

export function registerListTool(reg: ToolRegistrar, deps: PicoToolDeps): void {
  reg.tool({
    name: 'pico_list',
    title: 'List Raspberry Pi Pico boards and UF2 drives',
    output: z.object({
      volumes: z.array(
        z.object({
          path: z.string(),
          label: z.string(),
          chip: z.string().optional(),
          boardId: z.string().optional(),
          model: z.string().optional(),
          bootloader: z.string().optional(),
          bootloaderVersion: z.string().optional(),
          acceptedFamilies: z.array(z.string()),
        }),
      ),
      runningBoards: z.array(
        z.object({
          port: z.string(),
          chip: z.string().optional(),
          serialNumber: z.string().optional(),
          usbId: z.string().optional(),
        }),
      ),
      picotool: z.object({
        found: z.boolean(),
        version: z.string().optional(),
        path: z.string().optional(),
        source: z.string().optional(),
      }),
      picotoolDevices: z.array(
        z.object({
          chip: z.string().optional(),
          bus: z.number().optional(),
          address: z.number().optional(),
        }),
      ),
      blockedDevices: z.array(
        z.object({
          chip: z.string(),
          bus: z.number(),
          address: z.number(),
          reason: z.enum([
            'bootsel-no-access',
            'stdio-no-access',
            'stdio-running',
            'picoprobe',
            'micropython',
          ]),
        }),
      ),
      unmounted: z.array(z.object({ usbId: z.string().optional(), device: z.string().optional() })),
      skippedDrives: z.array(
        z.object({
          path: z.string(),
          reason: z.enum([
            'timed-out',
            'still-unresponsive',
            'scan-deadline',
            'filesystem-unknown',
            'not-fat',
          ]),
          fileSystem: z.string().optional(),
        }),
      ),
      notes: z.array(z.string()),
    }),
    description:
      'Finds boards in bootloader mode and running ones: mounted UF2 drives (RP2040, RP2350, and ' +
      'any other UF2 bootloader such as Adafruit nRF52 or SAMD), devices picotool can see, and ' +
      'Raspberry Pi boards with a USB serial port. Works with picotool absent. Changes nothing ' +
      'on any board. An empty result is a normal answer.',
    input: z.object({}),
    destructive: 'none',
    summarize: (data: ListData) => summarizeList(data),
    handler: async (_args, tool): Promise<ListData> => {
      const { ctx, runtime } = deps;
      const scan = await runtime.scanVolumes();
      const boards = await runningBoards(ctx);
      const located = await runtime.picotool();
      const query = await runtime.queryDevices({ detail: 'device', signal: tool.signal });

      const picotool: PicotoolStatus = { found: located !== undefined };
      if (located?.version) picotool.version = located.version;
      if (located) {
        picotool.path = located.path;
        picotool.source = located.source;
      }

      const notes: string[] = [];
      if (!located) {
        notes.push('picotool is not installed. It is optional: UF2 drives need nothing else.');
      } else if (query.failure && query.failure.kind !== 'no-device') {
        notes.push(`picotool could not list devices: ${query.failure.message}`);
      }
      for (const board of scan.unmounted) notes.push(...mountRemediation(board));

      return {
        volumes: scan.volumes.map(summarizeVolume),
        runningBoards: boards.map((p) => {
          const entry: RunningBoard = { port: p.path };
          const chip = chipOfPort(p);
          if (chip) entry.chip = chip;
          if (p.serialNumber) entry.serialNumber = p.serialNumber;
          if (p.vendorId && p.productId) entry.usbId = `${p.vendorId}:${p.productId}`;
          return entry;
        }),
        picotool,
        picotoolDevices: query.devices.map(({ chip, bus, address }) => ({
          ...(chip ? { chip } : {}),
          ...(bus === undefined ? {} : { bus }),
          ...(address === undefined ? {} : { address }),
        })),
        blockedDevices: query.blocked,
        unmounted: scan.unmounted,
        skippedDrives: scan.skipped,
        notes,
      };
    },
  });
}

const BLOCKED_TEXT: Record<BlockedDevice['reason'], string> = {
  'bootsel-no-access': 'is in BOOTSEL but picotool has no access to it',
  'stdio-no-access': 'has USB serial but picotool has no access to it',
  'stdio-running': 'is running firmware with USB serial',
  picoprobe: 'is a Picoprobe',
  micropython: 'is running MicroPython',
};

function summarizeList(data: ListData): string {
  const lines: string[] = [];
  for (const v of data.volumes) {
    const version = v.bootloaderVersion ? `, bootloader ${v.bootloaderVersion}` : '';
    lines.push(`UF2 drive ${v.path}: ${v.chip ?? v.boardId ?? 'unidentified board'}${version}.`);
  }
  for (const b of data.runningBoards) {
    lines.push(`Running board on ${b.port}${b.chip ? `: ${b.chip}` : ''}.`);
  }
  for (const d of data.picotoolDevices) {
    lines.push(`picotool sees ${d.chip ?? 'a board'} in BOOTSEL.`);
  }
  for (const b of data.blockedDevices) {
    lines.push(`${b.chip} at USB ${b.bus}:${b.address} ${BLOCKED_TEXT[b.reason]}.`);
  }
  if (lines.length === 0) {
    lines.push('No UF2 drive or Raspberry Pi board is attached.');
    lines.push('Hold BOOTSEL while plugging a Pico in to make it appear as a drive.');
  }
  const slow = data.skippedDrives.filter(didNotAnswer);
  if (slow.length > 0) {
    const paths = slow.map((s) => s.path).join(', ');
    lines.push(`Skipped because they did not answer in time: ${paths}.`);
  }
  lines.push(...data.skippedDrives.filter((d) => !didNotAnswer(d)).map(refusalText));
  lines.push(...data.notes);
  return lines.join('\n');
}
