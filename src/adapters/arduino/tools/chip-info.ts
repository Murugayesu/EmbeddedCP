/**
 * What the bootloader on an AVR Arduino says about itself and the flash.
 *
 * What a serial bootloader can tell, and this reports: the signature the
 * bootloader answers with, its own version reply, and a full read of the flash,
 * from which the boot section is compared byte for byte with the stock bootloader
 * the board's core ships and the sketch is measured and hashed.
 *
 * What it cannot tell is which chip is on the board. Optiboot answers STK_READ_SIGN
 * with constants fixed when it was compiled (`optiboot.c`: "READ SIGN - return what
 * Avrdude wants to hear", then `putch(SIGNATURE_0)`), never from the signature row.
 * So the value names the part the bootloader was built for. On a real board this
 * tool reported 1E 95 0F, an ATmega328P, while a sketch reading the signature row
 * on the same chip got 1E 95 16, an ATmega328PB. Hence `chipIdentity.confirmed` is
 * always false, and a match is reported as agreeing with the FQBN, nothing more.
 * Only a sketch reading the signature row, or an ISP programmer, can see the chip.
 *
 * It cannot tell the fuses and lock bits either. Optiboot does not implement fuse
 * reads and avrdude reads 0x00 or garbage through it, so they are reported as
 * unreadable rather than shown.
 *
 * Tier `none`: it writes nothing (`-n`, and an allowlisted argv with only `r`
 * operations, see `chip/avrdude-read.ts`). It is not read-only in the
 * annotation sense, though: opening the port resets the board, which restarts
 * its sketch. It runs under a 'probe' lease so our own open monitor is paused
 * rather than fought, as `esp_chip_info` does.
 *
 * A real run needs the port named, as `arduino_upload` does: nothing here writes,
 * but opening the port resets the board it finds. A dry run can suggest the one
 * connected board that matches the FQBN.
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { EmbeddedError } from '../../../core/errors.js';
import { isValidPortName, toCliPath } from '../../../core/os/ports.js';
import type { ResolvedExecutable, RunResult } from '../../../core/process/runner.js';
import { displayCommand } from '../../../core/process/runner.js';
import type { ToolContext, ToolRegistrar } from '../../../mcp/registrar.js';
import { classifyAvrdude, normaliseUploaderText } from '../avrdude.js';
import type { BootloaderReport, BootSection, FlashAnalysis } from '../chip/analyse.js';
import { analyseFlash } from '../chip/analyse.js';
import type { ParsedRead } from '../chip/avrdude-read.js';
import {
  avrdudeReadArgv,
  avrdudeSpec,
  FLASH_FILE,
  parseAvrdudeRead,
} from '../chip/avrdude-read.js';
import type { AvrReadPlan } from '../chip/board.js';
import {
  assertFqbn,
  boardPropertiesArgv,
  parseBuildProperties,
  planFromProperties,
  refuseOtherFamilies,
} from '../chip/board.js';
import type { HexImage } from '../chip/intel-hex.js';
import { fillImage, parseIntelHex } from '../chip/intel-hex.js';
import type { AvrPart } from '../chip/parts.js';
import { bootSectionBytes, formatSignature, partByMcu, partBySignature } from '../chip/parts.js';
import { isInside } from '../paths.js';
import { findSuspectedPortHolders, isArduinoSerialMonitor } from '../port-holder.js';
import type { DetectedPort } from '../wire.js';
import type { ArduinoToolDeps } from './deps.js';
import { callOptions } from './deps.js';

const DEFAULT_FQBN = 'arduino:avr:uno';
/** `board details --show-properties` took 1.4 s on Windows; it loads every installed platform. */
const PROPERTIES_TIMEOUT_MS = 60_000;
const PORT_LIST_TIMEOUT_MS = 30_000;
/** Same reasoning as UPLOAD_PORT_WAIT_MS: fail as retryable well before a client gives up. */
const PROBE_PORT_WAIT_MS = 30_000;
/**
 * Covers opening the port, the bootloader's reset delay and avrdude's ten sync
 * attempts on a board that never answers; the flash read is added on top.
 */
const BASE_TIMEOUT_MS = 60_000;

const CHIP_IDENTITY_NOTE =
  'This is the signature the bootloader reports, not one read from the chip: Optiboot returns a ' +
  'fixed value built into it, so this cannot confirm which chip is on the board. A sketch ' +
  'reading the signature row (boot_signature_byte_get() in <avr/boot.h>) or an ISP programmer ' +
  'is needed for that.';

