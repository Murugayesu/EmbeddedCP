/**
 * Running esptool against a board, under a port lease.
 *
 * Every call that opens the chip's serial port runs inside
 * `ctx.ports.withPort`, so a serial monitor this server has open on the port is
 * suspended for the operation and resumed afterwards. That matters twice over
 * on ESP32: esptool cannot open a port someone else holds, and its auto-reset
 * (DTR/RTS into EN and IO0) means a monitor resumed afterwards shows the fresh
 * boot log, which is usually the next thing the user wants to read.
 */

import { portKey } from '../../core/os/ports.js';
import type { PortPurpose } from '../../core/ports/types.js';
import type { RunResult } from '../../core/process/runner.js';
import type { ToolContext } from '../../mcp/registrar.js';
import type { AdapterContext } from '../types.js';
import { buildChildEnv } from './env.js';
import { stripAnsi } from './parse-build.js';
import type { FailureContext } from './parse-esptool.js';
import { classifyEsptoolFailure } from './parse-esptool.js';
import type { Esptool } from './runtime.js';

/**
 * How long to queue behind another flash or probe of ours on the same port. A
 * monitor never makes us wait (it is suspended), and a holder in another
 * process fails at once with PORT_BUSY_EXTERNAL. Shorter than the coordinator's
 * default so a busy port comes back before a client's request timeout does.
 */
export const DEVICE_PORT_WAIT_MS = 30_000;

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
}

export interface DeviceRunRequest {
  port: string;
  purpose: Extract<PortPurpose, 'flash' | 'probe'>;
  esptool: Esptool;
  argv: string[];
  timeoutMs: number;
  operation: FailureContext['operation'];
  baud?: number;
}

export async function runOnDevice(
  ctx: AdapterContext,
  tool: ToolContext,
  request: DeviceRunRequest,
): Promise<DeviceRun> {
  const key = portKey(request.port);
  const before = ctx.serial
    .list()
    .filter((s) => s.portKey === key && s.state === 'open')
    .map((s) => s.sessionId);

  // esptool needs none of ESP-IDF's environment, but a PYTHONHOME or MSYS
  // marker inherited by the host still breaks the venv console-script copy.
  const env = buildChildEnv(ctx.os, ctx.os.env, { vars: {}, pathEntries: [] });
  const result = await ctx.ports.withPort(
    request.port,
    request.purpose,
    () =>
      ctx.runner.run(request.esptool.tool.path, request.argv, {
        env,
        timeoutMs: request.timeoutMs,
        signal: tool.signal,
        maxOutputBytes: 1024 * 1024,
      }),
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

  if (result.code !== 0) {
    const error = classifyEsptoolFailure(output, {
      port: request.port,
      operation: request.operation,
      exitCode: result.code,
      display: result.display,
      ...(request.baud !== undefined ? { baud: request.baud } : {}),
    });
    if (suspendedSessions.length > 0 && error.details) {
      Object.assign(error.details, { suspendedSessions });
    }
    throw error;
  }
  return { result, output, suspendedSessions };
}

export function describeSessions(port: string, sessions: SuspendedSession[]): string[] {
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
      `Serial session ${s.sessionId} on ${port} was paused but is now ${s.stateAfter}; native-USB boards re-enumerate on reset, so open the port again.`,
    );
  }
  return lines;
}
