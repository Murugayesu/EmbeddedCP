/**
 * What the mpy_* tools share: choosing a target and holding it.
 *
 * A serial port is never inferred, not even when only one board is attached.
 * Reaching the REPL interrupts whatever the board is running, and "the only board
 * on this desk" may be one the user did not mean. That is a real failure, not a
 * theoretical one: an upload that auto-detected its port has overwritten a board's
 * firmware on the machine this was written on. mpremote's own `connect auto` is
 * never used either, for the same reason, and neither is bare `mpremote`, which
 * auto-connects. An omitted port gets a list of candidates back and touches
 * nothing. A write to a CircuitPython drive follows the same rule.
 *
 * Every tool here takes a lease with session suspension, reads included. mpremote
 * needs the port exclusively, so with a monitor open a read would otherwise fail.
 */

import { z } from 'zod';
import { EmbeddedError } from '../../../core/errors.js';
import type { Lease } from '../../../core/ports/types.js';
import type { AdapterContext } from '../../types.js';
import { assertPort, devsArgv } from '../argv.js';
import type { CircuitPyVolume, DriveOptions } from '../drive.js';
import { detectVolumes } from '../drive.js';
import { parseDevs } from '../parse.js';
import type { MpremoteCli, MpremoteRuntime } from '../runtime.js';

export interface MpyToolDeps {
  ctx: AdapterContext;
  runtime: MpremoteRuntime;
  drive: DriveOptions;
}

/** Stands in for the port in a dry run's displayed command when none was named. */
export const UNRESOLVED_PORT = '<port>';

/** Short of most clients' request timeouts, so a busy port returns as PORT_BUSY. */
const BOARD_WAIT_MS = 30_000;
const DEVS_TIMEOUT_MS = 10_000;

export const portField = z
  .string()
  .optional()
  .describe('Serial port from port_list. Required to reach a board: one is never guessed.');

export const driveField = z
  .string()
  .optional()
  .describe('CircuitPython drive reported by mpy_info, such as E:\\ or /Volumes/CIRCUITPY.');

export interface ResolvedPort {
  /** Absent only in a dry run that named no port. */
  port?: string;
  source: 'argument' | 'unresolved';
  notes: string[];
}

export async function resolvePort(
  deps: MpyToolDeps,
  cli: MpremoteCli,
  wanted: string | undefined,
  options: { dryRun: boolean; signal?: AbortSignal },
): Promise<ResolvedPort> {
  if (wanted !== undefined) return { port: assertPort(wanted), source: 'argument', notes: [] };

  const ports = await candidatePorts(deps, cli, options.signal);
  const drives = (await detectVolumes(deps.ctx.os, deps.drive)).map((v) => v.path);
  const choices = [
    ...(ports.length > 0 ? [`ports ${ports.join(', ')}`] : []),
    ...(drives.length > 0 ? [`CircuitPython drives ${drives.join(', ')}`] : []),
  ].join(' and ');

  if (options.dryRun) {
    return {
      source: 'unresolved',
      notes: [
        choices.length > 0
          ? `No port was named, and the real run needs one. Connected: ${choices}.`
          : 'No port was named and no board is connected, so the real run will fail until one is.',
      ],
    };
  }
  if (choices.length === 0) {
    throw new EmbeddedError('PORT_NOT_FOUND', 'No board is connected to this computer.', {
      remediation: [
        'Connect the board with a data-capable USB cable, then run port_list.',
        'A CircuitPython board should show a CIRCUITPY drive instead.',
      ],
      retryable: true,
    });
  }
  throw new EmbeddedError('INVALID_ARGUMENT', 'A target is required; a board is never guessed.', {
    hint: 'Reaching a board stops what it is running, so the user has to say which board.',
    remediation: [
      `Ask which one is meant, then pass \`port\` or \`drive\`. Connected: ${choices}.`,
    ],
    details: { ports, drives },
  });
}

/**
 * Ports that could be a board, for telling the user what to choose from. Neither
 * source opens a port: this server's enumeration and `connect list` both read the
 * OS port table. `connect list` is the fallback for when the optional native
 * serial module could not load.
 */