export interface ChipInfoData {
  executed: boolean;
  fqbn: string;
  board?: string;
  port: string;
  portSource: 'argument' | 'detected';
  mcu: string;
  protocol: string;
  speed: number;
  avrdude: { path: string; version?: string; config: string };
  args: string[];
  command: string;
  /** Opening the port toggles DTR, which resets the board into its bootloader. */
  resetsBoard: true;
  readFlash: boolean;
  /** Always unconfirmed: a bootloader cannot show which chip is present. See the docblock. */
  chipIdentity: { confirmed: false; note: string };
  /** What the bootloader answered, which is fixed when it is built, not read from the chip. */
  signature?: {
    source: 'bootloader';
    bytes: string;
    formatted: string;
    /** The part this value names, which is the part the bootloader was built for. */
    part?: string;
    avrdudeGuess?: string;
    expected?: string;
    expectedPart?: string;
    /** The bootloader's answer agrees with the FQBN. Says nothing about the chip. */
    bootloaderMatchesFqbn?: boolean;
    /** All 0x00 or 0xFF: nothing answered the signature read sensibly. */
    invalid: boolean;
  };
  /** What the bootloader said about itself to avrdude's -v. */
  bootloaderReply?: { firmwareVersion?: string; hardwareVersion?: number };
  flash?: FlashAnalysis;
  fuses: {
    readable: false;
    /** What the board's boards.txt entry burns, for comparison with an ISP read. */
    stockValues: { low?: string; high?: string; extended?: string; lock?: string };
    note: string;
  };
  notes: string[];
  /** avrdude's own text, kept only when no signature could be parsed from it. */
  avrdudeOutput?: string;
  durationMs?: number;
  suspendedSessions?: Array<{ sessionId: string; stateAfter: string }>;
}

export function registerChipInfoTool(reg: ToolRegistrar, deps: ArduinoToolDeps): void {
  reg.tool({
    name: 'arduino_chip_info',
    title: 'Read what the bootloader on an AVR Arduino reports',
    output: z.object({
      executed: z.boolean(),
      fqbn: z.string(),
      board: z.string().optional(),
      port: z.string(),
      portSource: z.enum(['argument', 'detected']),
      mcu: z.string(),
      protocol: z.string(),
      speed: z.number(),
      avrdude: z.object({ path: z.string(), version: z.string().optional(), config: z.string() }),
      args: z.array(z.string()),
      command: z.string(),
      resetsBoard: z.literal(true),
      readFlash: z.boolean(),
      chipIdentity: z.object({ confirmed: z.literal(false), note: z.string() }),
      signature: z
        .object({
          source: z.literal('bootloader'),
          bytes: z.string(),
          formatted: z.string(),
          part: z.string().optional(),
          avrdudeGuess: z.string().optional(),
          expected: z.string().optional(),
          expectedPart: z.string().optional(),
          bootloaderMatchesFqbn: z.boolean().optional(),
          invalid: z.boolean(),
        })
        .optional(),
      bootloaderReply: z
        .object({
          firmwareVersion: z.string().optional(),
          hardwareVersion: z.number().optional(),
        })
        .optional(),
      flash: z
        .object({
          flashBytes: z.number(),
          bootloader: z.object({
            status: z.enum(['exact-match', 'differs', 'empty', 'not-compared']),
            sectionStart: z.number(),
            sectionBytes: z.number(),
            sectionSource: z.enum(['high-fuse', 'extended-fuse', 'stock-hex']),
            stockFile: z.string().optional(),
            comparedBytes: z.number().optional(),
            differingBytes: z.number().optional(),
            firstDifferences: z.array(z.string()).optional(),
            extraBytes: z.number().optional(),
            usedBytes: z.number(),
            sha256: z.string(),
            reason: z.string().optional(),
          }),
          optibootWord: z.object({ raw: z.string(), version: z.string().optional() }),
          application: z.object({
            bytes: z.number(),
            sha256: z.string().optional(),
            empty: z.boolean(),
          }),
        })
        .optional(),
      fuses: z.object({
        readable: z.literal(false),
        stockValues: z.object({
          low: z.string().optional(),
          high: z.string().optional(),
          extended: z.string().optional(),
          lock: z.string().optional(),
        }),
        note: z.string(),
      }),
      notes: z.array(z.string()),
      avrdudeOutput: z.string().optional(),
      durationMs: z.number().optional(),
      suspendedSessions: z
        .array(z.object({ sessionId: z.string(), stateAfter: z.string() }))
        .optional(),
    }),
    description:
      'AVR boards only; for other chips use esp_chip_info, stm32_info or pico_info. ' +
      'Reads, through the serial bootloader and with avrdude, the signature that the bootloader ' +
      'of an AVR Arduino (UNO, Nano, Mega and similar) reports, and compares it with the FQBN; ' +
      'optionally reads the whole flash to compare the bootloader byte for byte with the ' +
      "core's stock bootloader and to size and hash the sketch. This does NOT identify the " +
      'physical chip: Optiboot returns a fixed value built into it, so a board with a different ' +
      'chip can report the expected signature. Identifying the chip needs a sketch reading the ' +
      'signature row, or an ISP programmer. Writes nothing, but opening the port resets the ' +
      'board and restarts its sketch. Fuses and lock bits cannot be read through a serial ' +
      'bootloader and are not reported as read. Use it to check whether a board carries an ' +
      'unmodified bootloader.',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    input: z.object({
      port: z
        .string()
        .optional()
        .describe(
          'Serial port, e.g. COM5 or /dev/cu.usbmodem1101. Required to open a board: a dry run can suggest one.',
        ),
      fqbn: z
        .string()
        .optional()
        .describe('Board the reported signature is compared with. Default arduino:avr:uno.'),
      readFlash: z
        .boolean()
        .optional()
        .describe(
          'Default true: also read the whole flash (about 5 s on an UNO, 30 s on a Mega) to ' +
            'compare the bootloader and hash the sketch. false reads only the signature.',
        ),
      dryRun: z
        .boolean()
        .optional()
        .describe(
          'Resolve board, avrdude and port and return the exact command without running it.',
        ),
    }),
    summarize: (data: ChipInfoData) => summarizeChipInfo(data),
    handler: (args, tool) => chipInfo(deps, args, tool),
  });
}

