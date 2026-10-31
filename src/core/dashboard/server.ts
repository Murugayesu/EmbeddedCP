/**
 * The loopback HTTP and Server-Sent Events server behind the live dashboard.
 *
 * A page that can read a serial session is a page any other site could try to
 * read too, so the server only listens on 127.0.0.1, puts an unguessable token
 * in every path, checks the Host header against DNS rebinding, and never sends
 * CORS headers. It binds nothing until a session is started and stops itself
 * when no page has been connected for a while.
 *
 * Samples reach a page through `TelemetrySource.read` with a cursor, never
 * straight from the subscribe callback, so a reconnect resumes exactly and a
 * slow page leaves the backlog in the source's buffer. Lines are different:
 * each started session holds one feed that subscribes for its whole life, keeps
 * the newest lines in a numbered ring, and wakes the pages. A boot message then
 * stays visible however many samples follow it, and because the feed outlives
 * any page, a late page or a reconnect still gets what arrived in between.
 */

import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { EmbeddedError } from '../errors.js';
import type { Logger } from '../logging.js';
import type { TelemetryReadResult, TelemetrySource, TelemetryUpdate } from '../telemetry/index.js';
import { MAX_ROWS, renderPage } from './page.js';
import type {
  DashboardControl,
  DashboardEvents,
  DashboardSessionLink,
  DashboardSnapshot,
  DashboardStatus,
} from './types.js';

export const DEFAULT_IDLE_STOP_MS = 600_000;
export const DEFAULT_HEARTBEAT_MS = 15_000;
export const DEFAULT_POLL_MS = 1000;
export const DEFAULT_LAUNCH_TTL_MS = 60_000;

const HOST = '127.0.0.1';
const SNAPSHOT_LINES = 2000;
// A board that never sends a newline must not turn the ring into a memory problem.
const MAX_LINE_CHARS = 4096;
const READ_BATCH = 1000;
const MIN_PUMP_GAP_MS = 33;
// Bounds one pump so a flooding board cannot starve the event loop.
const MAX_READS_PER_PUMP = 64;
const RETRY_MS = 2000;
const SESSION_ID = /^[A-Za-z0-9_-]{1,64}$/;
// Each openBrowser mints one, so only a loop could reach this; the map stays bounded.
const MAX_LAUNCHES = 16;
// Each stream costs a socket and timers, and a browser holds only six per host.
const MAX_STREAMS = 16;

export interface DashboardServerDeps {
  source: TelemetrySource;
  logger: Logger;
  idleStopMs?: number;
  heartbeatMs?: number;
  pollMs?: number;
  launchTtlMs?: number;
  snapshotMax?: number;
}

interface Launch {
  sessionId: string;
  expiresAt: number;
}

export class DashboardServer implements DashboardControl {
  private readonly source: TelemetrySource;
  private readonly logger: Logger;
  private readonly idleStopMs: number;
  private readonly heartbeatMs: number;
  private readonly pollMs: number;
  private readonly launchTtlMs: number;
  private readonly snapshotMax: number;

  private server: Server | undefined;
  private listening: Promise<void> | undefined;
  private token: string | undefined;
  private port: number | undefined;
  private generation = 0;
  private readonly feeds = new Map<string, Feed>();
  private readonly streams = new Set<ServerResponse>();
  private readonly launches = new Map<string, Launch>();
  private idleTimer: NodeJS.Timeout | undefined;

  constructor(deps: DashboardServerDeps) {
    this.source = deps.source;
    this.logger = deps.logger;
    this.idleStopMs = deps.idleStopMs ?? DEFAULT_IDLE_STOP_MS;
    this.heartbeatMs = deps.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
    this.pollMs = deps.pollMs ?? DEFAULT_POLL_MS;
    this.launchTtlMs = deps.launchTtlMs ?? DEFAULT_LAUNCH_TTL_MS;
    this.snapshotMax = deps.snapshotMax ?? MAX_ROWS;
  }

