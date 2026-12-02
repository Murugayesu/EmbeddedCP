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
 * Images mode is also how binaries from PlatformIO or the Arduino IDE get here,
 * so it takes the flash settings those tools pass. Project mode does not: ESP-IDF
 * already chose them, and a second opinion could only disagree with the build.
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
import type { EsptoolConnection, FlashSettings } from '../argv.js';
import { hex, romLoaderConnection, writeFlashArgv } from '../argv.js';
import { assertFlashSettings, assertResetModes } from '../chips.js';
import type { SuspendedSession } from '../device.js';
import { describePortMove, describeRomLoader, describeSessions, runOnDevice } from '../device.js';
import { assertImagesBurnNoEfuses, uncheckedImagesNote } from '../efuse.js';
import { loadFlashPlan } from '../flasher-args.js';
import type { SizedImage } from '../images.js';
import { assertImageLayout, checkImages } from '../images.js';
import { parseWriteSummary } from '../parse-esptool.js';
import type { PortSource } from '../ports.js';
import { assertPortChosen, resolveEspPort } from '../ports.js';
import type { EspToolDeps } from './deps.js';
import { AFTER, BEFORE, CHIP, isDryRun, PORT, resolveProject } from './deps.js';

const FLASH_TIMEOUT_MS = 300_000;
/** ESP-IDF's own default (`idf.py flash` and its printed esptool line use 460800). */
export const DEFAULT_FLASH_BAUD = 460_800;

interface FlashData {
  executed: boolean;
  mode: 'project' | 'images';
  port: string;
  portSource: PortSource;
  chip?: string;
  images: Array<{ offset: string; file: string; bytes: number }>;
  /** Things to show a person before they confirm. */
  notes: string[];
  args: string[];
  command: string;
  esptool: { path: string; version?: string; dialect: string };
  durationMs?: number;
  /** The port a native-USB board came back on, when that is not `port`. */
  portAfter?: string;
  verified?: number;
  suspendedSessions?: SuspendedSession[];
  /** Set when the stub got no answer and the ROM loader was used instead. */
  romLoaderRetry?: { reason: string };
  /** True when the write ran without the flasher stub, asked for or from a build's flasher_args. */
  noStub?: boolean;
  outputTail?: string;
}

