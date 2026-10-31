/**
 * Running esptool against a board, under a port lease.
 *
 * Every call that opens the chip's serial port runs inside
 * `ctx.ports.withPort`, so a serial monitor this server has open on the port is
 * suspended for the operation and resumed afterwards. That matters twice over
 * on ESP32: esptool cannot open a port someone else holds, and its auto-reset
 * (DTR/RTS into EN and IO0) means a monitor resumed afterwards shows the fresh
 * boot log, which is usually the next thing the user wants to read.
 *
 * Chips on their own USB add a wrinkle: the ROM's USB device and the firmware's
 * can be different devices, so the port can vanish at reset and return under
 * another name. The lease and the session both name the old port, so the new
 * name is looked up here and reported, leaving the caller to reopen it.
 * [R] Written from esptool's reset code and Espressif's USB documentation; no
 * native-USB board has been through this path.
 */

import { setTimeout as delay } from 'node:timers/promises';
import { portKey } from '../../core/os/ports.js';
import type { PortPurpose } from '../../core/ports/types.js';
import type { RunResult } from '../../core/process/runner.js';
import type { PortEntry } from '../../core/serial/enumerator.js';
import type { ToolContext } from '../../mcp/registrar.js';
import type { AdapterContext } from '../types.js';
import { buildChildEnv } from './env.js';
import { stripAnsi } from './parse-build.js';
import type { FailureContext } from './parse-esptool.js';
import { classifyEsptoolFailure, isStubSilence } from './parse-esptool.js';
import { ESP_NATIVE_USB_VENDOR, isEspBridge } from './ports.js';
import type { Esptool } from './runtime.js';

/**
 * How long to queue behind another flash or probe of ours on the same port. A
 * monitor never makes us wait (it is suspended), and a holder in another
 * process fails at once with PORT_BUSY_EXTERNAL. Shorter than the coordinator's
 * default so a busy port comes back before a client's request timeout does.
 */
export const DEVICE_PORT_WAIT_MS = 30_000;

/** Long enough for a reset and USB enumeration, short enough not to stall a tool call. */
const REAPPEAR_POLLS = 8;
const REAPPEAR_POLL_MS = 500;

export interface SuspendedSession {
  sessionId: string;
  /** Where the session stood after the lease was released. */
  stateAfter: string;
}

export interface DeviceRun {
  result: RunResult;
  /** stdout and stderr together, ANSI-stripped: esptool 4 and 5 split them differently. */
  output: string;
  suspendedSessions: SuspendedSession[];
  /** Set when the board came back on a different port from the one it was run on. */
  portAfter?: string;
  /** The argv that actually succeeded, which is not `request.argv` after a ROM-loader retry. */
  argv: string[];
  /** Set when the first attempt failed and the ROM-loader retry is what worked. */
  romLoaderRetry?: { reason: string };
}

export interface DeviceRunRequest {
  port: string;
  purpose: Extract<PortPurpose, 'flash' | 'probe'>;
  esptool: Esptool;
  argv: string[];
  timeoutMs: number;
  operation: FailureContext['operation'];
  baud?: number;
  /**
   * The same command with `--no-stub --before usb-reset`. Run once, and only
   * when the chip is on its own USB and the first attempt got no serial data.
   * Left out when the caller already chose the ROM loader or a manual reset.
   */
  romLoaderArgv?: string[];
}

/** Why the ROM loader was used, for the result text. */
export const ROM_LOADER_REASON =
  'esptool got no serial data from the flasher stub on this native-USB port, so the command was repeated once with --no-stub --before usb-reset (ROM loader only).';

/** Listing is advice here: a failed enumeration must never fail a flash that worked. */
async function listPorts(ctx: AdapterContext): Promise<PortEntry[]> {
  try {
    return await ctx.enumerator.list({ refresh: true, includeAll: true });
  } catch {
    return [];
  }
}

/**
 * Where a port went, given what was connected before the run.
 *
 * Only a port that was there and is gone counts, and only a replacement that can
 * be pinned on this board: the same USB serial number, or else the single new
 * ESP-style port. Two new ports is a guess, and a guess here points the next
 * flash at the wrong board, so it reports nothing.
 */
export function findMovedPort(
  before: readonly PortEntry[],
  now: readonly PortEntry[],
  port: string,
): string | undefined {
  const key = portKey(port);
  const previous = before.find((p) => portKey(p.path) === key);
  if (!previous) return undefined;
  if (now.some((p) => portKey(p.path) === key)) return undefined;
  const known = new Set(before.map((p) => portKey(p.path)));
  const fresh = now.filter((p) => !known.has(portKey(p.path)));
  const sameBoard = previous.serialNumber
    ? fresh.find((p) => p.serialNumber === previous.serialNumber)
    : undefined;
  if (sameBoard) return sameBoard.path;
  const likely = fresh.filter(isEspBridge);
  return likely.length === 1 ? likely[0]?.path : undefined;
}

