/**
 * What the hardware suites share, above all the checks that stop them reaching
 * the wrong board.
 *
 * With EMBEDDED_MCP_HIL=1 the `hil` project runs every `*.hil.ts` file, so the
 * documented command for an UNO also collects the XIAO suites, and those write
 * raw ESP images and erase whole chips. Each suite therefore decides for itself
 * whether it may run: `boardGate` compares the configured FQBN, and
 * `requireBoard` then compares what is really on the port, so a stale port name
 * fails before the first write instead of flashing whatever answers there.
 *
 * The decisions are pure functions because nothing else exercises them: these
 * suites only run with hardware attached, and a gate that is wrong must be found
 * by `test/unit/hil-support.test.ts`, not by a board. Where one depends on the
 * host it takes an `OsInfo`, so `test/unit/hil-windows.test.ts` can run it as
 * Windows from any machine.
 *
 * Not matched by the `hil` include, so it never runs as a test file itself.
 */

import { appendFileSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import type { OsInfo } from '../../src/core/os/platform.js';
import { currentOsInfo } from '../../src/core/os/platform.js';
import { portKey, samePort } from '../../src/core/os/ports.js';
import { arduinoDataDirs } from '../../src/core/toolchain/install-roots.js';
import type { ServerHarness, ToolOutcome } from '../integration/server-harness.js';
import { copySketches, serverEnv, startServer } from '../integration/server-harness.js';

export const XIAO_FQBN = 'esp32:esp32:XIAO_ESP32C3';
export const UNO_FQBN = 'arduino:avr:uno';
export const UNO_Q_FQBN = 'arduino:zephyr:unoq';

/** What must be on a port before a suite writes to it. An id is `vvvv` or `vvvv:pppp`. */
export interface BoardIdentity {
  label: string;
  usb: readonly string[];
  /** Vendors that prove nothing alone, so arduino-cli has to name the board as well. */
  bridgeVendors?: readonly string[];
}

/**
 * WCH, Silicon Labs and FTDI sell generic USB bridges, found on AVR clones and on
 * ESP32 dev boards alike, so their vendor id cannot tell the two apart. Accepting
 * one needs arduino-cli to name an AVR board on the port as well. The trade-off is
 * that arduino-cli rarely identifies a bridge, so most clones are refused here:
 * for a suite that writes to the board, that is the failure to prefer.
 */
const GENERIC_BRIDGE_VENDORS = ['1a86', '10c4', '0403'];

/**
 * Every native-USB ESP32-C3, S3, C6 and H2 reports this id, so it narrows the chip
 * only to a family. `requireEspTarget` is what confirms a C3.
 */
export const XIAO_BOARD: BoardIdentity = { label: 'a XIAO ESP32-C3', usb: ['303a:1001'] };
export const UNO_BOARD: BoardIdentity = {
  label: 'an Arduino UNO or clone',
  usb: ['2341', '2a03', ...GENERIC_BRIDGE_VENDORS],
  bridgeVendors: GENERIC_BRIDGE_VENDORS,
};
export const UNO_Q_BOARD: BoardIdentity = { label: 'an Arduino UNO Q', usb: ['2341:0078'] };
export const AVR_BOARD: BoardIdentity = { ...UNO_BOARD, label: 'an AVR Arduino or clone' };

/** The identity a board must prove. Only boards the suites know how to check qualify. */
export function identityForFqbn(fqbn: string): BoardIdentity | undefined {
  if (fqbn === XIAO_FQBN) return XIAO_BOARD;
  if (fqbn === UNO_FQBN) return UNO_BOARD;
  if (fqbn === UNO_Q_FQBN) return UNO_Q_BOARD;
  return undefined;
}

/** The identity the serial echo suite must see, for the FQBNs it can check. */
export function echoBoardIdentity(fqbn: string): BoardIdentity | undefined {
  if (fqbn === XIAO_FQBN) return XIAO_BOARD;
  if (fqbn.startsWith('arduino:avr:')) return AVR_BOARD;
  return undefined;
}

export interface HilEnv {
  port: string;
  fqbn: string;
  port2: string;
  fqbn2: string;
  mpyFirmware: string;
  bootApp0: string;
  unoQWrite: boolean;
  unoQRestore: string;
  metricsFile: string;
}

/**
 * cmd.exe keeps what POSIX shells drop: `set X="C:\\a b\\fw.bin"` stores the quotes,
 * and `set X=COM5 && npm ...` stores the space before the `&&`. Left in, a quoted
 * firmware path fails the .bin check and a spaced FQBN skips the whole suite.
 */
function setting(value: string | undefined): string {
  return (value ?? '')
    .trim()
    .replace(/^"(.*)"$/, '$1')
    .trim();
}

export function readHilEnv(env: NodeJS.ProcessEnv = process.env): HilEnv {
  return {
    port: setting(env.EMBEDDED_MCP_HIL_PORT),
    fqbn: setting(env.EMBEDDED_MCP_HIL_FQBN),
    port2: setting(env.EMBEDDED_MCP_HIL_PORT2),
    fqbn2: setting(env.EMBEDDED_MCP_HIL_FQBN2),
    mpyFirmware: setting(env.EMBEDDED_MCP_HIL_MPY_FIRMWARE),
    bootApp0: setting(env.EMBEDDED_MCP_HIL_BOOT_APP0),
    unoQWrite: setting(env.EMBEDDED_MCP_HIL_UNOQ_WRITE) === '1',
    unoQRestore: setting(env.EMBEDDED_MCP_HIL_UNOQ_RESTORE),
    metricsFile: setting(env.EMBEDDED_MCP_HIL_METRICS_FILE),
  };
}

/** Why a suite for these boards must not run, or undefined when it may. */
export function boardGate(env: HilEnv, fqbn: string | readonly string[]): string | undefined {
  if (!env.port) return 'EMBEDDED_MCP_HIL_PORT is not set.';
  const wanted = typeof fqbn === 'string' ? [fqbn] : fqbn;
  if (!wanted.includes(env.fqbn)) {
    const names = wanted.join(' or ');
    return `this suite is for ${names}, and EMBEDDED_MCP_HIL_FQBN is ${env.fqbn || 'not set'}.`;
  }
  return undefined;
}

/** Why the steps that need a second board must not run, or undefined when they may. */
export function secondBoardGate(env: HilEnv): string | undefined {
  if (!env.port2 || !env.fqbn2) {
    return 'Needs a second board: set EMBEDDED_MCP_HIL_PORT2 and EMBEDDED_MCP_HIL_FQBN2.';
  }
  // Two spellings of one device would make "the other board" this board.
  if (portKey(env.port2) === portKey(env.port)) {
    return 'EMBEDDED_MCP_HIL_PORT2 names the same device as EMBEDDED_MCP_HIL_PORT.';
  }
  return undefined;
}

/** Why the MicroPython steps must not run, or undefined when they may. */
export function mpyFirmwareGate(env: HilEnv): string | undefined {
  if (!env.mpyFirmware) {
    return 'Set EMBEDDED_MCP_HIL_MPY_FIRMWARE to a MicroPython .bin for this board.';
  }
  if (!env.mpyFirmware.toLowerCase().endsWith('.bin')) {
    return `EMBEDDED_MCP_HIL_MPY_FIRMWARE must name a .bin, not ${env.mpyFirmware}.`;
  }
  return undefined;
}

/**
 * Resolves the Arduino sketch folder name for `restoreDir` (`<name>/<name>.ino`),
 * or throws if `restoreDir` has no `.ino` or multiple `.ino` files without a
 * folder-matching entry.
 */
export function unoQRestoreSketchName(restoreDir: string): string {
  const folder = path.basename(path.resolve(restoreDir));
  const inoFiles = readdirSync(restoreDir).filter((name) => name.toLowerCase().endsWith('.ino'));
  if (inoFiles.length === 0) {
    throw new Error(`EMBEDDED_MCP_HIL_UNOQ_RESTORE (${restoreDir}) contains no .ino sketch file.`);
  }
  const exact = inoFiles.find((name) => name.slice(0, -4) === folder);
  if (exact) return folder;
  if (inoFiles.length === 1 && inoFiles[0]) {
    return inoFiles[0].slice(0, -4);
  }
  throw new Error(
    `EMBEDDED_MCP_HIL_UNOQ_RESTORE (${restoreDir}) has multiple .ino files and none matches folder ${folder}.`,
  );
}

/**
 * Why a real UNO Q upload must not run, or undefined when both explicit opt-in
 * and a valid user-supplied restore sketch directory are present (no automatic fallback).
 */
export function unoQWriteGate(env: HilEnv): string | undefined {
  if (!env.unoQWrite) {
    return 'UNO Q real upload requires explicit opt-in: set EMBEDDED_MCP_HIL_UNOQ_WRITE=1.';
  }
  if (!env.unoQRestore) {
    return 'UNO Q real upload requires EMBEDDED_MCP_HIL_UNOQ_RESTORE pointing to a user-supplied restore sketch directory.';
  }
  try {
    if (!statSync(env.unoQRestore).isDirectory()) {
      return `EMBEDDED_MCP_HIL_UNOQ_RESTORE must be a sketch directory, not ${env.unoQRestore}.`;
    }
    unoQRestoreSketchName(env.unoQRestore);
  } catch (err) {
    return err instanceof Error && err.message.includes('EMBEDDED_MCP_HIL_UNOQ_RESTORE')
      ? err.message
      : `EMBEDDED_MCP_HIL_UNOQ_RESTORE does not exist: ${env.unoQRestore}.`;
  }
  return undefined;
}

export interface PortRow {
  path: string;
  vendorId?: string;
  productId?: string;
  friendlyName?: string;
  chip?: string;
  serialNumber?: string;
}

export function findPort<T extends PortRow>(ports: readonly T[], port: string): T | undefined {
  const wanted = portKey(port);
  return ports.find((p) => portKey(p.path) === wanted);
}

/** What is wrong with the device on `port`, or undefined when it is the expected board. */
export function identityProblem(
  ports: readonly PortRow[],
  port: string,
  expected: BoardIdentity,
): string | undefined {
  const row = findPort(ports, port);
  if (!row) return `${port} is not in the port list: ${ports.map((p) => p.path).join(', ')}.`;
  const id = `${row.vendorId ?? '?'}:${row.productId ?? '?'}`.toLowerCase();
  const matches = expected.usb.some((want) => {
    const lower = want.toLowerCase();
    return id === lower || id.startsWith(`${lower}:`);
  });
  if (matches) return undefined;
  return `${port} is ${id}, which is not ${expected.label}. Nothing was written.`;
}

export interface DetectedBoard {
  port: string;
  fqbn?: string;
  name?: string;
}

/** Whether this port's vendor is one that proves nothing without arduino-cli's word. */
export function reliesOnBridge(row: PortRow | undefined, expected: BoardIdentity): boolean {
  const vendor = row?.vendorId?.toLowerCase();
  return (
    vendor !== undefined &&
    (expected.bridgeVendors ?? []).some((bridge) => bridge.toLowerCase() === vendor)
  );
}

/** What is wrong with a bridge port, or undefined when arduino-cli names an AVR board on it. */
export function bridgeProblem(boards: readonly DetectedBoard[], port: string): string | undefined {
  const wanted = portKey(port);
  const rows = boards.filter((b) => portKey(b.port) === wanted);
  if (rows.some((b) => b.fqbn?.startsWith('arduino:avr:'))) return undefined;
  const named = rows.flatMap((b) => (b.fqbn ? [b.fqbn] : []));
  return (
    `${port} is a generic USB bridge, and arduino-cli names ${named.join(', ') || 'no board'} ` +
    'on it rather than an AVR board, so it could be anything. Nothing was written.'
  );
}

/** What is wrong when `arduino_list_boards` does not confirm `arduino:zephyr:unoq` on `port`. */
export function unoQBoardListProblem(
  boards: readonly DetectedBoard[],
  port: string,
): string | undefined {
  const wanted = portKey(port);
  const rows = boards.filter((b) => portKey(b.port) === wanted);
  if (rows.some((b) => b.fqbn === UNO_Q_FQBN)) return undefined;
  const named = rows.flatMap((b) => (b.fqbn ? [b.fqbn] : []));
  return (
    `${port} is not reported as ${UNO_Q_FQBN} by arduino_list_boards ` +
    `(saw: ${named.join(', ') || 'nothing'}). Nothing was written.`
  );
}

/**
 * Throws before any UNO Q physical action unless `port_list` confirms `2341:0078`
 * AND `arduino_list_boards` confirms `arduino:zephyr:unoq` on that port.
 */
export async function requireUnoQBoard(server: ServerHarness, port: string): Promise<void> {
  await requireBoard(server, port, UNO_Q_BOARD);
  const listed = await server.callOk<{ boards: DetectedBoard[] }>('arduino_list_boards');
  const problem = unoQBoardListProblem(listed.boards, port);
  if (problem) throw new Error(problem);
}

/**
 * Resolves the UNO Q port for restore after an upload: prefers `portAfter ?? initialPort`,
 * verifies exact `2341:0078` + `arduino:zephyr:unoq` identity, and fails closed if missing
 * or mismatched.
 */
export async function requireUnoQRestorePort(
  server: ServerHarness,
  initialPort: string,
  portAfter?: string,
): Promise<string> {
  const targetPort = portAfter ?? initialPort;
  await requireUnoQBoard(server, targetPort);
  return targetPort;
}

/** Throws before any write if the port does not hold the board this suite is for. */
export async function requireBoard(
  server: ServerHarness,
  port: string,
  expected: BoardIdentity,
): Promise<void> {
  const data = await server.callOk<{ ports: PortRow[] }>('port_list', { refresh: true });
  const problem = identityProblem(data.ports, port, expected);
  if (problem) throw new Error(problem);
  if (!reliesOnBridge(findPort(data.ports, port), expected)) return;
  const listed = await server.callOk<{ boards: DetectedBoard[] }>('arduino_list_boards');
  const bridge = bridgeProblem(listed.boards, port);
  if (bridge) throw new Error(bridge);
}

/** Seen as arduino-cli's "uploading error: exit status 2", which names neither cause nor cure. */
export const SECOND_XIAO_HINT =
  'A XIAO left on MicroPython cannot take this upload. Run the restore in ' +
  'xiao-c3-adapters.hil.ts, or call esp_flash with the Arduino images, noStub: true and ' +
  "before: 'usb-reset', then run this suite again.";

/**
 * Throws unless the second board is present and proves to be what FQBN2 says.
 *
 * A suite flashes this board, so one it cannot recognise must stop the suite: only
 * a board with a known identity can be told from whatever else is plugged in.
 */
export async function requireSecondBoard(server: ServerHarness, env: HilEnv): Promise<void> {
  const data = await server.callOk<{ ports: PortRow[] }>('port_list', { refresh: true });
  if (!findPort(data.ports, env.port2)) {
    throw new Error(
      `EMBEDDED_MCP_HIL_PORT2 ${env.port2} is not in the port list: ` +
        `${data.ports.map((p) => p.path).join(', ')}. Nothing was written.`,
    );
  }
  const identity = identityForFqbn(env.fqbn2);
  if (!identity) {
    throw new Error(
      `EMBEDDED_MCP_HIL_FQBN2 is ${env.fqbn2}, which this suite cannot verify. ` +
        `Use ${XIAO_FQBN} or ${UNO_FQBN}. Nothing was written.`,
    );
  }
  await requireBoard(server, env.port2, identity);
}

/** What is wrong with the chip esptool reported, or undefined when it is the wanted one. */
export function espTargetProblem(
  port: string,
  wanted: string,
  target: string | undefined,
): string | undefined {
  if (target === wanted) return undefined;
  return `${port} is ${target ?? 'a chip esptool could not name'}, not ${wanted}. Nothing was written.`;
}

/**
 * Throws unless esptool confirms the chip, because a USB id only narrows it to a
 * family and these suites write at 0x0. A missing esptool throws rather than
 * skips: without this check the suite cannot be safe, so it must not start.
 */
export async function requireEspTarget(
  server: ServerHarness,
  port: string,
  wanted: string,
): Promise<void> {
  const gap = await toolchainGap(server, 'esptool');
  if (gap) throw new Error(`Cannot confirm the chip on ${port}: ${gap} Nothing was written.`);
  const info = await server.callOk<{ target?: string }>(
    'esp_chip_info',
    { port },
    { timeoutMs: 90_000 },
  );
  const problem = espTargetProblem(port, wanted, info.target);
  if (problem) throw new Error(problem);
}

/** The serial in a probe selector, which reads VID:PID[-IF][:SERIAL]. A MAC serial keeps its colons. */
export function probeSerial(selector: string): string | undefined {
  const serial = selector.split(':').slice(2).join(':');
  return serial === '' ? undefined : serial;
}

const comparableSerial = (serial: string) => serial.toLowerCase().replace(/[^0-9a-z]/g, '');

/**
 * Windows makes up a serial with `&` in it for a device that reports none. It names
 * a USB socket rather than a board, so comparing it would refuse the right probe.
 */
const boardSerial = (serial: string | undefined) => (serial?.includes('&') ? undefined : serial);

/**
 * Picks the probe that is the board on this suite's port, or says why none is.
 *
 * A reset or a chip read must not reach another board that shares the USB id. A
 * selector with no serial cannot be compared, so it is accepted only when it is
 * the sole candidate; the same goes when the port itself has no serial to compare.
 */
export function chooseProbe(
  selectors: readonly string[],
  portSerial: string | undefined,
): { selector: string } | { why: string } {
  if (selectors.length === 0) return { why: 'no matching probe was listed.' };
  const serial = boardSerial(portSerial);
  if (serial) {
    const wanted = comparableSerial(serial);
    const same = selectors.filter((s) => {
      const candidate = probeSerial(s);
      return candidate !== undefined && comparableSerial(candidate) === wanted;
    });
    const selector = same[0];
    if (same.length === 1 && selector) return { selector };
    if (selectors.some((s) => probeSerial(s) !== undefined)) {
      return { why: `no probe has the port's serial ${serial}: ${selectors.join(', ')}.` };
    }
  }
  const sole = selectors[0];
  if (selectors.length === 1 && sole) return { selector: sole };
  return { why: `several probes match and none can be tied to the port: ${selectors.join(', ')}.` };
}

export type Toolchain = 'arduino-cli' | 'esptool' | 'pio' | 'mpremote' | 'probe-rs';

/** A port name no device has, so asking about it can never reach a board. */
export function noSuchPort(host: OsInfo): string {
  return host.platform === 'win32' ? 'COM250' : '/dev/cu.embedded-mcp-hil-none';
}

/**
 * Why a toolchain cannot be used, or undefined when it can.
 *
 * Each is asked through a tool that touches no hardware. `embedded_doctor` only
 * reports arduino-cli, esptool and OpenOCD, so the others are found by calling
 * something that needs them and reading TOOLCHAIN_NOT_FOUND. A tool that is
 * present but broken is not a skip: that is a real failure and the step shows it.
 */
export async function toolchainGap(
  server: ServerHarness,
  tool: Toolchain,
  host: OsInfo = currentOsInfo(),
): Promise<string | undefined> {
  const missing = `${tool} is not installed, or the server cannot find it.`;
  if (tool === 'arduino-cli' || tool === 'esptool') {
    const data = await server.callOk<{ toolchains: Array<{ id: string; found: boolean }> }>(
      'embedded_doctor',
    );
    return data.toolchains.some((t) => t.id === tool && t.found) ? undefined : missing;
  }
  if (tool === 'probe-rs') {
    // With neither probe-rs nor OpenOCD this is an error; with OpenOCD alone it
    // succeeds and says it cannot list, and only probe-rs can do what the steps ask.
    const listed = await server.call<{ canList: boolean }>('probe_list', {});
    if (listed.error?.code === 'TOOLCHAIN_NOT_FOUND') return missing;
    return listed.data?.canList === false ? missing : undefined;
  }
  const probe =
    tool === 'pio'
      ? await server.call('pio_boards', { query: 'uno' }, { timeoutMs: 180_000 })
      : await server.call('mpy_info', { port: noSuchPort(host) });
  return probe.error?.code === 'TOOLCHAIN_NOT_FOUND' ? missing : undefined;
}

export interface Bench {
  server: ServerHarness;
  /** The only project root, so anything a step flashes has to sit under it. */
  dir: string;
  sketches: string;
  close(): Promise<void>;
}

export async function openBench(extraEnv: Record<string, string> = {}): Promise<Bench> {
  const workspace = await copySketches();
  try {
    const server = await startServer(
      serverEnv(workspace.dir, {
        EMBEDDED_MCP_PROJECT_ROOTS: workspace.dir,
        EMBEDDED_MCP_LOG_LEVEL: 'info',
        ...extraEnv,
      }),
    );
    return {
      server,
      dir: workspace.dir,
      sketches: workspace.sketches,
      close: async () => {
        await server.close();
        await workspace.cleanup();
      },
    };
  } catch (err) {
    await workspace.cleanup();
    throw err;
  }
}

export interface SessionInfo {
  sessionId: string;
  port: string;
  state: string;
  cursor: number;
}

export interface SessionOpen {
  session?: SessionInfo;
  resetLikely?: boolean | 'unknown';
  resetReason?: string;
}

export interface ReadData {
  sessionId: string;
  cursor: number;
  lines: string[];
  partial?: string;
  dropped: number;
  matched?: { pattern: string; line: string };
  state: string;
  events: Array<{ type: string; detail?: string }>;
}

export const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The first line of a tool's text, for a failure message or a log line. */
export const head = (text: string, length = 240) => text.split('\n')[0]?.slice(0, length) ?? '';

export function sessionIdOf(outcome: ToolOutcome<SessionOpen>): string {
  const id = outcome.data?.session?.sessionId;
  if (!id) throw new Error(`serial_open failed:\n${outcome.text}`);
  return id;
}

export interface ReadUntilResult {
  matched?: string;
  cursor: number;
  state: string;
  lines: string[];
  events: string[];
  dropped: number;
}

/**
 * Reads until a line matches or the deadline passes.
 *
 * Events are handed out once per read, so a single read could miss one, and the
 * cursor is carried forward so no output is read twice.
 */
export async function readUntil(
  server: ServerHarness,
  sessionId: string,
  pattern: string,
  options: { sinceCursor?: number; timeoutMs: number },
): Promise<ReadUntilResult> {
  const deadline = Date.now() + options.timeoutMs;
  const out: ReadUntilResult = { cursor: 0, state: 'open', lines: [], events: [], dropped: 0 };
  let cursor = options.sinceCursor;
  do {
    const args: Record<string, unknown> = {
      sessionId,
      until: pattern,
      waitMs: Math.min(30_000, Math.max(0, deadline - Date.now())),
    };
    if (cursor !== undefined) args.sinceCursor = cursor;
    const data = await server.callOk<ReadData>('serial_read', args, { timeoutMs: 45_000 });
    cursor = data.cursor;
    out.cursor = data.cursor;
    out.state = data.state;
    out.dropped += data.dropped;
    out.lines.push(...data.lines);
    out.events.push(...data.events.map((e) => e.type));
    if (data.matched) {
      out.matched = data.matched.line;
      return out;
    }
    if (data.state !== 'open') return out;
  } while (Date.now() < deadline);
  return out;
}

/** Opens a session for one step and closes it however the step ends. */
export async function withSession<T>(
  server: ServerHarness,
  args: Record<string, unknown>,
  body: (sessionId: string, opened: ToolOutcome<SessionOpen>) => Promise<T>,
): Promise<T> {
  const opened = await server.call<SessionOpen>('serial_open', args);
  const sessionId = sessionIdOf(opened);
  try {
    return await body(sessionId, opened);
  } finally {
    // A session left open would be suspended by the next flash and hide what
    // really failed, so closing must outlive a failed assertion.
    await server.call('serial_close', { sessionId }).catch(() => undefined);
  }
}

export const FIREHOSE_LINE = /^seq=(\d+) sum=(\d+) payload=0123456789abcdef0123456789abcdef$/;

/** Mirrors Firehose.ino: the sum of the ASCII digits of the sequence number, mod 256. */
export function firehoseChecksum(seq: number): number {
  let sum = 0;
  for (const digit of String(seq)) sum += digit.charCodeAt(0);
  return sum & 0xff;
}

export const MAX_GARBLED_SAMPLES = 10;
export const MAX_GARBLED_SAMPLE_CHARS = 120;

export interface GarbledSample {
  phase: 'pre' | 'mid';
  seqBefore: number;
  text: string;
}

export interface ReversalSample {
  prevSeq: number;
  nextSeq: number;
}

export interface FirehoseStats {
  received: number;
  intact: number;
  garbled: number;
  garbledPre: number;
  garbledMid: number;
  garbledSamples: GarbledSample[];
  reversals: number;
  reversalSamples: ReversalSample[];
  dropped: number;
  bytes: number;
  first: number;
  last: number;
}

export function emptyFirehoseStats(): FirehoseStats {
  return {
    received: 0,
    intact: 0,
    garbled: 0,
    garbledPre: 0,
    garbledMid: 0,
    garbledSamples: [],
    reversals: 0,
    reversalSamples: [],
    dropped: 0,
    bytes: 0,
    first: -1,
    last: -1,
  };
}

function formatGarbledSample(line: string): string {
  let escaped = '';
  for (const ch of line) {
    const code = ch.charCodeAt(0);
    if (ch === '\\') {
      escaped += '\\\\';
    } else if (code >= 0x20 && code < 0x7f) {
      escaped += ch;
    } else if (code <= 0xff) {
      escaped += `\\x${code.toString(16).padStart(2, '0')}`;
    } else {
      escaped += `\\u${code.toString(16).padStart(4, '0')}`;
    }
    if (escaped.length >= MAX_GARBLED_SAMPLE_CHARS) {
      return `${escaped.slice(0, MAX_GARBLED_SAMPLE_CHARS)}...`;
    }
  }
  return escaped;
}

export function tallyFirehose(stats: FirehoseStats, lines: readonly string[]): void {
  for (const line of lines) {
    stats.bytes += line.length + 1;
    const match = FIREHOSE_LINE.exec(line);
    if (!match) {
      // An empty line is the honest fragment of a line lost right up to its CR.
      if (line.length > 0) {
        stats.garbled++;
        const phase: 'pre' | 'mid' = stats.first < 0 ? 'pre' : 'mid';
        if (phase === 'pre') stats.garbledPre++;
        else stats.garbledMid++;
        if (stats.garbledSamples.length < MAX_GARBLED_SAMPLES) {
          stats.garbledSamples.push({
            phase,
            seqBefore: stats.last,
            text: formatGarbledSample(line),
          });
        }
      }
      continue;
    }
    stats.received++;
    const seq = Number(match[1]);
    if (firehoseChecksum(seq) === Number(match[2])) stats.intact++;
    if (stats.first < 0) {
      stats.first = seq;
    } else if (seq <= stats.last) {
      stats.reversals++;
      if (stats.reversalSamples.length < MAX_GARBLED_SAMPLES) {
        stats.reversalSamples.push({ prevSeq: stats.last, nextSeq: seq });
      }
    }
    stats.last = seq;
  }
}

/** Sequence numbers in the seen span that never arrived, or null if a reversal occurred. */
export function firehoseMissing(stats: FirehoseStats): number | null {
  if (stats.reversals > 0) return null;
  if (stats.first < 0) return 0;
  return Math.max(0, stats.last - stats.first + 1 - stats.received);
}

export interface FirehoseMetricRecord {
  timestamp: string;
  board: string;
  baud: number;
  durationMs: number;
  received: number;
  intact: number;
  garbled: number;
  garbledPre: number;
  garbledMid: number;
  reversals: number;
  missing: number | null;
  dropped: number;
  linesPerSecond: number;
  garbledSamples: GarbledSample[];
  reversalSamples: ReversalSample[];
}

export function buildFirehoseMetricRecord(
  board: string,
  baud: number,
  durationMs: number,
  stats: FirehoseStats,
): FirehoseMetricRecord {
  const seconds = Math.max(0.001, durationMs / 1000);
  return {
    timestamp: new Date().toISOString(),
    board,
    baud,
    durationMs,
    received: stats.received,
    intact: stats.intact,
    garbled: stats.garbled,
    garbledPre: stats.garbledPre,
    garbledMid: stats.garbledMid,
    reversals: stats.reversals,
    missing: firehoseMissing(stats),
    dropped: stats.dropped,
    linesPerSecond: Number((stats.received / seconds).toFixed(2)),
    garbledSamples: stats.garbledSamples.slice(0, MAX_GARBLED_SAMPLES),
    reversalSamples: stats.reversalSamples.slice(0, MAX_GARBLED_SAMPLES),
  };
}

export function appendHilMetric(metricsFile: string, record: FirehoseMetricRecord): void {
  if (!metricsFile) return;
  mkdirSync(path.dirname(metricsFile), { recursive: true });
  appendFileSync(metricsFile, `${JSON.stringify(record)}\n`, 'utf8');
}

export function appendHilCue(cueFile: string, message: string): void {
  if (!cueFile) return;
  mkdirSync(path.dirname(cueFile), { recursive: true });
  appendFileSync(
    cueFile,
    `${JSON.stringify({ timestamp: new Date().toISOString(), message })}\n`,
    'utf8',
  );
}

/** Polls a Firehose stream for `durationMs`, starting from what has already arrived. */
export async function sampleFirehose(
  server: ServerHarness,
  sessionId: string,
  durationMs: number,
): Promise<{ stats: FirehoseStats; cursor: number }> {
  const stats = emptyFirehoseStats();
  let { cursor } = await server.callOk<ReadData>('serial_read', { sessionId });
  const started = Date.now();
  while (Date.now() - started < durationMs) {
    const read = await server.callOk<ReadData>('serial_read', {
      sessionId,
      sinceCursor: cursor,
      maxBytes: 200_000,
    });
    cursor = read.cursor;
    stats.dropped += read.dropped;
    tallyFirehose(stats, read.lines);
    if (read.lines.length === 0) await pause(20);
  }
  return { stats, cursor };
}

/**
 * The sample rows of a recording's CSV.
 *
 * Not its line count: the first row is a header block padded to a fixed size, and
 * text lines are rows too, in the same `t_ms,text,...` columns. A sample leaves the
 * text cell empty, which tells it from a line even when the text holds a comma, and
 * the header starts with a name rather than a time.
 */
export function recordingSampleRows(csv: string): string[] {
  return csv.split('\n').filter((row) => /^\d+,,/.test(row));
}

/** `<label>-<stamp>`, where the stamp has no colons because Windows forbids them. */
export const recordingName = (label: string) =>
  new RegExp(`^${label}-\\d{8}T\\d{6}Z(-\\d+)?\\.csv$`);

/** The address only: `localhost` can resolve to ::1 on Windows, where nothing listens. */
export const DASHBOARD_URL = /^http:\/\/127\.0\.0\.1:(\d+)\/([0-9a-f]+)\/s\/([^/]+)\/$/;

const DASHBOARD_TIMEOUT_MS = 5_000;

export interface DashboardReply {
  status: number;
  body: string;
}

/**
 * A request to the dashboard, with a Host header of our choosing.
 *
 * Not fetch: it forbids setting Host, so a test of the rebinding check through it
 * would send the real one and pass for the wrong reason. No shared agent either, so
 * a kept-alive socket cannot make a stopped server look as if it still answers.
 */
export function dashboardRequest(
  port: number,
  pathname: string,
  host?: string,
): Promise<DashboardReply> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: pathname,
        agent: false,
        timeout: DASHBOARD_TIMEOUT_MS,
        ...(host === undefined ? {} : { headers: { Host: host } }),
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          body += chunk;
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on('timeout', () => req.destroy(new Error(`${pathname} did not answer in time`)));
    req.on('error', reject);
    req.end();
  });
}