export async function candidatePorts(
  deps: MpyToolDeps,
  cli: MpremoteCli | undefined,
  signal?: AbortSignal,
): Promise<string[]> {
  try {
    const listed = (await deps.ctx.enumerator.list()).filter((p) => p.likelyBoard);
    if (listed.length > 0) return listed.map((p) => p.path);
  } catch (err) {
    deps.ctx.logger.debug('serial enumeration failed; asking mpremote', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  if (!cli) return [];
  const result = await deps.runtime.run(cli, devsArgv(), {
    timeoutMs: DEVS_TIMEOUT_MS,
    operation: 'port listing',
    ...(signal ? { signal } : {}),
  });
  return parseDevs(result.stdout).map((p) => p.device);
}

/** Purpose `probe` for reads, so nothing reports the board as being flashed. */
export function holdPort(
  deps: MpyToolDeps,
  port: string,
  purpose: 'flash' | 'probe',
): Promise<Lease> {
  return deps.ctx.ports.acquire(port, purpose, {
    timeoutMs: BOARD_WAIT_MS,
    suspendSessions: true,
  });
}

/** Held so two copies cannot interleave. A monitor is left alone: USB storage does not use it. */
export function holdDrive(deps: MpyToolDeps, volume: string): Promise<Lease> {
  return deps.ctx.ports.acquire(`circuitpy:${volume}`, 'flash', {
    timeoutMs: BOARD_WAIT_MS,
    suspendSessions: false,
  });
}

function assertOneTarget(args: { port?: string | undefined; drive?: string | undefined }): void {
  if (args.port === undefined || args.drive === undefined) return;
  throw new EmbeddedError('INVALID_ARGUMENT', 'Pass either `port` or `drive`, not both.', {
    remediation: ['`port` is for MicroPython over serial, `drive` for a CIRCUITPY drive.'],
  });
}

/** Kept apart from the paths so a caller copies a bare path into `drive`. */
function describeBoards(volumes: CircuitPyVolume[]): string {
  return volumes
    .map((v) => `${v.path} is ${v.boardId ?? 'a board whose type is unknown'}`)
    .join('; ');
}

function namedVolume(volumes: CircuitPyVolume[], wanted: string): CircuitPyVolume {
  const match = volumes.find((v) => v.path.toLowerCase() === wanted.toLowerCase());
  if (match) return match;
  throw new EmbeddedError('PORT_NOT_FOUND', `No CircuitPython drive at \`${wanted}\`.`, {
    remediation: [
      volumes.length > 0
        ? `Found: ${volumes.map((v) => v.path).join(', ')}`
        : 'No CIRCUITPY drive is mounted. Check the board is connected with a data cable.',
    ],
    details: { drive: wanted },
    retryable: true,
  });
}

/** For a write: only a drive the caller named, so a copy can never land on a guess. */
export async function writeVolume(
  deps: MpyToolDeps,
  args: { port?: string | undefined; drive?: string | undefined },
): Promise<CircuitPyVolume | undefined> {
  assertOneTarget(args);
  if (args.drive === undefined) return undefined;
  return namedVolume(await detectVolumes(deps.ctx.os, deps.drive), args.drive);
}

/**
 * For a listing. A single mounted drive may be assumed here, because reading a
 * drive disturbs nothing, unlike opening a serial port.
 */
export async function readVolume(
  deps: MpyToolDeps,
  args: { port?: string | undefined; drive?: string | undefined },
): Promise<CircuitPyVolume | undefined> {
  assertOneTarget(args);
  if (args.port !== undefined) return undefined;
  const volumes = await detectVolumes(deps.ctx.os, deps.drive);
  if (args.drive !== undefined) return namedVolume(volumes, args.drive);
  if (volumes.length > 1) {
    throw new EmbeddedError(
      'PORT_AMBIGUOUS',
      `${volumes.length} CircuitPython drives are mounted.`,
      {
        remediation: [
          `Pass one of these as \`drive\`: ${volumes.map((v) => v.path).join(', ')}`,
          `${describeBoards(volumes)}.`,
          'Ask which board is meant: two boards mount under different names, and neither is preferred.',
        ],
        details: { volumes: volumes.map((v) => v.path) },
      },
    );
  }
  return volumes[0];
}

export interface SuspendedSession {
  sessionId: string;
  stateAfter: string;
}

/** The coordinator logs a failed resume rather than throwing, so state is the only record. */
export function stateAfterRelease(deps: MpyToolDeps, ids: string[]): SuspendedSession[] {
  const sessions = deps.ctx.serial.list();
  return ids.map((sessionId) => ({
    sessionId,
    stateAfter: sessions.find((s) => s.sessionId === sessionId)?.state ?? 'closed',
  }));
}

export function summarizeSessions(suspended: SuspendedSession[] | undefined): string[] {
  return (suspended ?? []).map((s) =>
    s.stateAfter === 'open'
      ? `Paused serial session ${s.sessionId} for this and resumed it afterwards.`
      : `Serial session ${s.sessionId} was paused but is now ${s.stateAfter}; open the port again.`,
  );
}

export function isDryRun(args: object): boolean {
  return (args as { dryRun?: boolean }).dryRun === true;
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}