interface ChipInfoArgs {
  port?: string | undefined;
  fqbn?: string | undefined;
  readFlash?: boolean | undefined;
  dryRun?: boolean | undefined;
}

async function chipInfo(
  deps: ArduinoToolDeps,
  args: ChipInfoArgs,
  tool: ToolContext,
): Promise<ChipInfoData> {
  const { ctx } = deps;
  const fqbn = assertFqbn(args.fqbn ?? DEFAULT_FQBN);
  refuseOtherFamilies(fqbn);
  const namedPort = args.port ? assertPort(args.port) : undefined;
  const { cli } = await deps.runtime.require();

  const { name, plan } = await boardPlan(deps, cli.executable, fqbn, tool);

  const avrdude = await ctx.locator.locate(avrdudeSpec(plan.avrdudePath), { refresh: true });
  if (!avrdude) {
    throw new EmbeddedError(
      'TOOLCHAIN_NOT_FOUND',
      `The avrdude that ${fqbn} uses is not installed at ${plan.avrdudePath}, or does not run.`,
      {
        remediation: [
          `Reinstall the board's core with arduino_install_core; it brings its avrdude with it.`,
          'Run arduino_doctor to check the installation.',
        ],
        details: { fqbn, avrdude: plan.avrdudePath },
      },
    );
  }
  await assertFile(plan.configPath, 'avrdude configuration', fqbn);

  const resolved = namedPort
    ? { port: namedPort, source: 'argument' as const }
    : {
        port: inferPort(await cli.boardList({}, callOptions(tool, PORT_LIST_TIMEOUT_MS)), fqbn),
        source: 'detected' as const,
      };

  const notes: string[] = [];
  const part = partByMcu(plan.mcu);
  let readFlash = args.readFlash !== false;
  if (readFlash && !part) {
    readFlash = false;
    notes.push(
      `The flash was not read: this tool does not know the flash layout of ${plan.mcu}, so it ` +
        'could not tell the bootloader from the sketch.',
    );
  }

  const argv = avrdudeReadArgv({
    configPath: plan.configPath,
    mcu: plan.mcu,
    protocol: plan.protocol,
    // avrdude 6.3 adds the `\\.\` prefix itself and takes `COM23` as given.
    port: toCliPath(resolved.port),
    speed: plan.speed,
    readFlash,
  });

  const data: ChipInfoData = {
    executed: false,
    fqbn,
    ...(name ? { board: name } : {}),
    port: resolved.port,
    portSource: resolved.source,
    mcu: plan.mcu,
    protocol: plan.protocol,
    speed: plan.speed,
    avrdude: {
      path: avrdude.path,
      config: plan.configPath,
      ...(avrdude.version ? { version: avrdude.version } : {}),
    },
    args: argv,
    command: displayCommand(avrdude.path, argv),
    resetsBoard: true,
    readFlash,
    chipIdentity: { confirmed: false, note: CHIP_IDENTITY_NOTE },
    fuses: {
      readable: false,
      stockValues: plan.fuses,
      note:
        'Fuses and lock bits cannot be read through a serial bootloader: Optiboot does not ' +
        'implement fuse reads, so avrdude would show 0x00 or garbage. Read them with an ISP ' +
        'programmer (USBasp, Atmel-ICE, or another Arduino running ArduinoISP), or from a ' +
        'sketch with boot_lock_fuse_bits_get() from <avr/boot.h>.',
    },
    notes,
  };
  if (args.dryRun === true) return data;
  // Reading writes nothing, but opening the port resets whichever board is there,
  // and matching an FQBN is not the same as being the board the caller meant.
  if (resolved.source === 'detected') {
    throw new EmbeddedError(
      'PORT_AMBIGUOUS',
      `${resolved.port} matches ${fqbn}, but no port was named, so nothing was opened.`,
      {
        hint: 'Opening the port resets the board on it.',
        remediation: [`If that is the board you mean, call again with \`port\` set to it.`],
        details: { suggestedPort: resolved.port, fqbn },
      },
    );
  }

  const stock = readFlash ? await loadStockBootloader(plan, notes) : undefined;
  const timeoutMs = BASE_TIMEOUT_MS + (readFlash && part ? flashReadMs(part, plan.speed) : 0);
  const started = Date.now();
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'embedded-mcp-avr-'));
  try {
    const lease = await ctx.ports.acquire(resolved.port, 'probe', {
      timeoutMs: PROBE_PORT_WAIT_MS,
      suspendSessions: true,
    });
    let run: RunResult;
    try {
      run = await ctx.runner.run(avrdude.path, argv, {
        cwd: workDir,
        timeoutMs,
        signal: tool.signal,
      });
    } finally {
      // Released on failure too: a failed probe is when the user wants the monitor back.
      await lease.release();
    }
    data.executed = true;
    data.durationMs = Date.now() - started;
    if (lease.suspendedSessions.length > 0) {
      data.suspendedSessions = stateAfterRelease(deps, lease.suspendedSessions);
    }

    const output = `${run.stdout}\n${run.stderr}`;
    const parsed = parseAvrdudeRead(output);
    applySignature(data, parsed, part);
    if (!data.signature) data.avrdudeOutput = normaliseUploaderText(output).slice(-4000);
    if (parsed.firmwareVersion !== undefined || parsed.hardwareVersion !== undefined) {
      data.bootloaderReply = {
        ...(parsed.firmwareVersion ? { firmwareVersion: parsed.firmwareVersion } : {}),
        ...(parsed.hardwareVersion !== undefined
          ? { hardwareVersion: parsed.hardwareVersion }
          : {}),
      };
    }

    if (run.code !== 0) {
      // A wrong or unreadable signature is the answer, not a failure: avrdude
      // stops before any -U operation, so there is simply no flash to show.
      if (data.signature && (parsed.mismatch || data.signature.invalid)) {
        data.readFlash = false;
        return data;
      }
      throw await avrdudeFailure(deps, run, resolved.port, data, tool);
    }

    if (readFlash && part) {
      const image = await readFlashImage(workDir, part, parsed);
      data.flash = analyseFlash(
        image,
        bootSection(plan, part, stock?.hex),
        stock,
        stockMissing(plan, stock),
      );
    }
    return data;
  } finally {
    await fs.rm(workDir, { recursive: true, force: true });
  }
}