/** Polls only while the port is missing, so a board on a USB bridge costs one listing. */
async function waitForPortAfterReset(
  ctx: AdapterContext,
  before: readonly PortEntry[],
  port: string,
  pollMs: number,
): Promise<string | undefined> {
  const key = portKey(port);
  if (!before.some((p) => portKey(p.path) === key)) return undefined;
  for (let attempt = 0; attempt < REAPPEAR_POLLS; attempt++) {
    const now = await listPorts(ctx);
    if (now.some((p) => portKey(p.path) === key)) return undefined;
    const moved = findMovedPort(before, now, port);
    if (moved) return moved;
    if (attempt < REAPPEAR_POLLS - 1) await delay(pollMs);
  }
  return undefined;
}

export async function runOnDevice(
  ctx: AdapterContext,
  tool: ToolContext,
  request: DeviceRunRequest,
  options: { reappearPollMs?: number } = {},
): Promise<DeviceRun> {
  const key = portKey(request.port);
  const before = ctx.serial
    .list()
    .filter((s) => s.portKey === key && s.state === 'open')
    .map((s) => s.sessionId);
  const portsBefore = await listPorts(ctx);
  const entry = portsBefore.find((p) => portKey(p.path) === key);
  const nativeUsb = entry?.vendorId?.toLowerCase() === ESP_NATIVE_USB_VENDOR;

  // esptool needs none of ESP-IDF's environment, but a PYTHONHOME or MSYS
  // marker inherited by the host still breaks the venv console-script copy.
  const env = buildChildEnv(ctx.os, ctx.os.env, { vars: {}, pathEntries: [] });
  const execute = (argv: string[]) =>
    ctx.runner.run(request.esptool.tool.path, argv, {
      env,
      timeoutMs: request.timeoutMs,
      signal: tool.signal,
      maxOutputBytes: 1024 * 1024,
    });
  let argvUsed = request.argv;
  let retried = false;
  const result = await ctx.ports.withPort(
    request.port,
    request.purpose,
    async () => {
      const first = await execute(request.argv);
      if (
        first.code === 0 ||
        !nativeUsb ||
        !request.romLoaderArgv ||
        !isStubSilence(stripAnsi(`${first.stdout}\n${first.stderr}`))
      ) {
        return first;
      }
      // Inside the lease, so a suspended monitor stays suspended across both attempts.
      retried = true;
      argvUsed = request.romLoaderArgv;
      return execute(request.romLoaderArgv);
    },
    // Suspension is the default only for 'flash'; a probe resets the chip too
    // and needs the port just as exclusively.
    { timeoutMs: DEVICE_PORT_WAIT_MS, suspendSessions: true },
  );

  const sessions = ctx.serial.list();
  const suspendedSessions = before.map((sessionId) => ({
    sessionId,
    stateAfter: sessions.find((s) => s.sessionId === sessionId)?.state ?? 'closed',
  }));
  const output = stripAnsi(`${result.stdout}\n${result.stderr}`);
  const portAfter = await waitForPortAfterReset(
    ctx,
    portsBefore,
    request.port,
    options.reappearPollMs ?? REAPPEAR_POLL_MS,
  );

  if (result.code !== 0) {
    const error = classifyEsptoolFailure(output, {
      port: request.port,
      operation: request.operation,
      exitCode: result.code,
      display: result.display,
      nativeUsb,
      ...(retried ? { romLoaderTried: true } : {}),
      ...(request.baud !== undefined ? { baud: request.baud } : {}),
    });
    if (error.details) {
      if (retried) Object.assign(error.details, { romLoaderRetry: true });
      if (suspendedSessions.length > 0) Object.assign(error.details, { suspendedSessions });
      if (portAfter) Object.assign(error.details, { portAfter });
    }
    if (portAfter)
      error.remediation?.unshift(`The board is now on ${portAfter}; retry on that port.`);
    throw error;
  }
  return {
    result,
    output,
    suspendedSessions,
    argv: argvUsed,
    ...(portAfter ? { portAfter } : {}),
    ...(retried ? { romLoaderRetry: { reason: ROM_LOADER_REASON } } : {}),
  };
}

export function describeRomLoader(run: Pick<DeviceRun, 'romLoaderRetry'>): string[] {
  return run.romLoaderRetry ? [`The ROM loader was used: ${run.romLoaderRetry.reason}`] : [];
}

export function describePortMove(port: string, portAfter: string | undefined): string[] {
  if (!portAfter) return [];
  return [
    `The board left ${port} when it reset and came back on ${portAfter}; use ${portAfter} from now on.`,
  ];
}

export function describeSessions(
  port: string,
  sessions: SuspendedSession[],
  portAfter?: string,
): string[] {
  const lines: string[] = [];
  const resumed = sessions.filter((s) => s.stateAfter === 'open');
  const lost = sessions.filter((s) => s.stateAfter !== 'open');
  if (resumed.length > 0) {
    lines.push(
      `Paused serial session(s) ${resumed.map((s) => s.sessionId).join(', ')} on ${port} and resumed them; read one to see the board boot.`,
    );
  }
  for (const s of lost) {
    lines.push(
      portAfter
        ? `Serial session ${s.sessionId} on ${port} could not follow the board; call serial_open on ${portAfter}.`
        : `Serial session ${s.sessionId} on ${port} was paused but is now ${s.stateAfter}; native-USB boards re-enumerate on reset, so open the port again.`,
    );
  }
  return lines;
}
