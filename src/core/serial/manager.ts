/**
 * The registry of open serial sessions.
 *
 * Sessions are capped, swept when idle, and keyed by the canonical port name so
 * two spellings of one device cannot both be opened. The cap and the sweeper are
 * not tidiness: every open session holds an OS handle on a port, and a handle
 * left behind by an abandoned conversation is exactly what makes the next upload
 * fail with a message that mentions neither the session nor the port.
 *
 * A closed session is kept, empty of any handle, until its idle window expires,
 * so the tail of a log that ended in a disconnect is still readable afterwards.
 */

import type { Config } from '../config/schema.js';
import { EmbeddedError } from '../errors.js';
import type { Logger } from '../logging.js';
import type { HostFs } from '../os/host-fs.js';
import { realHostFs } from '../os/host-fs.js';
import type { OsInfo } from '../os/platform.js';
import { resolvedPortKey } from '../os/port-identity.js';
import { isValidPortName, portKey, preferCallout } from '../os/ports.js';
import { SerialSession } from './session.js';
import type {
  NewlineStyle,
  SerialBackend,
  SerialOpenOptions,
  SerialReadOptions,
  SerialReadResult,
  SerialSessionManager as SerialSessionManagerApi,
  SessionInfo,
  SessionTap,
  SessionTapHandle,
} from './types.js';

const TERMINATORS: Record<NewlineStyle, string> = {
  lf: '\n',
  crlf: '\r\n',
  cr: '\r',
  none: '',
};

/** Upper bound on how often the sweeper runs, however long the idle window is. */
const MAX_SWEEP_INTERVAL_MS = 30_000;
const MIN_SWEEP_INTERVAL_MS = 1000;

export interface SerialManagerDeps {
  config: Config;
  logger: Logger;
  /** Tried in order when `serial.backend` is `auto`. */
  backends: SerialBackend[];
  /**
   * Needed to key a session the way the coordinator keys a lease. Without it a
   * monitor opened on a `/dev/serial/by-id` name is invisible to a flash taking
   * `/dev/ttyUSB0`, and is not suspended.
   */
  os?: OsInfo;
  fs?: Pick<HostFs, 'realpath'>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Off by default so tests drive `sweepIdle()` themselves. */
  autoSweep?: boolean;
}

export class SerialSessionManager implements SerialSessionManagerApi {
  private readonly sessions = new Map<string, SerialSession>();
  private readonly now: () => number;
  private backend?: SerialBackend;
  private sweeper?: NodeJS.Timeout;
  private counter = 0;

  constructor(private readonly deps: SerialManagerDeps) {
    this.now = deps.now ?? Date.now;
  }

  async open(port: string, options: SerialOpenOptions): Promise<SessionInfo> {
    if (!isValidPortName(port)) {
      throw new EmbeddedError('INVALID_ARGUMENT', `\`${port}\` is not a serial port name.`, {
        remediation: ['Run port_list and pass one of the paths it reports.'],
        details: { port },
      });
    }
    // The macOS dial-in node blocks until carrier detect, which for a board that
    // asserts nothing means the open never returns.
    const resolved = preferCallout(port.trim());
    const os = this.deps.os;
    const key = os
      ? await resolvedPortKey(resolved, { os, fs: this.deps.fs ?? realHostFs })
      : portKey(resolved);

    const existing = this.liveSessions().find((s) => s.portKey === key);
    if (existing) {
      throw new EmbeddedError('PORT_BUSY', `${resolved} is already open as ${existing.id}.`, {
        remediation: [
          `Read from session ${existing.id} instead of opening a second one.`,
          `Call serial_close with sessionId ${existing.id} first if you want new settings.`,
        ],
        details: { port: resolved, sessionId: existing.id },
      });
    }

    const max = this.deps.config.serial.maxSessions;
    if (this.liveSessions().length >= max) {
      throw new EmbeddedError('SESSION_LIMIT', `All ${max} serial sessions are in use.`, {
        hint: 'Each session holds a port open, so the limit is deliberate.',
        remediation: [
          'Call serial_list to see which sessions exist.',
          'Close one with serial_close, then open this port again.',
        ],
        details: { maxSessions: max, open: this.liveSessions().map((s) => s.id) },
      });
    }

    const backend = await this.resolveBackend();
    const session = new SerialSession({
      id: `session-${++this.counter}`,
      port: resolved,
      portKey: key,
      options: this.withDefaults(options),
      backend,
      logger: this.deps.logger,
      now: this.now,
      ...(this.deps.sleep ? { sleep: this.deps.sleep } : {}),
    });

    await session.start();
    this.sessions.set(session.id, session);
    this.startSweeper();
    this.deps.logger.info('serial session opened', {
      sessionId: session.id,
      port: resolved,
      baud: options.baud,
      backend: backend.id,
    });
    return session.info();
  }

  async read(sessionId: string, options: SerialReadOptions = {}): Promise<SerialReadResult> {
    return this.require(sessionId).read(options);
  }

  prepareWrite(
    sessionId: string,
    data: string,
    options: { newline?: NewlineStyle; hex?: boolean } = {},
  ): { payload: Buffer; newline: NewlineStyle } {
    const session = this.require(sessionId);
    session.assertWritable();
    const newline = options.newline ?? session.newline;
    const payload =
      options.hex === true ? decodeHex(data) : Buffer.from(data + TERMINATORS[newline], 'utf8');
    return { payload, newline };
  }

  async write(
    sessionId: string,
    data: string,
    options: { newline?: NewlineStyle; hex?: boolean } = {},
  ): Promise<{ bytes: number }> {
    const { payload } = this.prepareWrite(sessionId, data, options);
    const session = this.require(sessionId);
    const bytes = await session.write(payload);
    return { bytes };
  }

