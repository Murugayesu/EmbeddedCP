/**
 * One buffered connection to a port.
 *
 * The session owns everything the backends deliberately do not: the retained
 * bytes, the cursor, the state machine and the event log. A backend only
 * produces and consumes bytes, so adding a third one cannot change what a
 * reader observes.
 *
 * Two behaviours here exist because of hardware rather than taste. `suspend()`
 * drops the OS handle but keeps the buffer, because a flash cannot proceed while
 * anything holds the port, and losing the monitor's history across every upload
 * would make the boot log unreadable. `resume()` then retries for several
 * seconds, because a board that was just reset disappears from the USB bus and
 * comes back as a new device node a second or two later.
 */

import { EmbeddedError } from '../errors.js';
import type { Logger } from '../logging.js';
import { portKey } from '../os/ports.js';
import type { LineRead } from './ring-buffer.js';
import { RingBuffer, readLines } from './ring-buffer.js';
import type {
  NewlineStyle,
  SerialBackend,
  SerialConnection,
  SerialOpenOptions,
  SerialReadOptions,
  SerialReadResult,
  SessionEvent,
  SessionInfo,
  SessionState,
  SessionTap,
  SessionTapHandle,
} from './types.js';

/** Ceiling on a long poll, kept well under every client's own tool timeout. */
export const MAX_WAIT_MS = 30_000;
/** How long `resume()` keeps retrying while a reset board re-enumerates. */
export const RESUME_WINDOW_MS = 5000;
const RESUME_RETRY_MS = 200;
const RESUME_MAX_ATTEMPTS = 64;
const DEFAULT_BUFFER_BYTES = 256 * 1024;
const DEFAULT_READ_MAX_BYTES = 64 * 1024;
const EVENT_LOG_LIMIT = 50;
/** A caller-supplied pattern is compiled, so its size is bounded on the way in. */
const MAX_UNTIL_LENGTH = 200;

export interface SerialSessionDeps {
  id: string;
  port: string;
  /** The identity of the device behind `port`, when a symlink makes it differ from the name. */
  portKey?: string;
  options: SerialOpenOptions;
  backend: SerialBackend;
  logger: Logger;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

interface Snapshot extends LineRead {
  matched?: { pattern: string; line: string };
}

export class SerialSession {
  readonly id: string;
  readonly port: string;
  readonly portKey: string;
  readonly idleTtlMs?: number;

  private readonly options: SerialOpenOptions;
  private readonly backend: SerialBackend;
  private readonly logger: Logger;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly ring: RingBuffer;
  private readonly events: SessionEvent[] = [];
  private readonly waiters = new Set<() => void>();
  private readonly taps = new Set<SessionTap>();

  private connection?: SerialConnection;
  /** Bumped on every reconnect so a late callback from an old handle is ignored. */
  private generation = 0;
  private state: SessionState = 'closed';
  private openedAt = 0;
  private lastDataAt?: number;
  private lastActivityAt = 0;
  private eventsReturned = 0;
  private detaching = false;

  constructor(deps: SerialSessionDeps) {
    this.id = deps.id;
    this.port = deps.port;
    this.portKey = deps.portKey ?? portKey(deps.port);
    this.options = deps.options;
    this.backend = deps.backend;
    this.logger = deps.logger;
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.ring = new RingBuffer(deps.options.bufferBytes ?? DEFAULT_BUFFER_BYTES);
    this.idleTtlMs = deps.options.idleTtlMs;
    this.lastActivityAt = this.now();
  }

  get currentState(): SessionState {
    return this.state;
  }

  get newline(): NewlineStyle {
    return this.options.newline ?? 'lf';
  }

  get idleSince(): number {
    return this.lastActivityAt;
  }

  /** Marks a caller-driven interaction. Incoming data deliberately does not. */
  touch(): void {
    this.lastActivityAt = this.now();
  }

  info(): SessionInfo {
    const info: SessionInfo = {
      sessionId: this.id,
      port: this.port,
      portKey: this.portKey,
      state: this.state,
      baud: this.options.baud,
      openedAt: this.openedAt,
      cursor: this.ring.cursor,
      bytesTotal: this.ring.cursor,
    };
    if (this.lastDataAt !== undefined) info.lastDataAt = this.lastDataAt;
    if (this.options.label !== undefined) info.label = this.options.label;
    return info;
  }

  tap(tap: SessionTap): SessionTapHandle {
    this.taps.add(tap);
    return {
      info: () => this.info(),
      touch: () => this.touch(),
      buffered: () => this.ring.read().bytes,
    };
  }

  /** Called when the session leaves its registry, so taps can free what they hold. */
  retire(): void {
    const taps = [...this.taps];
    this.taps.clear();
    for (const tap of taps) {
      this.guardTap('onRetired', () => tap.onRetired?.());
    }
  }