/**
 * Whether a command names this port. Compared as a port, because the server passes
 * tools the plain `COM12` however the port was spelled to it.
 */
export function commandNamesPort(command: string, port: string): boolean {
  return command.split(/\s+/).some((word) => samePort(word.replaceAll('"', ''), port));
}

export interface CoreFolders {
  list(dir: string): string[];
  isFile(file: string): boolean;
}

function isFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

const hostFolders: CoreFolders = { list: (dir) => readdirSync(dir), isFile };

/**
 * Finds boot_app0.bin, which arduino-cli uses but leaves out of its build folder.
 *
 * It ships inside the installed esp32 core, so the path carries a version. The
 * newest installed core wins, matching what arduino-cli compiles with.
 */
export function findBootApp0(
  env: HilEnv,
  host: OsInfo = currentOsInfo(),
  folders: CoreFolders = hostFolders,
): string | undefined {
  if (env.bootApp0) return env.bootApp0;
  for (const root of arduinoDataDirs(host)) {
    const core = host.path.join(root, 'packages', 'esp32', 'hardware', 'esp32');
    let versions: string[];
    try {
      versions = [...folders.list(core)];
    } catch {
      continue;
    }
    versions.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    for (const version of versions) {
      const file = host.path.join(core, version, 'tools', 'partitions', 'boot_app0.bin');
      if (folders.isFile(file)) return file;
    }
  }
  return undefined;
}