async function boardPlan(
  deps: ArduinoToolDeps,
  executable: ResolvedExecutable,
  fqbn: string,
  tool: ToolContext,
): Promise<{ name?: string; plan: AvrReadPlan }> {
  const argv = boardPropertiesArgv(fqbn);
  const run = await deps.ctx.runner.run(executable, argv, {
    timeoutMs: PROPERTIES_TIMEOUT_MS,
    signal: tool.signal,
  });
  if (run.code !== 0) {
    // Recorded on 1.5.1: `{"error": "Error getting board details: Unknown FQBN: ..."}` on stderr.
    const reported = cliError(run.stderr) ?? cliError(run.stdout);
    const unknown = /Unknown FQBN|not found/i.test(reported ?? '');
    throw new EmbeddedError(
      unknown ? 'INVALID_ARGUMENT' : 'TOOL_FAILED',
      reported ?? `arduino-cli board details exited with code ${run.code}.`,
      {
        remediation: unknown
          ? [
              'Check the FQBN with arduino_list_boards or arduino_search_boards.',
              "Install the board's core with arduino_install_core if it is missing.",
            ]
          : ['Run arduino_doctor to check the arduino-cli installation.'],
        stderrTail: run.stderr,
        details: { fqbn, args: argv },
      },
    );
  }
  const { name, properties } = parseBuildProperties(run.stdout);
  const plan = planFromProperties(fqbn, properties, deps.ctx.os);
  return { ...(name ? { name } : {}), plan };
}

