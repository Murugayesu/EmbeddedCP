/**
 * pico_flash: writing firmware to a Pico or to any other UF2 board.
 *
 * The file is validated before any device is looked at, a dry run takes no lease,
 * and a real run must name its target. Everything else lives in the two path
 * modules, and this one reports the result in words. The wording matters: a flash
 * here can end "finished, but nothing proves it worked", and that must never read
 * as a success.
 */

import { z } from 'zod';
import type { ToolRegistrar } from '../../../mcp/registrar.js';
import { resolveInsideRoots } from '../../arduino/index.js';
import type { PicoToolDeps } from './common.js';
import { noVolume, serialField, summarizeSessions, volumeField } from './common.js';
import { flashWithPicotool } from './flash-picotool.js';
import type { FlashData } from './flash-plan.js';
import { chooseMethod, loadFirmware } from './flash-plan.js';
import { flashToVolume } from './flash-volume.js';

export function registerFlashTool(reg: ToolRegistrar, deps: PicoToolDeps): void {
  reg.tool({
    name: 'pico_flash',
    title: 'Flash firmware to a Pico or UF2 board',
    output: z.object({
      executed: z.boolean(),
      method: z.enum(['volume', 'picotool']),
      because: z.string(),
      file: z.string(),
      format: z.enum(['uf2', 'elf', 'bin']),
      bytes: z.number(),
      fileFamilies: z.array(z.string()).optional(),
      matchedFamilies: z.array(z.string()).optional(),
      target: z.object({
        volume: z.string().optional(),
        chip: z.string().optional(),
        board: z.string().optional(),
        serial: z.string().optional(),
      }),
      destination: z.string().optional(),
      args: z.array(z.string()).optional(),
      display: z.string().optional(),
      notes: z.array(z.string()),
      durationMs: z.number().optional(),
      bytesWritten: z.number().optional(),
      copyEnded: z.enum(['clean', 'interrupted']).optional(),
      confirmed: z.boolean().optional(),
      evidence: z.string().optional(),
      newPort: z.string().optional(),
      warnings: z.array(z.string()).optional(),
      output: z.string().optional(),
      suspendedSessions: z
        .array(z.object({ sessionId: z.string(), stateAfter: z.string() }))
        .optional(),
    }),
    description:
      "Writes firmware and reports which path was used. A .uf2 is copied to the board's UF2 " +
      'drive, which needs no tools and also works for Adafruit nRF52, SAMD and ESP32-S2/S3 ' +
      'bootloaders; .elf and .bin need picotool. The file is validated first, including its ' +
      'family id against the target, so firmware for another chip is refused rather than ' +
      'silently ignored by the board. A real run must name its target: call with dryRun: true ' +
      'first, confirm the board with the user, then pass `volume`.',
    input: z.object({
      file: z.string().min(1).describe('Firmware inside a project directory: .uf2, .elf or .bin.'),
      method: z
        .enum(['auto', 'volume', 'picotool'])
        .optional()
        .describe('auto copies a .uf2 to a drive when one is attached, else uses picotool.'),
      volume: volumeField,
      family: z
        .string()
        .optional()
        .describe(
          'Family the board takes, as NRF52840 or 0xada52840, only for a UF2 bootloader that does not identify its chip.',
        ),
      serial: serialField,
      force: z
        .boolean()
        .optional()
        .describe(
          'picotool only: reset the running board named by `serial` into BOOTSEL first. Needs USB stdio in its firmware.',
        ),
      address: z.string().optional().describe('Load address for a .bin, e.g. 0x10000000.'),
      verify: z
        .boolean()
        .optional()
        .describe('picotool only: read back and compare. Default true.'),
    }),
    destructive: 'normal',
    summarize: (data: FlashData) => summarizeFlash(data),
    handler: async (args, tool): Promise<FlashData> => {
      const { ctx, runtime } = deps;
      const file = await resolveInsideRoots(args.file, ctx.config.projectRoots, { label: 'file' });
      const firmware = await loadFirmware(file, ctx.os.path.extname(file));
      const dryRun = (args as { dryRun?: boolean }).dryRun === true;
      const request = { ...args, dryRun };

      const scan = await runtime.scanVolumes();
      const picotool = await runtime.picotool();
      const choice = chooseMethod(request, firmware.format, {
        volumes: scan.volumes.length,
        picotool: picotool !== undefined,
      });
      if (choice.method === 'picotool') {
        return flashWithPicotool(deps, request, firmware, choice, tool.signal);
      }
      if (scan.volumes.length === 0 && !dryRun) throw noVolume(scan);
      return flashToVolume(deps, request, firmware, choice, scan, tool);
    },
  });
}

function target(data: FlashData): string {
  const { volume, chip, serial } = data.target;
  if (volume) return `${chip ?? 'the board'} at ${volume}`;
  if (chip) return `the ${chip}${serial ? ` with serial ${serial}` : ''}`;
  return serial ? `the board with serial ${serial}` : 'whichever board is attached';
}

function summarizeFlash(data: FlashData): string {
  const how = data.method === 'volume' ? 'copying to its UF2 drive' : 'picotool';
  if (!data.executed) {
    return [
      'Dry run. Nothing was written to any board.',
      `Would flash ${data.file} to ${target(data)} using ${how}, because ${data.because}.`,
      ...(data.matchedFamilies?.length
        ? [`Family match: ${data.matchedFamilies.join(', ')}.`]
        : []),
      ...data.notes,
      ...(data.display ? [`Command: ${data.display}`] : []),
      ...(data.destination ? [`Would write: ${data.destination}`] : []),
      'Confirm this is the right board, then call again without dryRun.',
    ].join('\n');
  }
  const seconds = Math.round((data.durationMs ?? 0) / 1000);
  const headline = data.confirmed
    ? `Flashed ${data.file} to ${target(data)} using ${how} in ${seconds}s.`
    : `Wrote ${data.file} to ${target(data)} using ${how}, but the flash is NOT confirmed.`;
  return [
    headline,
    ...(data.evidence ? [`Confirmed by: ${data.evidence}.`] : []),
    ...(data.copyEnded === 'interrupted'
      ? ['The drive vanished as the copy ended, which is how a board that took the image reboots.']
      : []),
    ...(data.newPort ? [`The board came back on ${data.newPort}.`] : []),
    ...data.notes,
    ...summarizeSessions(data.suspendedSessions),
    ...(data.warnings ?? []),
  ].join('\n');
}