  async start(sessionId: string): Promise<DashboardSessionLink> {
    const source = this.source;
    if (!SESSION_ID.test(sessionId)) {
      throw new EmbeddedError('INVALID_ARGUMENT', 'That is not a serial session id.', {
        remediation: ['Pass the sessionId that serial_open returned, such as session-1.'],
      });
    }
    const generation = this.generation;
    source.read(sessionId, undefined, 1);

    this.listening ??= this.listen();
    await this.listening;
    this.assertNotStopped(generation);

    // Armed before the feed: the session can vanish during the listen above, and
    // a first start that fails here must not leave a listener nothing will stop.
    if (this.streams.size === 0) this.armIdle();
    if (!this.feeds.has(sessionId)) {
      // No await between the seed read and subscribe, or a line could land in
      // the gap and be missed or counted twice.
      const feed = new Feed();
      const seed = readNewest(source, sessionId, this.snapshotMax);
      feed.append(seed.lines ?? []);
      feed.unsubscribe = source.subscribe(sessionId, (update) => feed.onUpdate(update));
      this.feeds.set(sessionId, feed);
    }
    return this.link(sessionId);
  }

  launchUrl(sessionId: string): string {
    if (this.port === undefined || !this.feeds.has(sessionId)) {
      throw new EmbeddedError('INVALID_ARGUMENT', `Session ${sessionId} is not on the dashboard.`, {
        remediation: ['Start the dashboard for that session first.'],
      });
    }
    const now = Date.now();
    for (const [token, launch] of this.launches) {
      if (launch.expiresAt <= now) this.launches.delete(token);
    }
    const oldest = this.launches.keys().next().value;
    if (this.launches.size >= MAX_LAUNCHES && oldest !== undefined) this.launches.delete(oldest);
    const token = randomBytes(24).toString('hex');
    this.launches.set(token, { sessionId, expiresAt: now + this.launchTtlMs });
    return `http://${HOST}:${this.port}/${token}/go`;
  }

  async stop(): Promise<void> {
    this.generation++;
    const server = this.server;
    const pending = this.listening;
    this.server = undefined;
    this.listening = undefined;
    this.token = undefined;
    this.port = undefined;
    this.launches.clear();
    this.closeFeeds();
    this.disarmIdle();
    if (!server) return;

    // Closing a server whose listen has not completed would leak the socket.
    if (pending) await pending.catch(() => undefined);
    for (const res of [...this.streams]) res.end();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private closeFeeds(): void {
    for (const feed of this.feeds.values()) {
      try {
        feed.unsubscribe?.();
      } catch (err) {
        this.logger.debug('dashboard unsubscribe failed', { error: String(err) });
      }
    }
    this.feeds.clear();
  }

  status(): DashboardStatus {
    const running = this.server !== undefined && this.port !== undefined;
    const status: DashboardStatus = {
      running,
      sessions: running ? [...this.feeds.keys()].map((id) => this.link(id)) : [],
      clients: this.streams.size,
      idleStopMs: this.idleStopMs,
    };
    if (running) {
      status.host = HOST;
      if (this.port !== undefined) status.port = this.port;
    }
    return status;
  }

  private link(sessionId: string): DashboardSessionLink {
    return { sessionId, url: `http://${HOST}:${this.port}/${this.token}/s/${sessionId}/` };
  }

  private assertNotStopped(generation: number): void {
    if (generation === this.generation) return;
    throw new EmbeddedError('CANCELLED', 'The dashboard was stopped while it was starting.', {
      remediation: ['Call telemetry_dashboard with action start again if it is still wanted.'],
    });
  }

  private listen(): Promise<void> {
    const server = createHttpServer((req, res) => this.onRequest(req, res));
    server.unref();
    this.server = server;
    return new Promise<void>((resolve, reject) => {
      const fail = (err: Error) => {
        if (this.server === server) {
          this.server = undefined;
          this.listening = undefined;
        }
        reject(
          new EmbeddedError(
            'INTERNAL',
            `The dashboard could not listen on ${HOST}: ${err.message}`,
            {
              remediation: ['Check that this machine allows loopback connections, then try again.'],
              cause: err,
            },
          ),
        );
      };
      server.once('error', fail);
      server.listen({ host: HOST, port: 0 }, () => {
        server.off('error', fail);
        server.on('error', (err) =>
          this.logger.debug('dashboard server error', { error: err.message }),
        );
        const address = server.address();
        if (address === null || typeof address === 'string') {
          fail(new Error('no address'));
          return;
        }
        if (this.server === server) {
          this.port = address.port;
          this.token = randomBytes(24).toString('hex');
        }
        resolve();
      });
    });
  }

  private armIdle(): void {
    this.disarmIdle();
    const timer = setTimeout(() => {
      this.logger.debug('dashboard idle, stopping', { idleStopMs: this.idleStopMs });
      void this.stop();
    }, this.idleStopMs);
    timer.unref();
    this.idleTimer = timer;
  }

  private disarmIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
  }