  async start(): Promise<void> {
    await this.connect();
    this.openedAt = this.now();
    this.state = 'open';
    this.record('opened', `${this.options.baud} baud on ${this.port}`);
    this.touch();
  }

  async read(options: SerialReadOptions = {}): Promise<SerialReadResult> {
    this.touch();
    const maxBytes = Math.max(1, options.maxBytes ?? DEFAULT_READ_MAX_BYTES);
    const until = compileUntil(options.until);
    const waitMs = Math.min(Math.max(options.waitMs ?? 0, 0), MAX_WAIT_MS);
    const deadline = this.now() + waitMs;

    let snapshot = this.collect(options.sinceCursor, maxBytes, until);
    while (!satisfied(snapshot, until) && this.state === 'open') {
      const remaining = deadline - this.now();
      if (remaining <= 0) break;
      const changed = await this.waitForChange(remaining);
      snapshot = this.collect(options.sinceCursor, maxBytes, until);
      if (!changed) break;
    }

    const result: SerialReadResult = {
      sessionId: this.id,
      cursor: snapshot.cursor,
      lines: snapshot.lines,
      partial: snapshot.partial,
      dropped: snapshot.dropped,
      state: this.state,
      events: this.takeNewEvents(),
    };
    if (snapshot.matched) result.matched = snapshot.matched;
    return result;
  }

  async write(payload: Buffer): Promise<number> {
    this.touch();
    const connection = this.requireLive();
    await connection.write(payload);
    return payload.length;
  }

  /** A dry run must fail for a session that could not accept the real write. */
  assertWritable(): void {
    this.requireLive();
  }

  async setSignals(signals: { dtr?: boolean; rts?: boolean; brk?: boolean }): Promise<void> {
    this.touch();
    await this.requireLive().setSignals(signals);
  }

  async suspend(): Promise<void> {
    this.touch();
    if (this.state === 'suspended') return;
    if (this.state !== 'open') throw this.wrongState('suspended');
    await this.detach();
    this.state = 'suspended';
    this.record('suspended', 'released the port so another tool can use it');
    this.wake();
  }

  async resume(): Promise<void> {
    this.touch();
    if (this.state === 'open') return;
    if (this.state !== 'suspended') throw this.wrongState('resumed');

    const deadline = this.now() + RESUME_WINDOW_MS;
    let lastError: unknown;
    for (let attempt = 1; attempt <= RESUME_MAX_ATTEMPTS; attempt++) {
      if (this.state !== 'suspended') return;
      try {
        await this.connect();
        if (this.state !== 'suspended') {
          await this.detach();
          return;
        }
        this.state = 'open';
        this.record('resumed', `reopened after ${attempt} attempt(s)`);
        this.wake();
        return;
      } catch (err) {
        lastError = err;
      }
      if (this.state !== 'suspended') return;
      if (this.now() >= deadline) break;
      await this.sleep(RESUME_RETRY_MS);
    }

    if (this.state !== 'suspended') return;
    this.state = 'error';
    const detail = lastError instanceof Error ? lastError.message : String(lastError);
    this.record('error', `could not reopen ${this.port}: ${detail}`);
    this.wake();
    throw new EmbeddedError(
      'PORT_OPEN_FAILED',
      `${this.port} did not come back within ${RESUME_WINDOW_MS} ms of being released.`,
      {
        hint: 'A board that was just reset re-enumerates on USB and may return under a new name.',
        remediation: [
          'Run port_list to see whether the board came back under a different path.',
          'Open a new session with serial_open once it reappears.',
        ],
        details: { port: this.port, sessionId: this.id },
        retryable: true,
        cause: lastError,
      },
    );
  }

  async close(detail = 'closed by request'): Promise<void> {
    if (this.state === 'closed') return;
    await this.detach();
    this.state = 'closed';
    this.record('closed', detail);
    this.wake();
  }

  private async connect(): Promise<void> {
    const connection = await this.backend.open(this.port, this.options);
    const generation = ++this.generation;
    this.detaching = false;

    connection.onData((chunk: Buffer) => {
      if (generation !== this.generation) return;
      this.ring.push(chunk);
      const at = this.now();
      this.lastDataAt = at;
      for (const tap of [...this.taps]) this.guardTap('onData', () => tap.onData(chunk, at));
      this.wake();
    });
    connection.onClose((reason?: Error) => {
      if (generation !== this.generation || this.detaching) return;
      this.state = 'error';
      this.record('disconnected', reason?.message ?? 'the port closed unexpectedly');
      this.wake();
    });

    this.connection = connection;
  }