function cliError(text: string): string | undefined {
  try {
    const parsed = JSON.parse(text.trim()) as { error?: unknown };
    return typeof parsed.error === 'string' ? parsed.error : undefined;
  } catch {
    return undefined;
  }
}

async function assertFile(file: string, label: string, fqbn: string): Promise<void> {
  try {
    if ((await fs.stat(file)).isFile()) return;
  } catch {
    // Reported below.
  }
  throw new EmbeddedError('TOOLCHAIN_NOT_FOUND', `The ${label} for ${fqbn} is missing: ${file}`, {
    remediation: ["Reinstall the board's core with arduino_install_core."],
    details: { fqbn, file },
  });
}

/**
 * The stock bootloader is read from `<platform>/bootloaders/<bootloader.file>`,
 * where the IDE's "Burn Bootloader" takes it from, and only from inside that
 * directory: the file name comes from a third-party boards.txt.
 */
async function loadStockBootloader(
  plan: AvrReadPlan,
  notes: string[],
): Promise<{ file: string; hex: HexImage } | undefined> {
  if (!plan.bootloaderFile || !plan.platformPath) return undefined;
  const dir = path.resolve(plan.platformPath, 'bootloaders');
  const file = path.resolve(dir, plan.bootloaderFile);
  if (!isInside(file, dir) || path.extname(file).toLowerCase() !== '.hex') {
    notes.push(
      `The stock bootloader ${plan.bootloaderFile} is not a .hex file under ${dir}; not compared.`,
    );
    return undefined;
  }
  try {
    const [realDir, realFile] = await Promise.all([fs.realpath(dir), fs.realpath(file)]);
    if (!isInside(realFile, realDir) || path.extname(realFile).toLowerCase() !== '.hex') {
      notes.push(
        `The stock bootloader ${plan.bootloaderFile} is not a .hex file under ${dir}; not compared.`,
      );
      return undefined;
    }
    const text = await fs.readFile(realFile, 'utf8');
    return { file: plan.bootloaderFile, hex: parseIntelHex(text, plan.bootloaderFile) };
  } catch (err) {
    notes.push(
      `The stock bootloader ${file} could not be read (${err instanceof Error ? err.message : String(err)}); not compared.`,
    );
    return undefined;
  }
}

function stockMissing(
  plan: AvrReadPlan,
  stock: { file: string; hex: HexImage } | undefined,
): string | undefined {
  if (stock) return undefined;
  return plan.bootloaderFile
    ? `The stock bootloader ${plan.bootloaderFile} could not be read.`
    : 'The board definition names no stock bootloader.';
}

/**
 * The boot section's start: from the BOOTSZ fuse bits the board's boards.txt
 * burns, which is the hardware's own boundary; failing that, from where the
 * stock bootloader's data starts; failing that, there is no boot section to
 * speak of and everything is counted as sketch.
 */
function bootSection(plan: AvrReadPlan, part: AvrPart, stock?: HexImage): BootSection {
  const fuse = part.boot.fuse === 'high' ? plan.fuses.high : plan.fuses.extended;
  const bytes = bootSectionBytes(part, fuse);
  if (bytes !== undefined && bytes < part.flashBytes) {
    return {
      start: part.flashBytes - bytes,
      source: part.boot.fuse === 'high' ? 'high-fuse' : 'extended-fuse',
    };
  }
  if (stock?.minAddress !== undefined && stock.minAddress < part.flashBytes) {
    return { start: stock.minAddress, source: 'stock-hex' };
  }
  return { start: part.flashBytes, source: 'stock-hex' };
}