export const NO_BOOT_APP0 =
  'boot_app0.bin was not found in an installed esp32 core; set EMBEDDED_MCP_HIL_BOOT_APP0.';

export interface FlashImage {
  offset: string;
  path: string;
}

interface CompileData {
  success?: boolean;
  buildPath?: string;
}

/** The four images of a build, where they were built and where they go under the root. */
export function espImageSet(
  buildPath: string,
  sketch: string,
  bootApp0: string,
  imageDir: string,
  paths: path.PlatformPath = path,
): { built: FlashImage[]; inRoot: FlashImage[] } {
  const built: FlashImage[] = [
    { offset: '0x0', path: paths.join(buildPath, `${sketch}.ino.bootloader.bin`) },
    { offset: '0x8000', path: paths.join(buildPath, `${sketch}.ino.partitions.bin`) },
    { offset: '0xe000', path: bootApp0 },
    { offset: '0x10000', path: paths.join(buildPath, `${sketch}.ino.bin`) },
  ];
  const inRoot = built.map((image) => ({
    offset: image.offset,
    path: paths.join(imageDir, paths.basename(image.path)),
  }));
  return { built, inRoot };
}

/**
 * Builds a sketch and copies its four images under the project root, where a
 * user's own build would sit: esp_flash refuses paths outside the roots, and
 * arduino-cli's build folder is outside them.
 */
export async function buildEspImages(
  bench: Bench,
  sketch: string,
  fqbn: string,
  bootApp0: string,
): Promise<{ built: FlashImage[]; inRoot: FlashImage[] }> {
  const compile = await bench.server.call<CompileData>(
    'arduino_compile',
    { sketch: path.join(bench.sketches, sketch), fqbn },
    { timeoutMs: 330_000 },
  );
  const buildPath = compile.data?.buildPath;
  if (!compile.ok || compile.data?.success !== true || !buildPath) {
    throw new Error(`arduino_compile ${sketch} failed:\n${compile.text}`);
  }
  const imageDir = path.join(bench.dir, 'images');
  await fs.mkdir(imageDir, { recursive: true });
  const images = espImageSet(buildPath, sketch, bootApp0, imageDir);
  for (const [index, image] of images.built.entries()) {
    const destination = images.inRoot[index];
    if (destination) await fs.copyFile(image.path, destination.path);
  }
  return images;
}