  private onRequest(req: IncomingMessage, res: ServerResponse): void {
    this.handle(req, res).catch((err: unknown) => {
      this.logger.debug('dashboard request failed', { error: String(err) });
      if (!res.headersSent) respond(res, 500);
      else res.end();
    });
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      respond(res, 404);
      return;
    }
    const parts = url.pathname.split('/');
    if (parts.length === 3 && parts[2] === 'go') {
      this.launch(parts[1] ?? '', req, res);
      return;
    }
    // ['', token, 's', id, route]
    const token = this.token;
    const supplied = parts[1] ?? '';
    if (
      token === undefined ||
      parts.length !== 5 ||
      !safeEqual(supplied, token) ||
      parts[2] !== 's'
    ) {
      respond(res, 404);
      return;
    }
    if (!this.isOwnHost(req)) {
      respond(res, 403);
      return;
    }
    if (req.method !== 'GET') {
      respond(res, 405);
      return;
    }
    const sessionId = parts[3] ?? '';
    const route = parts[4] ?? '';
    const source = this.source;
    const feed = this.feeds.get(sessionId);
    if (!feed) {
      respond(res, 404);
      return;
    }

    if (route === '') {
      const nonce = randomBytes(16).toString('base64');
      respond(res, 200, {
        body: renderPage({ nonce, sessionId }),
        type: 'text/html; charset=utf-8',
        csp: nonce,
      });
    } else if (route === 'snapshot') {
      this.snapshot(source, sessionId, feed, res);
    } else if (route === 'events') {
      this.stream(source, sessionId, feed, req, res, url);
    } else {
      respond(res, 404);
    }
  }

  private isOwnHost(req: IncomingMessage): boolean {
    const host = req.headers.host;
    return host === `${HOST}:${this.port}` || host === `localhost:${this.port}`;
  }

  /**
   * Spends a launch token and sends the browser to the real page.
   *
   * The checks come before the token is consumed, so a stray request cannot burn
   * the link and leave the browser that was opened for it with a 404.
   */
  private launch(supplied: string, req: IncomingMessage, res: ServerResponse): void {
    const token = [...this.launches.keys()].find((known) => safeEqual(supplied, known));
    const launch = token === undefined ? undefined : this.launches.get(token);
    if (token === undefined || !launch || this.token === undefined) {
      respond(res, 404);
      return;
    }
    if (launch.expiresAt <= Date.now()) {
      this.launches.delete(token);
      respond(res, 404);
      return;
    }
    if (!this.isOwnHost(req)) {
      respond(res, 403);
      return;
    }
    if (req.method !== 'GET') {
      respond(res, 405);
      return;
    }
    this.launches.delete(token);
    respond(res, 302, { location: `/${this.token}/s/${launch.sessionId}/` });
  }

  private snapshot(
    source: TelemetrySource,
    sessionId: string,
    feed: Feed,
    res: ServerResponse,
  ): void {
    let snapshot: DashboardSnapshot;
    try {
      // One synchronous tick, so the samples and the lines describe the same moment.
      const { lines: _ignored, ...read } = readNewest(source, sessionId, this.snapshotMax);
      snapshot = { ...read, lines: [...feed.ring], lineCursor: feed.lineCursor };
    } catch (err) {
      this.logger.debug('dashboard snapshot failed', { error: String(err) });
      respond(res, 410, {
        body: JSON.stringify({ error: 'session unavailable' }),
        type: 'application/json',
      });
      return;
    }
    respond(res, 200, { body: JSON.stringify(snapshot), type: 'application/json' });
  }

  private stream(
    source: TelemetrySource,
    sessionId: string,
    feed: Feed,
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): void {
    // Before anything else: a refused stream must not disarm the idle stop.
    if (this.streams.size >= MAX_STREAMS) {
      respond(res, 503);
      return;
    }
    const header = req.headers['last-event-id'];
    const resume = parseEventId(typeof header === 'string' ? header : undefined);
    let cursor = resume?.cursor ?? parseCursor(url.searchParams.get('since') ?? undefined);
    let lineCursor =
      resume?.lineCursor ?? parseCursor(url.searchParams.get('lineSince') ?? undefined) ?? 0;
    let lastState = '';
    let known: Pick<TelemetryReadResult, 'channels' | 'parser' | 'units'> = {
      channels: [],
      parser: 'csv',
    };
    let closed = false;
    let running = false;
    let rerun = false;
    let lastPumpAt = 0;
    let pumpTimer: NodeJS.Timeout | undefined;

    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Type': 'text/event-stream',
      Connection: 'keep-alive',
    });
    res.flushHeaders();
    res.write(`retry: ${RETRY_MS}\n\n`);
    this.streams.add(res);
    this.disarmIdle();

    const send = <K extends keyof DashboardEvents>(
      event: K,
      data: DashboardEvents[K],
      id?: string,
    ) => {
      res.write(
        `${id === undefined ? '' : `id: ${id}\n`}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`,
      );
    };

    const emitState = (
      r: Pick<TelemetryReadResult, 'state' | 'channels' | 'parser' | 'sampleRateHz' | 'units'>,
    ) => {
      const signature = JSON.stringify([r.state, r.parser, r.sampleRateHz, r.channels, r.units]);
      if (signature === lastState) return;
      lastState = signature;
      const change: DashboardEvents['state'] = {
        state: r.state,
        channels: r.channels,
        parser: r.parser,
      };
      if (r.sampleRateHz !== undefined) change.sampleRateHz = r.sampleRateHz;
      if (r.units) change.units = r.units;
      send('state', change);
    };

    let unsubscribe: (() => void) | undefined;
    let pollTimer: NodeJS.Timeout | undefined;
    let heartbeat: NodeJS.Timeout | undefined;

    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (pumpTimer) clearTimeout(pumpTimer);
      if (pollTimer) clearInterval(pollTimer);
      if (heartbeat) clearInterval(heartbeat);
      try {
        unsubscribe?.();
      } catch (err) {
        this.logger.debug('dashboard unsubscribe failed', { error: String(err) });
      }
      this.streams.delete(res);
      if (!res.writableEnded) res.end();
      if (this.streams.size === 0 && this.server) this.armIdle();
    };

    // Resolves to the final state once a read stops advancing, or undefined if
    // the pump gave up early (backpressure or the per-pump read cap).
    const pump = async (): Promise<TelemetryReadResult['state'] | undefined> => {
      for (let i = 0; i < MAX_READS_PER_PUMP; i++) {
        if (res.writableNeedDrain) return undefined;
        const r = source.read(sessionId, cursor, READ_BATCH);
        known = { channels: r.channels, parser: r.parser, units: r.units };
        const terminal = r.state === 'closed' || r.state === 'error';
        if (!terminal) emitState(r);
        const advanced = r.cursor > (cursor ?? 0);
        const samples = advanced ? r.samples : [];
        const dropped = advanced ? r.dropped : 0;
        // The ring is the only source of lines: read()'s own would double them.
        const lines = feed.since(lineCursor);
        lineCursor = feed.lineCursor;
        const at = Math.max(r.cursor, cursor ?? 0);
        if (samples.length > 0 || lines.length > 0 || dropped > 0) {
          send('batch', { samples, lines, cursor: at, lineCursor, dropped }, `${at}.${lineCursor}`);
        }
        if (cursor === undefined || r.cursor > cursor) cursor = r.cursor;
        if (!advanced) {
          emitState(r);
          return r.state;
        }
      }
      return undefined;
    };

    const run = async () => {
      pumpTimer = undefined;
      if (closed || res.writableNeedDrain) return;
      running = true;
      lastPumpAt = Date.now();
      try {
        // A read has no side effects, so without this a watched session would
        // be idle-closed under the page.
        try {
          source.touch(sessionId);
        } catch (err) {
          this.logger.debug('dashboard touch failed', { error: String(err) });
        }
        const state = await pump();
        if (closed) return;
        if (state === 'closed' || state === 'error') cleanup();
        else if (state === undefined && !res.writableNeedDrain) rerun = true;
      } catch (err) {
        this.logger.debug('dashboard pump failed', { error: String(err) });
        if (!closed) {
          emitState({ ...known, state: 'closed' });
          cleanup();
        }
      } finally {
        running = false;
        if (rerun && !closed) {
          rerun = false;
          wake();
        }
      }
    };

    const wake = () => {
      if (closed) return;
      if (running) {
        rerun = true;
        return;
      }
      if (pumpTimer) return;
      const wait = Math.max(0, MIN_PUMP_GAP_MS - (Date.now() - lastPumpAt));
      pumpTimer = setTimeout(() => void run(), wait);
      pumpTimer.unref();
    };

    // Not the request's own close event: since Node 16 that means the request
    // was read, not that the page went away.
    res.on('close', cleanup);
    res.on('error', cleanup);
    res.on('drain', wake);

    feed.wakers.add(wake);
    unsubscribe = () => feed.wakers.delete(wake);
    pollTimer = setInterval(wake, this.pollMs);
    pollTimer.unref();
    heartbeat = setInterval(() => {
      if (!res.writableNeedDrain) res.write(': hb\n\n');
    }, this.heartbeatMs);
    heartbeat.unref();
    wake();
  }
}

const SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
} as const;

interface ResponseOptions {
  body?: string;
  type?: string;
  /** Present for HTML: the nonce the page's scripts and styles must carry. */
  csp?: string;
  location?: string;
}

function respond(res: ServerResponse, status: number, options: ResponseOptions = {}): void {
  const headers: Record<string, string> = { ...SECURITY_HEADERS };
  if (options.type) headers['Content-Type'] = options.type;
  if (options.location) headers.Location = options.location;
  if (options.csp) {
    const n = `'nonce-${options.csp}'`;
    headers['Content-Security-Policy'] =
      `default-src 'none'; script-src ${n}; style-src ${n}; img-src data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
  }
  res.writeHead(status, headers);
  res.end(options.body ?? '');
}

/**
 * The newest `max` records, as a page opening now wants them.
 *
 * An omitted cursor means the oldest record, so a capped read of a large buffer
 * would open the page on the start of the run. A cursor past the end reads
 * nothing and reports where the end is. `dropped` is zeroed because it counts
 * what lies before the requested cursor, and a window this reader chose to start
 * late has lost it nothing: left in, a page would announce records dropped.
 */
function readNewest(source: TelemetrySource, sessionId: string, max: number): TelemetryReadResult {
  const end = source.read(sessionId, Number.MAX_SAFE_INTEGER, 0).cursor;
  return { ...source.read(sessionId, Math.max(0, end - max), max), dropped: 0 };
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  // The token has a fixed length, so a length mismatch reveals nothing.
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function parseCursor(value: string | undefined): number | undefined {
  if (value === undefined || !/^\d{1,15}$/.test(value)) return undefined;
  return Number(value);
}

/** The lines of one session, numbered so a page can resume without repeats. */
class Feed {
  readonly ring: string[] = [];
  /** Lines ever appended, so the oldest retained one is `lineCursor - ring.length`. */
  lineCursor = 0;
  readonly wakers = new Set<() => void>();
  unsubscribe: (() => void) | undefined;

  append(lines: readonly string[]): void {
    // Trimmed first: a seed can hold more lines than a call can take as arguments.
    for (const line of lines.slice(-SNAPSHOT_LINES)) {
      this.ring.push(line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}...` : line);
    }
    this.lineCursor += lines.length;
    if (this.ring.length > SNAPSHOT_LINES) this.ring.splice(0, this.ring.length - SNAPSHOT_LINES);
  }

  /** A page behind the ring jumps to its oldest line rather than failing. */
  since(lineCursor: number): string[] {
    const oldest = this.lineCursor - this.ring.length;
    return this.ring.slice(Math.max(0, lineCursor - oldest));
  }

  onUpdate(update: TelemetryUpdate): void {
    this.append(update.lines);
    for (const wake of [...this.wakers]) wake();
  }
}

function parseEventId(
  value: string | undefined,
): { cursor: number; lineCursor: number } | undefined {
  const match = value === undefined ? null : /^(\d{1,15})\.(\d{1,15})$/.exec(value);
  if (!match) return undefined;
  return { cursor: Number(match[1]), lineCursor: Number(match[2]) };
}