/** Ten bits per byte on the wire, the hex framing roughly doubles it, and a margin for paging. */
function flashReadMs(part: AvrPart, speed: number): number {
  return Math.ceil(((part.flashBytes * 10) / speed) * 1000 * 3);
}

/**
 * avrdude writes only up to the last non-0xFF byte (avr.c, avr_mem_hiaddr), so
 * an empty flash leaves a file with no data records and a stock UNO a full one.
 * The rest is erased flash and is filled in as 0xFF.
 */
async function readFlashImage(
  workDir: string,
  part: AvrPart,
  parsed: ParsedRead,
): Promise<Uint8Array> {
  let text: string;
  try {
    text = await fs.readFile(path.join(workDir, FLASH_FILE), 'utf8');
  } catch {
    if (parsed.flashEmpty) return new Uint8Array(part.flashBytes).fill(0xff);
    throw new EmbeddedError(
      'TOOL_FAILED',
      'avrdude exited cleanly but wrote no flash image, so nothing could be compared.',
      {
        remediation: ['Call arduino_chip_info again; if it repeats, run it with readFlash: false.'],
      },
    );
  }
  const hex = parseIntelHex(text, 'flash image read from the board');
  const { bytes, outside } = fillImage(hex, part.flashBytes);
  if (outside > 0) {
    throw new EmbeddedError(
      'TOOL_FAILED',
      `The flash image avrdude read is larger than the ${part.name}'s ${part.flashBytes} bytes.`,
      { details: { bytesOutside: outside } },
    );
  }
  return bytes;
}

function applySignature(data: ChipInfoData, parsed: ParsedRead, expectedPart?: AvrPart): void {
  const sig = parsed.signature;
  if (!sig) return;
  const expected = expectedPart?.signature ?? parsed.mismatch?.expected;
  const expectedName = expectedPart?.name ?? parsed.mismatch?.expectedFor;
  const part = sig.part ?? partBySignature(sig.bytes);
  data.signature = {
    source: 'bootloader',
    bytes: sig.bytes,
    formatted: formatSignature(sig.bytes),
    invalid: sig.invalid,
    ...(part ? { part: part.name } : {}),
    ...(sig.avrdudeGuess ? { avrdudeGuess: sig.avrdudeGuess } : {}),
    ...(expected
      ? { expected, bootloaderMatchesFqbn: !sig.invalid && expected === sig.bytes }
      : {}),
    ...(expectedName ? { expectedPart: expectedName } : {}),
  };
}

async function avrdudeFailure(
  deps: ArduinoToolDeps,
  run: RunResult,
  port: string,
  data: ChipInfoData,
  tool: ToolContext,
): Promise<EmbeddedError> {
  const output = normaliseUploaderText(`${run.stdout}\n${run.stderr}`);
  const details: Record<string, unknown> = { command: data.command, exitCode: run.code, port };
  // A read that fails after the signature check still has what the bootloader said.
  if (data.signature) details.signature = data.signature;
  const classified = classifyAvrdude(output, port);
  if (!classified) {
    return new EmbeddedError(
      'TOOL_FAILED',
      `avrdude exited with code ${run.code} reading ${port}.`,
      {
        remediation: ["Read stderrTail: it is avrdude's own explanation."],
        stderrTail: output,
        details,
      },
    );
  }

  const message =
    classified.kind === 'not-in-sync'
      ? `The port ${port} opened, but no bootloader answered avrdude on it (stk500 "not in ` +
        'sync"), so nothing could be read. Nothing was written.'
      : classified.kind === 'verify-mismatch'
        ? `avrdude reported a verification error reading ${port}. Nothing was written.`
        : classified.message.replace(
            /Nothing was written to the board\./,
            'Nothing was read or written.',
          );
  // The classifier words its next steps for arduino_upload.
  let remediation = classified.remediation.map((r) =>
    r
      .replace(/arduino_upload/g, 'arduino_chip_info')
      .replace(/for an upload/g, 'for a probe')
      .replace(/upload to the port/g, 'use the port'),
  );
  let suspects: string[] | undefined;

  if (classified.kind === 'port-busy') {
    const found = await findSuspectedPortHolders(deps.ctx.os, deps.ctx.runner, tool.signal, port);
    const first = found[0];
    if (first) {
      suspects = found.map((s) => `${s.description} (${s.image}${s.pid ? `, pid ${s.pid}` : ''})`);
      remediation = [
        isArduinoSerialMonitor(first.image)
          ? `The Arduino IDE Serial Monitor is probably open on ${port}: close it (or the Serial ` +
            'Plotter), then call arduino_chip_info again.'
          : `Close ${first.description} if it is connected to ${port}, then call arduino_chip_info again.`,
        ...remediation,
      ];
    }
  }

  return new EmbeddedError(classified.code, message, {
    ...(classified.hint ? { hint: classified.hint } : {}),
    remediation,
    retryable: classified.retryable,
    stderrTail: output,
    details: {
      ...details,
      reason: classified.kind,
      evidence: classified.evidence,
      ...(suspects ? { suspectedHolders: suspects } : {}),
    },
  });
}

