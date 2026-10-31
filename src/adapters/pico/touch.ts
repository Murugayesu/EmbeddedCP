/**
 * The 1200-baud touch: entering the bootloader with nothing but a serial port.
 *
 * Opening a board's USB serial port at 1200 baud and letting go is a request, not a
 * reset line. The firmware itself has to be listening: the Pico SDK's USB stdio does
 * by default, and so do Arduino-Pico, MicroPython's rp2 port and the Adafruit
 * bootloaders. Firmware without USB stdio ignores it, and only the BOOTSEL button
 * helps then. The two common listeners trigger at different moments, so both are
 * served: the SDK resets on the line-coding change, while Arduino-Pico waits for
 * DTR to drop at 1200 baud. [R] Neither has been tried on a real board.
 *
 * The port is always named by the caller and never inferred, because this stops a
 * running program on whichever board answers.
 *
 * Three facts about the current serial layer decide how this has to work:
 *
 * 1. `SerialSessionManager.open` is the only way to reach a port, and it refuses a
 *    port that has a session in any state but closed, suspended included. So the
 *    usual "suspend the monitor and resume it" cannot be used here: the suspended
 *    session itself would block the open. It would not help anyway, because the
 *    port is about to disappear and `resume` gives up after five seconds. An open
 *    monitor is therefore closed, which keeps its buffer readable, and the caller
 *    is told.
 *
 * 2. The touch can succeed by making `open` throw. The SDK reboots the moment it
 *    sees the baud rate, and the native backend still has control lines to set and
 *    a receive buffer to flush on a device that has just left. A failure at that
 *    stage says nothing, so only the failures that prove the port was never
 *    reached are final, and the caller decides the rest from what happened next.
 *
 * 3. The `arduino-cli` fallback backend cannot drive DTR. The baud rate still
 *    reaches the board, and closing drops DTR anyway, so a refused `setSignals`
 *    costs nothing.
 */

import { EmbeddedError, isEmbeddedError } from '../../core/errors.js';
import { realHostFs } from '../../core/os/host-fs.js';
import { resolvedPortKey } from '../../core/os/port-identity.js';
import type { AdapterContext } from '../types.js';

const TOUCH_BAUD = 1200;
/** Time for the firmware to act on the signal before the port is closed. */
const SETTLE_MS = 100;
const LEASE_WAIT_MS = 30_000;

/** Errors that prove the board never saw the baud rate. */
const NEVER_REACHED = new Set<string>([
  'PORT_BUSY',
  'PORT_BUSY_EXTERNAL',
  'PORT_NOT_FOUND',
  'SESSION_LIMIT',
  'SERIAL_BACKEND_UNAVAILABLE',
  'INVALID_ARGUMENT',
]);

export interface TouchOutcome {
  /** A serial session that had to be closed to reach the port. */
  closedSession?: string;
  /** The open failed partway, which is expected when the board reboots at once. */
  openError?: string;
}

export async function touchBootloader(
  ctx: AdapterContext,
  port: string,
  sleep: (ms: number) => Promise<void>,
): Promise<TouchOutcome> {
  const outcome: TouchOutcome = {};
  // Not suspended: see the module comment. The lease still keeps every other tool
  // of this server, and any other MCP host, off the port for the duration.
  const lease = await ctx.ports.acquire(port, 'flash', {
    timeoutMs: LEASE_WAIT_MS,
    suspendSessions: false,
  });
  try {
    const existing = ctx.serial.findByPortKey(
      await resolvedPortKey(port, { os: ctx.os, fs: realHostFs }),
    );
    if (existing) {
      await ctx.serial.close(existing.sessionId);
      outcome.closedSession = existing.sessionId;
    }

    let sessionId: string;
    try {
      const session = await ctx.serial.open(port, {
        baud: TOUCH_BAUD,
        dtr: true,
        label: '1200-baud touch',
      });
      sessionId = session.sessionId;
    } catch (err) {
      if (isEmbeddedError(err) && !NEVER_REACHED.has(err.code)) {
        outcome.openError = err.message;
        return outcome;
      }
      if (isEmbeddedError(err)) throw annotated(err, outcome);
      outcome.openError = err instanceof Error ? err.message : String(err);
      return outcome;
    }

    await ctx.serial.setSignals(sessionId, { dtr: false }).catch((err: unknown) => {
      ctx.logger.debug('dropping DTR for the touch failed', {
        port,
        error: err instanceof Error ? err.message : String(err),
      });
    });
    await sleep(SETTLE_MS);
    await ctx.serial.close(sessionId).catch(() => undefined);
    return outcome;
  } finally {
    await lease.release();
  }
}

/** The caller has to learn its monitor is gone even when the touch failed. */
function annotated(err: EmbeddedError, outcome: TouchOutcome): EmbeddedError {
  if (!outcome.closedSession) return err;
  return new EmbeddedError(err.code, err.message, {
    ...(err.hint ? { hint: err.hint } : {}),
    remediation: [
      ...(err.remediation ?? []),
      `Serial session ${outcome.closedSession} was closed first; open the port again with serial_open.`,
    ],
    ...(err.details ? { details: err.details } : {}),
    retryable: err.retryable,
    cause: err,
  });
}