  /** Drops the OS handle without touching the buffer, the cursor or the log. */
  private async detach(): Promise<void> {
    const connection = this.connection;
    this.connection = undefined;
    this.generation++;
    if (!connection) return;
    this.detaching = true;
    try {
      await connection.close();
    } catch (err) {
      // A board unplugged mid-session fails to close cleanly; the handle is gone
      // either way, and failing here would strand the session in 'open'.
      this.logger.debug('closing the serial handle failed', {
        sessionId: this.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private wrongState(action: string): EmbeddedError {
    return new EmbeddedError(
      'SESSION_CLOSED',
      `Session ${this.id} is ${this.state} and cannot be ${action}.`,
      {
        remediation: ['Open a new session with serial_open.'],
        details: { sessionId: this.id, state: this.state },
      },
    );
  }

  private requireLive(): SerialConnection {
    const connection = this.connection;
    if (this.state === 'open' && connection) return connection;
    if (this.state === 'error') {
      throw new EmbeddedError('SERIAL_DISCONNECTED', `Session ${this.id} lost its connection.`, {
        remediation: [
          'Run port_list to check the board is still enumerated.',
          'Open a new session with serial_open.',
        ],
        details: { sessionId: this.id, port: this.port },
      });
    }
    throw new EmbeddedError(
      'SESSION_CLOSED',
      `Session ${this.id} is ${this.state}, so it cannot carry traffic.`,
      {
        hint:
          this.state === 'suspended'
            ? 'It was suspended so another tool could use the port, and never resumed.'
            : undefined,
        remediation: ['Open a new session with serial_open.'],
        details: { sessionId: this.id, state: this.state },
      },
    );
  }

  private collect(since: number | undefined, maxBytes: number, until?: RegExp): Snapshot {
    const read = readLines(this.ring, {
      since,
      maxBytes,
      encoding: this.options.encoding ?? 'utf8',
    });
    const snapshot: Snapshot = { ...read };
    if (until) {
      const hit = read.lines.find((line) => until.test(line));
      if (hit !== undefined) snapshot.matched = { pattern: until.source, line: hit };
    }
    return snapshot;
  }

  private waitForChange(ms: number): Promise<boolean> {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (changed: boolean) => {
        if (settled) return;
        settled = true;
        this.waiters.delete(wake);
        clearTimeout(timer);
        resolve(changed);
      };
      const wake = () => finish(true);
      const timer = setTimeout(() => finish(false), ms);
      this.waiters.add(wake);
    });
  }

  private wake(): void {
    for (const waiter of [...this.waiters]) waiter();
  }

  private record(type: SessionEvent['type'], detail?: string): void {
    const event: SessionEvent = { at: this.now(), type };
    if (detail !== undefined) event.detail = detail;
    this.events.push(event);
    if (this.events.length > EVENT_LOG_LIMIT) {
      const trimmed = this.events.length - EVENT_LOG_LIMIT;
      this.events.splice(0, trimmed);
      this.eventsReturned = Math.max(0, this.eventsReturned - trimmed);
    }
    for (const tap of [...this.taps]) {
      this.guardTap('onEvent', () => tap.onEvent?.(event, this.state));
    }
  }

  /** A faulty observer must not be able to break the serial path it observes. */
  private guardTap(hook: string, call: () => void): void {
    try {
      call();
    } catch (err) {
      this.logger.debug('a session tap threw', {
        sessionId: this.id,
        hook,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Events recorded since the previous read.
   *
   * Repeating the whole log on every poll would make a single reset look like a
   * continuous stream of them, so each event is reported once.
   */
  private takeNewEvents(): SessionEvent[] {
    const fresh = this.events.slice(this.eventsReturned);
    this.eventsReturned = this.events.length;
    return fresh;
  }
}

function satisfied(snapshot: Snapshot, until?: RegExp): boolean {
  if (until) return snapshot.matched !== undefined;
  return snapshot.lines.length > 0 || snapshot.partial.length > 0 || snapshot.dropped > 0;
}

function compileUntil(source: string | undefined): RegExp | undefined {
  if (source === undefined) return undefined;
  if (source.length > MAX_UNTIL_LENGTH) {
    throw new EmbeddedError(
      'INVALID_ARGUMENT',
      `\`until\` is ${source.length} characters; the limit is ${MAX_UNTIL_LENGTH}.`,
      { remediation: ['Match on a short, distinctive fragment of the line instead.'] },
    );
  }
  try {
    // Compiled without flags: a global regular expression carries lastIndex
    // between calls, which would make the same line match only every other poll.
    return new RegExp(source);
  } catch (err) {
    throw new EmbeddedError('INVALID_ARGUMENT', `\`until\` is not a valid regular expression.`, {
      remediation: ['Pass a plain substring, or escape the regular-expression characters in it.'],
      details: { until: source },
      cause: err,
    });
  }
}