/** As in upload.ts: a session that could not be resumed only shows in its state. */
function stateAfterRelease(
  deps: ArduinoToolDeps,
  sessionIds: string[],
): Array<{ sessionId: string; stateAfter: string }> {
  const sessions = deps.ctx.serial.list();
  return sessionIds.map((sessionId) => ({
    sessionId,
    stateAfter: sessions.find((s) => s.sessionId === sessionId)?.state ?? 'closed',
  }));
}

function baseFqbn(fqbn: string): string {
  return fqbn.split(':').slice(0, 3).join(':');
}

function inferPort(ports: DetectedPort[], fqbn: string): string {
  const wanted = baseFqbn(fqbn);
  const candidates = ports.filter((p) =>
    p.matchingBoards.some((b) => b.fqbn !== undefined && baseFqbn(b.fqbn) === wanted),
  );
  const first = candidates[0];
  if (candidates.length === 1 && first) return first.address;

  if (candidates.length === 0) {
    throw new EmbeddedError(
      'PORT_NOT_FOUND',
      `No connected board is detected as ${fqbn}, and no port was given.`,
      {
        remediation: [
          'Run arduino_list_boards to see what is connected.',
          'Pass the port explicitly if the board is a clone that discovery does not identify ' +
            '(a CH340 or CP2102 USB chip is not recognised as an UNO).',
        ],
        details: { fqbn, detectedPorts: ports.map((p) => p.address) },
      },
    );
  }
  throw new EmbeddedError(
    'PORT_AMBIGUOUS',
    `${candidates.length} connected boards match ${fqbn}, so the target is ambiguous.`,
    {
      remediation: [
        `Pass one of these as \`port\`: ${candidates.map((c) => c.address).join(', ')}`,
      ],
      details: { fqbn, candidates: candidates.map((c) => c.address) },
    },
  );
}

/** avrdude takes serial names only here: `-Pnet:` and `-Pusb` are other kinds of target. */
function assertPort(port: string): string {
  if (isValidPortName(port)) return port;
  throw new EmbeddedError('INVALID_ARGUMENT', `\`${port}\` is not a usable serial port.`, {
    remediation: ['Use the port exactly as arduino_list_boards reports it, e.g. COM5.'],
    details: { port },
  });
}

function hex16(n: number): string {
  return `0x${n.toString(16).toUpperCase().padStart(4, '0')}`;
}

function describeBootloader(b: BootloaderReport): string {
  const range = `${hex16(b.sectionStart)}-${hex16(b.sectionStart + b.sectionBytes - 1)}, ${b.sectionBytes} bytes`;
  const where = `Boot section (${range}, sized from the ${b.sectionSource.replace('-', ' ')})`;
  switch (b.status) {
    case 'empty':
      return `${where}: empty (all 0xFF). There is no bootloader; the board was flashed over ISP.`;
    case 'exact-match':
      return `${where}: exact match with the core's stock ${b.stockFile} (${b.comparedBytes} bytes compared, rest erased).`;
    case 'differs': {
      const parts: string[] = [];
      if (b.differingBytes) {
        parts.push(
          `${b.differingBytes} of ${b.comparedBytes} bytes differ from the core's stock ${b.stockFile}` +
            (b.firstDifferences?.[0] ? ` (first at ${b.firstDifferences[0]})` : ''),
        );
      } else {
        parts.push(`all ${b.comparedBytes} bytes of the stock ${b.stockFile} match`);
      }
      if (b.extraBytes) parts.push(`${b.extraBytes} bytes outside it are not erased`);
      return `${where}: NOT the stock bootloader: ${parts.join('; ')}. sha256 ${b.sha256.slice(0, 16)}.`;
    }
    default:
      return `${where}: ${b.usedBytes} bytes in use, not compared. ${b.reason ?? ''}`.trim();
  }
}

