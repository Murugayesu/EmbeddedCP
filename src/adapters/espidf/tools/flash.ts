/**
 * Writing firmware to an ESP chip.
 *
 * Two modes. **Project** reads the build's `flasher_args.json` and writes
 * exactly what ESP-IDF says belongs on the chip; this is ordinary firmware
 * flashing, tier `normal`. **Images** writes caller-chosen binaries at
 * caller-chosen offsets, which can overwrite the bootloader or the partition
 * table with anything; the registrar's tier table puts raw images at `high`,
 * so that mode additionally requires `confirm: true`, enforced here because a
 * tool has one tier and the common case should not need confirming.
 *
 * `dryRun` resolves port, files and offsets and returns the exact esptool
 * command without taking a port lease, so a dry run never pauses a monitor.
 */

import path from 'node:path';
import { z } from 'zod';
import { EmbeddedError } from '../../../core/errors.js';
import { toCliPath } from '../../../core/os/ports.js';
import { displayCommand } from '../../../core/process/runner.js';
import type { ToolRegistrar } from '../../../mcp/registrar.js';
import { resolveInsideRoots } from '../../arduino/index.js';
import type { EsptoolConnection, FlashImage, FlashSettings } from '../argv.js';
import { hex, writeFlashArgv } from '../argv.js';
import type { SuspendedSession } from '../device.js';
import { describeSessions, runOnDevice } from '../device.js';
import { loadFlashPlan, parseOffset } from '../flasher-args.js';
import { parseWriteSummary } from '../parse-esptool.js';
import type { PortSource } from '../ports.js';
import { resolveEspPort } from '../ports.js';
import type { EspToolDeps } from './deps.js';
import { CHIP, isDryRun, PORT, resolveProject } from './deps.js';

const FLASH_TIMEOUT_MS = 300_000;
/** ESP-IDF's own default (`idf.py flash` and its printed esptool line use 460800). */
export const DEFAULT_FLASH_BAUD = 460_800;
/** The flash sector size; a write at an unaligned offset erases the bytes before it. */
const SECTOR = 0x1000;
const MAX_FLASH_BYTES = 128 * 1024 * 1024;

interface FlashData {
  executed: boolean;
  mode: 'project' | 'images';
  port: string;
  portSource: PortSource;
  chip?: string;
  images: Array<{ offset: string; file: string; bytes: number }>;
  args: string[];
  command: string;
  esptool: { path: string; version?: string; dialect: string };
  durationMs?: number;
  verified?: number;
  suspendedSessions?: SuspendedSession[];
  outputTail?: string;
}