export function registerFlashTool(reg: ToolRegistrar, deps: EspToolDeps): void {
  reg.tool({
    name: 'esp_flash',
    title: 'Flash firmware to an ESP chip',
    output: z.object({
      executed: z.boolean(),
      mode: z.enum(['project', 'images']),
      port: z.string(),
      portSource: z.enum(['argument', 'config', 'detected']),
      chip: z.string().optional(),
      images: z.array(z.object({ offset: z.string(), file: z.string(), bytes: z.number() })),
      notes: z.array(z.string()),
      args: z.array(z.string()),
      command: z.string(),
      esptool: z.object({ path: z.string(), version: z.string().optional(), dialect: z.string() }),
      durationMs: z.number().optional(),
      portAfter: z.string().optional(),
      verified: z.number().optional(),
      suspendedSessions: z
        .array(z.object({ sessionId: z.string(), stateAfter: z.string() }))
        .optional(),
      romLoaderRetry: z.object({ reason: z.string() }).optional(),
      noStub: z.boolean().optional(),
      outputTail: z.string().optional(),
    }),
    description:
      'Writes a built ESP-IDF project (give `project`; reads build/flasher_args.json, no rebuild) ' +
      'or raw binaries at offsets (give `images`, for PlatformIO, Arduino or prebuilt .bin files ' +
      'on any chip including the ESP8266; also needs confirm: true) using esptool. ' +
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
              .describe('Flash offset in hex, e.g. "0x10000". Must be a multiple of 0x1000.'),
            path: z.string().min(1).describe('Binary file to write there.'),
          }),
        )
        .min(1)
        .max(16)
        .optional()
        .describe('Raw binaries to write. Can overwrite the bootloader; requires confirm: true.'),
      port: PORT,
      chip: CHIP.optional(),
      flashMode: z
        .enum(['keep', 'qio', 'qout', 'dio', 'dout'])
        .optional()
        .describe('With `images`: SPI mode to set in the image header. Omit to keep it.'),
      flashFreq: z
        .string()
        .regex(/^(keep|\d+m)$/, 'keep, or a frequency such as 40m.')
        .optional()
        .describe('With `images`: SPI frequency, e.g. 40m. Omit to keep it. Differs by chip.'),
      flashSize: z
        .string()
        .regex(/^(keep|detect|\d+(KB|MB)(-c1)?)$/, 'keep, detect, or a size such as 4MB.')
        .optional()
        .describe('With `images`: flash size, e.g. 4MB, or detect. Omit to keep it.'),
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

      let images: SizedImage[];
      let notes: string[] = [];
      let settings: FlashSettings = {};
      const connection: Omit<EsptoolConnection, 'port'> = {
        baud: args.baud ?? DEFAULT_FLASH_BAUD,
        before: 'default-reset',
        after: 'hard-reset',
      };
      if (args.project !== undefined) {
        if (args.flashMode || args.flashFreq || args.flashSize) {
          throw new EmbeddedError(
            'INVALID_ARGUMENT',
            'flashMode, flashFreq and flashSize only apply to `images`.',
            { remediation: ['A project uses what its build chose; change it in menuconfig.'] },
          );
        }
        const { buildDir } = await resolveProject(deps, args.project, args.buildDir);
        const plan = await loadFlashPlan(buildDir, deps.files, deps.ctx.os.path);
        assertImageLayout(plan.images);
        if (args.chip && plan.chip && args.chip !== plan.chip) {
          throw new EmbeddedError(
            'BOARD_MISMATCH',
            `This build is for ${plan.chip}, not ${args.chip}.`,
            {
              remediation: [`Run esp_set_target with ${args.chip} and rebuild, or omit \`chip\`.`],
              details: { built: plan.chip, requested: args.chip },
            },
          );
        }
        images = plan.images;
        settings = plan.settings;
        if (plan.before) connection.before = plan.before;
        if (plan.after) connection.after = plan.after;
        if (plan.noStub) connection.noStub = true;
        const chip = args.chip ?? plan.chip;
        if (chip) connection.chip = chip;
      } else {
        const checked = await checkImages(args.images ?? [], {
          files: deps.files,
          roots: deps.ctx.config.projectRoots,
          chip: args.chip,
        });
        images = checked.images;
        notes = checked.notes;
        // `confirm` does not reach past this: a build that burns eFuses is refused here
        // as it is in project mode. Images with no build beside them are only reported.
        const unchecked = await assertImagesBurnNoEfuses(
          images,
          deps.ctx.config.projectRoots,
          deps.files,
          deps.ctx.os.path,
        );
        if (unchecked.length > 0) notes.push(uncheckedImagesNote(unchecked, deps.ctx.os.path));
        if (args.flashMode) settings.flashMode = args.flashMode;
        if (args.flashFreq) settings.flashFreq = args.flashFreq;
        if (args.flashSize) settings.flashSize = args.flashSize;
        assertFlashSettings(args.chip, settings);
        if (args.chip) connection.chip = args.chip;
      }
      if (args.before) connection.before = args.before;
      if (args.after) connection.after = args.after;
      if (args.noStub) connection.noStub = true;
      assertResetModes(connection.chip, {
        ...(connection.before ? { before: connection.before } : {}),
        ...(connection.after ? { after: connection.after } : {}),
      });

      const esptool = await deps.runtime.esptool();
      const resolved = await resolveEspPort(deps.ctx, args.port);
      const full = { ...connection, port: toCliPath(resolved.port) };
      const argv = writeFlashArgv(esptool.dialect, full, images, settings);
      const fallback = romLoaderConnection(full);
      const plan: FlashData = {
        executed: false,
        mode,
        port: resolved.port,
        portSource: resolved.source,
        images: images.map((i) => ({ offset: hex(i.offset), file: i.file, bytes: i.bytes })),
        notes,
        args: argv,
        command: displayCommand(esptool.tool.path, argv),
        esptool: {
          path: esptool.tool.path,
          dialect: esptool.dialect,
          ...(esptool.tool.version ? { version: esptool.tool.version } : {}),
        },
        ...(connection.chip ? { chip: connection.chip } : {}),
        ...(connection.noStub ? { noStub: true } : {}),
      };
      if (dryRun) return plan;
      assertPortChosen(resolved);

      const started = Date.now();
      // [R] Argv verified against esptool 4.12 and 5.0 --help; never yet run against a board.
      const run = await runOnDevice(deps.ctx, tool, {
        port: resolved.port,
        purpose: 'flash',
        esptool,
        argv,
        timeoutMs: FLASH_TIMEOUT_MS,
        operation: 'flash',
        ...(fallback
          ? { romLoaderArgv: writeFlashArgv(esptool.dialect, fallback, images, settings) }
          : {}),
        ...(connection.baud !== undefined ? { baud: connection.baud } : {}),
      });
      const summary = parseWriteSummary(run.output);
      const data: FlashData = {
        ...plan,
        ...(run.romLoaderRetry
          ? {
              args: run.argv,
              command: run.result.display,
              romLoaderRetry: run.romLoaderRetry,
              noStub: true,
            }
          : {}),
        executed: true,
        durationMs: Date.now() - started,
        verified: summary.verified,
        outputTail: run.output.trim().split(/\r?\n/).slice(-6).join('\n'),
      };
      if (run.portAfter) data.portAfter = run.portAfter;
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

function summarizeFlash(data: FlashData): string {
  const list = data.images
    .map((i) => `${i.offset} ${path.basename(i.file)} (${i.bytes} bytes)`)
    .join(', ');
  const via = `esptool ${data.esptool.version ?? '?'}`;
  if (!data.executed) {
    return [
      'Dry run. Nothing was written to the board.',
      `Would write ${list} to ${data.port}${data.chip ? ` (${data.chip})` : ''} with ${via}.`,
      ...data.notes.map((n) => `WARNING: ${n}`),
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
    ...data.notes.map((n) => `WARNING: ${n}`),
    ...(data.noStub && !data.romLoaderRetry
      ? ['The ROM loader was used (--no-stub): slower than the stub.']
      : []),
    ...describeRomLoader(data),
    ...describePortMove(data.port, data.portAfter),
    ...describeSessions(data.port, data.suspendedSessions ?? [], data.portAfter),
    `To watch it, call serial_open on ${data.portAfter ?? data.port} at 115200 baud with dtr: false and rts: false: ` +
      'on ESP boards those lines drive EN and IO0, and asserting one alone holds the chip in reset or the bootloader.',
  ].join('\n');
}