export function summarizeChipInfo(data: ChipInfoData): string {
  const portLine =
    data.portSource === 'detected'
      ? `${data.port} (suggested: the only connected board detected as ${data.fqbn})`
      : data.port;

  if (!data.executed) {
    return [
      'Dry run. The port was not opened.',
      `Would read ${data.readFlash ? 'the signature and the whole flash' : 'the signature'} from ` +
        `the bootloader on ${portLine} (${data.protocol}, ${data.speed} baud, as a ${data.mcu}).`,
      `Command: ${data.command}`,
      'Running it resets the board; its sketch restarts afterwards.',
      ...data.notes,
    ].join('\n');
  }

  const lines: string[] = [];
  const sig = data.signature;
  if (!sig) {
    lines.push(
      `avrdude reached the bootloader on ${portLine} but printed no device signature; its output is in avrdudeOutput.`,
    );
  } else if (sig.invalid) {
    lines.push(
      `Signature read as ${sig.formatted} on ${portLine}: not a valid AVR signature. Whatever ` +
        'answered speaks the bootloader protocol but did not return a real signature; the flash ' +
        'was not read.',
    );
  } else if (sig.bootloaderMatchesFqbn === false) {
    lines.push(
      `SIGNATURE MISMATCH on ${portLine}: the bootloader reports ${sig.formatted}` +
        ` (${sig.part ?? 'not a part this tool knows'}), but ${data.fqbn} expects ` +
        `${sig.expectedPart ?? 'another part'} (${formatSignature(sig.expected ?? '')}). avrdude ` +
        'stopped there, so the flash was not read.',
    );
  } else {
    lines.push(
      `The bootloader on ${portLine} reports signature ${sig.formatted}` +
        ` (${sig.part ?? sig.avrdudeGuess ?? 'unknown part'})` +
        (sig.bootloaderMatchesFqbn ? `, the value ${data.fqbn} expects.` : '.'),
    );
  }
  if (sig && !sig.invalid) lines.push(data.chipIdentity.note);
  if (data.bootloaderReply?.firmwareVersion) {
    lines.push(
      `The bootloader reports firmware version ${data.bootloaderReply.firmwareVersion} ` +
        `over the ${data.protocol} protocol.`,
    );
  }

  const flash = data.flash;
  if (flash) {
    lines.push(describeBootloader(flash.bootloader));
    if (flash.optibootWord.version) {
      lines.push(
        `Last word of flash (Optiboot's version slot): ${flash.optibootWord.raw} = Optiboot ` +
          `${flash.optibootWord.version}, if the bootloader is Optiboot.`,
      );
    }
    lines.push(
      flash.application.empty
        ? 'Sketch area: empty (all 0xFF).'
        : `Sketch: ${flash.application.bytes} bytes up to the last programmed byte, sha256 ` +
            `${flash.application.sha256?.slice(0, 16)}.`,
    );
  }

  const f = data.fuses.stockValues;
  lines.push(
    'Fuses and lock bits were NOT read: a serial bootloader cannot read them. ' +
      `boards.txt burns L=${f.low ?? '?'} H=${f.high ?? '?'} E=${f.extended ?? '?'} lock=${f.lock ?? '?'}; ` +
      'check them with an ISP programmer or from a sketch with boot_lock_fuse_bits_get().',
    'Opening the port reset the board; its sketch restarted afterwards.',
    'A stock bootloader says nothing about the chip beneath it: clones burn the same bootloader ' +
      'file onto other parts.',
    ...data.notes,
  );

  for (const s of data.suspendedSessions ?? []) {
    lines.push(
      s.stateAfter === 'open'
        ? `Paused serial session ${s.sessionId} for the probe and resumed it.`
        : `Serial session ${s.sessionId} was paused for the probe and is now ${s.stateAfter}.`,
    );
  }
  return lines.join('\n');
}