export function registerFlashTool(reg: ToolRegistrar, deps: EspToolDeps): void {
  reg.tool({
    name: 'esp_flash',
    title: 'Flash firmware to an ESP chip',
    description:
      'Writes a built ESP-IDF project (give `project`; reads build/flasher_args.json, no rebuild) ' +
      'or raw binaries at offsets (give `images`; also needs confirm: true) using esptool. ' +
      'The board is reset into download mode and back automatically; an open serial session ' +
      'on the port is paused and resumed. Call with dryRun: true first to see the exact command.',
    destructive: 'normal',
    input: z.object({
      project: z
        .string()
        .optional()
        .describe('Built ESP-IDF project folder. Give this or `images`.'),
      buildDir: z.string().optional().describe('Build directory, if not <project>/build.'),
      images: z
        .array(
          z.object({
            offset: z
              .string()
              .describe('Flash offset, e.g. "0x10000". Must be a multiple of 0x1000.'),
            path: z.string().min(1).describe('Binary file to write there.'),
          }),
        )
        .min(1)
        .max(16)
        .optional()
        .describe('Raw binaries to write. Can overwrite the bootloader; requires confirm: true.'),
      port: PORT,
      chip: CHIP.optional(),
      baud: z
        .number()
        .int()
        .min(9600)
        .max(5_000_000)
        .optional()
        .describe(
          `Transfer baud rate. Default ${DEFAULT_FLASH_BAUD}; use 115200 if transfers fail.`,
        ),
      confirm: z
        .boolean()
        .optional()
        .describe(
          'Required with `images`: raw writes can replace the bootloader or partition table.',
        ),
    }),
    summarize: (data: FlashData) => summarizeFlash(data),
    handler: async (args, tool): Promise<FlashData> => {
      if ((args.project === undefined) === (args.images === undefined)) {
        throw new EmbeddedError('INVALID_ARGUMENT', 'Give exactly one of `project` or `images`.', {
          remediation: [
            'To flash a project built with esp_build, pass `project`.',
            'To write specific binaries, pass `images` with offsets (and confirm: true).',
          ],
        });
      }
      const dryRun = isDryRun(args);
      const mode = args.project !== undefined ? 'project' : 'images';
      if (mode === 'images') requireRawConfirmation(deps, args.confirm, dryRun);

      let images: Array<FlashImage & { bytes: number }>;
      let settings: FlashSettings = {};
      const connection: Omit<EsptoolConnection, 'port'> = {
        baud: args.baud ?? DEFAULT_FLASH_BAUD,
        before: 'default-reset',
        after: 'hard-reset',
      };
      if (args.project !== undefined) {
        const { buildDir } = await resolveProject(deps, args.project, args.buildDir);
        const plan = await loadFlashPlan(buildDir, deps.files, deps.ctx.os.path);
        images = plan.images;
        settings = plan.settings;
        if (plan.before) connection.before = plan.before;
        if (plan.after) connection.after = plan.after;
        if (plan.noStub) connection.noStub = true;
        const chip = args.chip ?? plan.chip;
        if (chip) connection.chip = chip;
      } else {
        images = await resolveImages(deps, args.images ?? []);
        if (args.chip) connection.chip = args.chip;
      }

      const esptool = await deps.runtime.esptool();
      const resolved = await resolveEspPort(deps.ctx, args.port);
      const argv = writeFlashArgv(
        esptool.dialect,
        { ...connection, port: toCliPath(resolved.port) },
        images,
        settings,
      );
      const plan: FlashData = {
        executed: false,
        mode,
        port: resolved.port,
        portSource: resolved.source,
        images: images.map((i) => ({ offset: hex(i.offset), file: i.file, bytes: i.bytes })),
        args: argv,
        command: displayCommand(esptool.tool.path, argv),
        esptool: {
          path: esptool.tool.path,
          dialect: esptool.dialect,
          ...(esptool.tool.version ? { version: esptool.tool.version } : {}),
        },
        ...(connection.chip ? { chip: connection.chip } : {}),
      };
      if (dryRun) return plan;

      const started = Date.now();
      // [R] Argv verified against esptool 4.12 and 5.0 --help; never yet run against a board.
      const run = await runOnDevice(deps.ctx, tool, {
        port: resolved.port,
        purpose: 'flash',
        esptool,
        argv,
        timeoutMs: FLASH_TIMEOUT_MS,
        operation: 'flash',
        ...(connection.baud !== undefined ? { baud: connection.baud } : {}),
      });
      const summary = parseWriteSummary(run.output);
      const data: FlashData = {
        ...plan,
        executed: true,
        durationMs: Date.now() - started,
        verified: summary.verified,
        outputTail: run.output.trim().split(/\r?\n/).slice(-6).join('\n'),
      };
      if (run.suspendedSessions.length > 0) data.suspendedSessions = run.suspendedSessions;
      return data;
    },
  });
}

/**
 * Mirrors the registrar's gate for the `high` tier, honouring the same policy
 * switch, because raw image writes are `high` by the tier definitions while
 * the tool as a whole is `normal`.
 */