  async setSignals(
    sessionId: string,
    signals: { dtr?: boolean; rts?: boolean; brk?: boolean },
  ): Promise<void> {
    await this.require(sessionId).setSignals(signals);
  }

  async close(sessionId: string): Promise<void> {
    await this.require(sessionId).close();
  }

  list(): SessionInfo[] {
    return [...this.sessions.values()].map((s) => s.info());
  }

  tap(sessionId: string, tap: SessionTap): SessionTapHandle {
    return this.require(sessionId).tap(tap);
  }

  /** Cheap on purpose: a dashboard calls it on every stream tick. */
  touch(sessionId: string): void {
    this.require(sessionId).touch();
  }

  findByPortKey(key: string): SessionInfo | undefined {
    return this.liveSessions()
      .find((s) => s.portKey === key)
      ?.info();
  }

  async suspend(sessionId: string): Promise<void> {
    await this.require(sessionId).suspend();
  }

  async resume(sessionId: string): Promise<void> {
    await this.require(sessionId).resume();
  }

  async closeAll(): Promise<void> {
    this.stopSweeper();
    const sessions = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.all(sessions.map((s) => s.close('the server is shutting down')));
    for (const session of sessions) session.retire();
  }

  /**
   * Closes sessions nobody has touched.
   *
   * Idle means no read or write call, not no data: a board that prints once a
   * minute into a monitor nobody is reading is still holding a port hostage.
   */
  async sweepIdle(): Promise<void> {
    const now = this.now();
    const closures: Array<Promise<void>> = [];
    for (const [id, session] of [...this.sessions]) {
      const ttl = session.idleTtlMs ?? this.deps.config.serial.idleTtlMs;
      if (now - session.idleSince < ttl) continue;
      if (session.currentState === 'closed') {
        this.sessions.delete(id);
        session.retire();
        continue;
      }
      this.deps.logger.info('closing an idle serial session', { sessionId: id, idleTtlMs: ttl });
      closures.push(session.close(`closed after ${ttl} ms with no read or write`));
    }
    await Promise.all(closures);
    if (this.sessions.size === 0) this.stopSweeper();
  }

  private liveSessions(): SerialSession[] {
    return [...this.sessions.values()].filter((s) => s.currentState !== 'closed');
  }

  private require(sessionId: string): SerialSession {
    const session = this.sessions.get(sessionId);
    if (session) return session;
    throw new EmbeddedError('SESSION_NOT_FOUND', `There is no serial session ${sessionId}.`, {
      remediation: [
        'Call serial_list to see the sessions that exist.',
        'Open a new one with serial_open.',
      ],
      details: { sessionId, known: [...this.sessions.keys()] },
    });
  }

  private withDefaults(options: SerialOpenOptions): SerialOpenOptions {
    return {
      ...options,
      bufferBytes: options.bufferBytes ?? this.deps.config.serial.bufferBytes,
      idleTtlMs: options.idleTtlMs ?? this.deps.config.serial.idleTtlMs,
    };
  }

  private async resolveBackend(): Promise<SerialBackend> {
    if (this.backend) return this.backend;
    const wanted = this.deps.config.serial.backend;
    const candidates = this.deps.backends;

    const chosen =
      wanted === 'auto'
        ? await firstAvailable(candidates)
        : await firstAvailable(candidates.filter((b) => b.id === idFor(wanted)));

    if (!chosen) {
      throw new EmbeddedError(
        'SERIAL_BACKEND_UNAVAILABLE',
        `No serial backend is available for \`${wanted}\`.`,
        {
          remediation: [
            'Run embedded_doctor to see why the native serial binding did not load.',
            'Set EMBEDDED_MCP_SERIAL_BACKEND=arduino-cli to use the arduino-cli fallback.',
          ],
          details: { requested: wanted, tried: candidates.map((b) => b.id) },
        },
      );
    }
    this.backend = chosen;
    return chosen;
  }

  private startSweeper(): void {
    if (this.sweeper || this.deps.autoSweep !== true) return;
    const interval = Math.min(
      MAX_SWEEP_INTERVAL_MS,
      Math.max(MIN_SWEEP_INTERVAL_MS, Math.floor(this.deps.config.serial.idleTtlMs / 4)),
    );
    this.sweeper = setInterval(() => {
      void this.sweepIdle().catch((err: unknown) => {
        this.deps.logger.warn('the idle serial sweep failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }, interval);
    // The sweeper must never be the reason the process stays alive.
    this.sweeper.unref?.();
  }

  private stopSweeper(): void {
    if (!this.sweeper) return;
    clearInterval(this.sweeper);
    this.sweeper = undefined;
  }
}

function idFor(configured: 'native' | 'arduino-cli'): SerialBackend['id'] {
  return configured === 'native' ? 'native' : 'cli-monitor';
}

async function firstAvailable(candidates: SerialBackend[]): Promise<SerialBackend | undefined> {
  for (const candidate of candidates) {
    if (await candidate.isAvailable()) return candidate;
  }
  return undefined;
}

/** Accepts `48 65 6c` and `0x48656c` alike, because both get typed at a prompt. */
function decodeHex(data: string): Buffer {
  const cleaned = data.replace(/0x/gi, '').replace(/[\s_:,]/g, '');
  if (cleaned.length === 0 || cleaned.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(cleaned)) {
    throw new EmbeddedError('INVALID_ARGUMENT', 'The hex payload is not a whole number of bytes.', {
      remediation: ['Pass an even number of hex digits, for example "48 65 6c 6c 6f".'],
      details: { data },
    });
  }
  return Buffer.from(cleaned, 'hex');
}