function requireRawConfirmation(
  deps: EspToolDeps,
  confirm: boolean | undefined,
  dryRun: boolean,
): void {
  if (dryRun || confirm === true || deps.ctx.config.safety.confirm === 'never') return;
  throw new EmbeddedError(
    'CONFIRMATION_REQUIRED',
    '`esp_flash` with raw `images` needs explicit confirmation.',
    {
      hint: 'Raw images can overwrite the bootloader or partition table, which can leave the board unbootable until reflashed.',
      remediation: [
        'Call with dryRun: true to see the exact offsets and files, show the user, then call again with confirm: true.',
        'To flash a normal ESP-IDF build, pass `project` instead; that needs no confirmation.',
      ],
      details: { tool: 'esp_flash', mode: 'images' },
    },
  );
}

async function resolveImages(
  deps: EspToolDeps,
  raw: Array<{ offset: string; path: string }>,
): Promise<Array<FlashImage & { bytes: number }>> {
  const roots = deps.ctx.config.projectRoots;
  const images: Array<FlashImage & { bytes: number }> = [];
  for (const entry of raw) {
    const offset = parseOffset(entry.offset);
    if (offset === undefined || offset % SECTOR !== 0 || offset >= MAX_FLASH_BYTES) {
      throw new EmbeddedError(
        'ADDRESS_INVALID',
        `\`${entry.offset}\` is not a usable flash offset.`,
        {
          hint: 'An offset that is not a multiple of 0x1000 makes esptool erase the bytes before it.',
          remediation: [
            'Use a hex offset aligned to 0x1000, e.g. 0x1000 (bootloader on ESP32), 0x8000, 0x10000.',
          ],
          details: { offset: entry.offset },
        },
      );
    }
    const file = await resolveInsideRoots(entry.path, roots, { label: 'image' });
    const stat = await deps.files.stat(file);
    if (!stat?.isFile || stat.size === 0) {
      throw new EmbeddedError('ARTIFACT_INVALID', `${file} is not a non-empty file.`, {
        remediation: ['Pass the path of a .bin produced by a build.'],
        details: { file },
      });
    }
    images.push({ offset, file, bytes: stat.size });
  }
  const sorted = [...images].sort((a, b) => a.offset - b.offset);
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1];
    const cur = sorted[i];
    if (prev && cur && prev.offset + prev.bytes > cur.offset) {
      throw new EmbeddedError(
        'ADDRESS_INVALID',
        `The image at ${hex(prev.offset)} overlaps the one at ${hex(cur.offset)}.`,
        {
          remediation: ['Check the offsets; each image must end before the next one starts.'],
          details: { first: prev.file, second: cur.file },
        },
      );
    }
  }
  return images;
}

function summarizeFlash(data: FlashData): string {
  const list = data.images
    .map((i) => `${i.offset} ${path.basename(i.file)} (${i.bytes} bytes)`)
    .join(', ');
  const via = `esptool ${data.esptool.version ?? '?'}`;
  if (!data.executed) {
    return [
      'Dry run. Nothing was written to the board.',
      `Would write ${list} to ${data.port}${data.chip ? ` (${data.chip})` : ''} with ${via}.`,
      data.portSource === 'detected'
        ? 'The port was inferred: it is the only connected ESP-style USB serial port.'
        : `The port came from the ${data.portSource === 'config' ? 'server configuration' : 'call'}.`,
      `Command: ${data.command}`,
      data.mode === 'images'
        ? 'Call again with dryRun omitted and confirm: true to write it.'
        : 'Call again with dryRun omitted to write it.',
    ].join('\n');
  }
  return [
    `Flashed ${list} to ${data.port} in ${Math.round((data.durationMs ?? 0) / 1000)}s` +
      `${data.verified ? `; ${data.verified} image(s) verified by hash` : ''}. The board was reset and is running the new firmware.`,
    ...describeSessions(data.port, data.suspendedSessions ?? []),
    `To watch it, call serial_open on ${data.port} at 115200 baud with dtr: false and rts: false: ` +
      'on ESP boards those lines drive EN and IO0, and asserting one alone holds the chip in reset or the bootloader.',
  ].join('\n');
}
