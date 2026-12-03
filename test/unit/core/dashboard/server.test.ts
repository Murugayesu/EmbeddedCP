/**
 * The dashboard server over real HTTP on a real loopback socket.
 *
 * The properties worth proving are the ones a page cannot see from inside:
 * that nothing outside this machine or without the token reaches a session, that
 * samples and lines each arrive exactly once across a snapshot, a stream and a
 * reconnect, and that a forgotten tab neither keeps the server alive nor lets a
 * serial session be idle-closed.
 */

import * as http from 'node:http';
import * as net from 'node:net';
import { networkInterfaces } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { MAX_ROWS } from '../../../../src/core/dashboard/page.js';
import {
  DashboardServer,
  type DashboardServerDeps,
  DEFAULT_HEARTBEAT_MS,
  DEFAULT_IDLE_STOP_MS,
  DEFAULT_LAUNCH_TTL_MS,
  DEFAULT_POLL_MS,
} from '../../../../src/core/dashboard/server.js';
import type { DashboardBatch, DashboardSnapshot } from '../../../../src/core/dashboard/types.js';
import { EmbeddedError } from '../../../../src/core/errors.js';
import { silentLogger } from '../../../../src/core/logging.js';
import type { SessionState } from '../../../../src/core/serial/types.js';
import type {
  TelemetryReadResult,
  TelemetrySample,
  TelemetrySource,
  TelemetryUpdate,
} from '../../../../src/core/telemetry/index.js';

type FakeRecord = { sample: TelemetrySample } | { line: string };

interface FakeSession {
  records: FakeRecord[];
  state: SessionState;
  subscribers: Set<(update: TelemetryUpdate) => void>;
}

/** In-memory source: the cursor is an index into the records, samples and lines alike. */
class FakeSource implements TelemetrySource {
  readonly sessions = new Map<string, FakeSession>();
  reads = 0;
  touches = 0;

  add(id: string): void {
    this.sessions.set(id, { records: [], state: 'open', subscribers: new Set() });
  }

  sample(id: string, value: number): void {
    const s = this.need(id);
    const sample = { t: s.records.length, values: { a: value } };
    s.records.push({ sample });
    this.notify(id, [sample], []);
  }

  line(id: string, text: string): void {
    this.need(id).records.push({ line: text });
    this.notify(id, [], [text]);
  }

  setState(id: string, state: SessionState): void {
    this.need(id).state = state;
    this.notify(id, [], []);
  }

  subscriberCount(id: string): number {
    return this.need(id).subscribers.size;
  }

  read(sessionId: string, sinceCursor = 0, max = 1000): TelemetryReadResult {
    this.reads++;
    const s = this.need(sessionId);
    // A cursor past the end clamps to the end, as the real record buffer does.
    const from = Math.min(sinceCursor, s.records.length);
    const range = s.records.slice(from, from + max);
    const samples = range.flatMap((r) => ('sample' in r ? [r.sample] : []));
    const lines = range.flatMap((r) => ('line' in r ? [r.line] : []));
    return {
      sessionId,
      cursor: from + range.length,
      channels: ['a'],
      samples,
      dropped: 0,
      parser: 'csv',
      state: s.state,
      // Deliberately populated: the server must not forward these a second time.
      lines,
    };
  }

  subscribe(sessionId: string, cb: (update: TelemetryUpdate) => void): () => void {
    const s = this.need(sessionId);
    s.subscribers.add(cb);
    return () => s.subscribers.delete(cb);
  }

  touch(): void {
    this.touches++;
  }

  private notify(id: string, samples: TelemetrySample[], lines: string[]): void {
    const s = this.need(id);
    for (const cb of [...s.subscribers]) {
      cb({
        sessionId: id,
        cursor: s.records.length,
        channels: ['a'],
        samples,
        lines,
        parser: 'csv',
        state: s.state,
      });
    }
  }

  private need(id: string): FakeSession {
    const s = this.sessions.get(id);
    if (!s) {
      throw new EmbeddedError('SESSION_NOT_FOUND', `There is no serial session ${id}.`, {
        remediation: ['Run serial_list to see the open sessions.'],
      });
    }
    return s;
  }
}

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function request(url: string, options: { method?: string; host?: string } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      url,
      {
        method: options.method ?? 'GET',
        agent: false,
        headers: options.host ? { host: options.host } : {},
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c: string) => {
          body += c;
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

interface SseEvent {
  event: string;
  id?: string;
  data: unknown;
}

function openStream(url: string, headers: Record<string, string> = {}) {
  const events: SseEvent[] = [];
  let raw = '';
  let ended = false;
  let ownReq: http.ClientRequest | undefined;
  const req = http.get(url, { headers, agent: false }, (res) => {
    res.setEncoding('utf8');
    res.on('data', (chunk: string) => {
      raw += chunk;
      let at = raw.indexOf('\n\n');
      while (at >= 0) {
        const block = raw.slice(0, at);
        raw = raw.slice(at + 2);
        const event = /^event: (.*)$/m.exec(block)?.[1];
        const data = /^data: (.*)$/m.exec(block)?.[1];
        if (event && data) {
          const id = /^id: (.*)$/m.exec(block)?.[1];
          events.push({ event, ...(id ? { id } : {}), data: JSON.parse(data) });
        }
        at = raw.indexOf('\n\n');
      }
    });
    res.on('end', () => {
      ended = true;
    });
  });
  ownReq = req;
  req.on('error', () => {});
  return {
    events,
    get ended() {
      return ended;
    },
    batches: () => events.filter((e) => e.event === 'batch').map((e) => e.data as DashboardBatch),
    close: () => ownReq?.destroy(),
  };
}

async function until(check: () => boolean, ms = 3000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await sleep(10);
  }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function connectFails(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    socket.once('connect', () => {
      socket.destroy();
      resolve(false);
    });
    socket.once('error', () => resolve(true));
  });
}

const servers: DashboardServer[] = [];
const streams: Array<{ close: () => void }> = [];

afterEach(async () => {
  for (const s of streams.splice(0)) s.close();
  for (const s of servers.splice(0)) await s.stop();
});

function setup(overrides: Partial<DashboardServerDeps> = {}) {
  const source = new FakeSource();
  source.add('session-1');
  const server = new DashboardServer({
    source,
    logger: silentLogger(),
    pollMs: 30,
    heartbeatMs: 60_000,
    ...overrides,
  });
  servers.push(server);
  return { source, server };
}

function stream(url: string, headers: Record<string, string> = {}) {
  const s = openStream(url, headers);
  streams.push(s);
  return s;
}

async function started(overrides: Partial<DashboardServerDeps> = {}) {
  const ctx = setup(overrides);
  const link = await ctx.server.start('session-1');
  return { ...ctx, link, base: link.url };
}

describe('lifecycle', () => {
  it('exports the documented defaults', () => {
    expect([
      DEFAULT_IDLE_STOP_MS,
      DEFAULT_HEARTBEAT_MS,
      DEFAULT_POLL_MS,
      DEFAULT_LAUNCH_TTL_MS,
    ]).toEqual([600_000, 15_000, 1000, 60_000]);
  });

  it('binds nothing when constructed', () => {
    const { server } = setup();
    expect(server.status()).toMatchObject({ running: false, sessions: [], clients: 0 });
  });

  it('rejects session ids that would need percent-encoding', async () => {
    const { server } = setup();
    for (const id of ['a/b', '%41', 'a b', '', '..']) {
      const err = await server.start(id).catch((e: unknown) => e);
      expect((err as EmbeddedError).code).toBe('INVALID_ARGUMENT');
    }
  });

  it('propagates SESSION_NOT_FOUND and leaves no listener behind', async () => {
    const { server } = setup();
    const err = await server.start('session-9').catch((e: unknown) => e);
    expect((err as EmbeddedError).code).toBe('SESSION_NOT_FOUND');
    expect(server.status().running).toBe(false);
    expect(server.status().port).toBeUndefined();
  });

  it('returns the same url when a known session is started again', async () => {
    const { server, link } = await started();
    expect((await server.start('session-1')).url).toBe(link.url);
  });

  it('shares one listener between concurrent starts', async () => {
    const { server, source } = setup();
    source.add('session-2');
    const [a, b] = await Promise.all([server.start('session-1'), server.start('session-2')]);
    expect(new URL(a.url).port).toBe(new URL(b.url).port);
    expect(new URL(a.url).pathname.split('/')[1]).toBe(new URL(b.url).pathname.split('/')[1]);
  });

  it('does not leak a listener when stopped during a start', async () => {
    const { server } = setup();
    const pending = server.start('session-1').catch((e: unknown) => e);
    await server.stop();
    expect(((await pending) as EmbeddedError).code).toBe('CANCELLED');
    expect(server.status().running).toBe(false);
  });

  it('builds a percent-encoding-free url with a trailing slash', async () => {
    const { link } = await started();
    expect(link.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{48}\/s\/session-1\/$/);
  });

  it('gives a new port-and-token pair per start and kills the old url on stop', async () => {
    const { server, link } = await started();
    await server.stop();
    await server.stop();
    expect(server.status().running).toBe(false);
    await expect(request(link.url)).rejects.toThrow();
    const again = await server.start('session-1');
    expect(again.url).not.toBe(link.url);
    expect(again.url.split('/')[3]).not.toBe(link.url.split('/')[3]);
  });

  it('reports the running server in status', async () => {
    const { server, link } = await started({ idleStopMs: 12_345 });
    const status = server.status();
    expect(status).toMatchObject({
      running: true,
      host: '127.0.0.1',
      clients: 0,
      idleStopMs: 12_345,
      sessions: [link],
    });
    expect(status.port).toBe(Number(new URL(link.url).port));
  });
});

describe('access control', () => {
  it('serves only on loopback', async () => {
    const { server } = await started();
    const port = server.status().port ?? 0;
    expect(await connectFails('::1', port)).toBe(true);
    const external = Object.values(networkInterfaces())
      .flatMap((list) => list ?? [])
      .find((i) => i.family === 'IPv4' && !i.internal);
    if (external) expect(await connectFails(external.address, port)).toBe(true);
  });

  it('answers a wrong token, or one wrong in the last character, with an empty 404', async () => {
    const { base } = await started();
    const url = new URL(base);
    const token = url.pathname.split('/')[1] ?? '';
    const flipped = token.slice(0, -1) + (token.endsWith('0') ? '1' : '0');
    for (const bad of ['nope', flipped, token.slice(0, -1), `${token}0`]) {
      const reply = await request(`${url.origin}/${bad}/s/session-1/`);
      expect(reply.status).toBe(404);
      expect(reply.body).toBe('');
    }
    expect((await request(`${url.origin}/`)).status).toBe(404);
  });

  it('answers a session that was never started with 404', async () => {
    const { base, source } = await started();
    source.add('session-2');
    expect((await request(base.replace('session-1', 'session-2'))).status).toBe(404);
  });

  it('refuses a foreign Host header with 403, and accepts localhost', async () => {
    const { base, server } = await started();
    expect((await request(base, { host: 'evil.example' })).status).toBe(403);
    expect((await request(base, { host: '127.0.0.1' })).status).toBe(403);
    expect((await request(base, { host: `localhost:${server.status().port}` })).status).toBe(200);
  });

  it('refuses anything but GET with 405', async () => {
    const { base } = await started();
    expect((await request(base, { method: 'POST' })).status).toBe(405);
  });

  it('sends hardening headers and no CORS headers on every kind of response', async () => {
    const { base } = await started();
    const replies = [
      await request(base),
      await request(`${base}snapshot`),
      await request(`${base}x`),
    ];
    for (const r of replies) {
      expect(r.headers['cache-control']).toBe('no-store');
      expect(r.headers['x-content-type-options']).toBe('nosniff');
      expect(r.headers['referrer-policy']).toBe('no-referrer');
      expect(r.headers['access-control-allow-origin']).toBeUndefined();
    }
  });
});

describe('page and snapshot', () => {
  it('serves a page whose CSP nonce matches the HTML', async () => {
    const { base } = await started();
    const page = await request(base);
    expect(page.status).toBe(200);
    const csp = String(page.headers['content-security-policy']);
    const nonce = /script-src 'nonce-([^']+)'/.exec(csp)?.[1] ?? '';
    expect(nonce.length).toBeGreaterThan(10);
    expect(csp).toContain(`style-src 'nonce-${nonce}'`);
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(page.body).toContain(nonce);
    const other = await request(base);
    expect(String(other.headers['content-security-policy'])).not.toContain(nonce);
  });

  it('serves the snapshot as JSON', async () => {
    const { base, source } = await started();
    source.sample('session-1', 7);
    const reply = await request(`${base}snapshot`);
    const snap = JSON.parse(reply.body) as DashboardSnapshot;
    expect(snap.cursor).toBe(1);
    expect(snap.samples[0]?.values).toEqual({ a: 7 });
  });

  it('answers 410 with a fixed message that says nothing about the failure', async () => {
    const { base, source } = await started();
    source.sessions.delete('session-1');
    const reply = await request(`${base}snapshot`);
    expect(reply.status).toBe(410);
    expect(JSON.parse(reply.body)).toEqual({ error: 'session unavailable' });
  });

  it('includes lines that arrived before the server started and while no page was connected', async () => {
    const ctx = setup();
    ctx.source.line('session-1', 'x');
    const link = await ctx.server.start('session-1');
    ctx.source.line('session-1', 'y');
    const snap = JSON.parse((await request(`${link.url}snapshot`)).body) as DashboardSnapshot;
    expect(snap.lines).toEqual(['x', 'y']);
    expect(snap.lineCursor).toBe(2);
  });

  it('keeps only the newest 2000 lines', async () => {
    const { base, source } = await started();
    for (let i = 0; i < 2100; i++) source.line('session-1', `l${i}`);
    const snap = JSON.parse((await request(`${base}snapshot`)).body) as DashboardSnapshot;
    expect(snap.lines).toHaveLength(2000);
    expect(snap.lines[0]).toBe('l100');
    expect(snap.lineCursor).toBe(2100);
  });
});

describe('event stream', () => {
  it('announces the state and delivers two batches in order', async () => {
    const { base, source } = await started();
    source.sample('session-1', 1);
    const s = stream(`${base}events?since=0`);
    await until(() => s.batches().length >= 1);
    source.sample('session-1', 2);
    await until(() => s.batches().length >= 2);
    expect(s.events[0]?.event).toBe('state');
    expect(s.batches().map((b) => b.samples[0]?.values.a)).toEqual([1, 2]);
  });

  it('loses and repeats no sample across snapshot and stream', async () => {
    const { base, source } = await started();
    for (const v of [1, 2, 3]) source.sample('session-1', v);
    const snap = JSON.parse((await request(`${base}snapshot`)).body) as DashboardSnapshot;
    for (const v of [4, 5]) source.sample('session-1', v);
    const s = stream(`${base}events?since=${snap.cursor}&lineSince=${snap.lineCursor}`);
    await until(() => s.batches().flatMap((b) => b.samples).length >= 2);
    source.sample('session-1', 6);
    await until(() => s.batches().flatMap((b) => b.samples).length >= 3);
    await sleep(100);
    const seen = s.batches().flatMap((b) => b.samples.map((x) => x.values.a));
    expect([...snap.samples.map((x) => x.values.a), ...seen]).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('resumes from Last-Event-ID without repeats', async () => {
    const { base, source } = await started();
    for (const v of [1, 2, 3]) source.sample('session-1', v);
    const first = stream(`${base}events`);
    await until(() => first.batches().flatMap((b) => b.samples).length >= 3);
    const id = [...first.events].reverse().find((e) => e.event === 'batch')?.id ?? '';
    expect(id).toBe('3.0');
    first.close();
    for (const v of [4, 5]) source.sample('session-1', v);
    const second = stream(`${base}events?since=0`, { 'Last-Event-ID': id });
    await until(() => second.batches().flatMap((b) => b.samples).length >= 2);
    await sleep(100);
    expect(second.batches().flatMap((b) => b.samples.map((x) => x.values.a))).toEqual([4, 5]);
  });

  it('ignores a garbage Last-Event-ID and falls back to the query', async () => {
    const { base, source } = await started();
    for (const v of [1, 2, 3]) source.sample('session-1', v);
    const s = stream(`${base}events?since=2`, { 'Last-Event-ID': 'garbage.1.x' });
    await until(() => s.batches().length >= 1);
    expect(s.batches().flatMap((b) => b.samples.map((x) => x.values.a))).toEqual([3]);
  });

  it('answers a burst of wakes with far fewer reads', async () => {
    const { base, source } = await started({ pollMs: 60_000 });
    const s = stream(`${base}events?since=0`);
    await until(() => s.events.length >= 1);
    await sleep(100);
    const before = source.reads;
    for (let i = 0; i < 1000; i++) source.sample('session-1', i);
    await until(() => s.batches().flatMap((b) => b.samples).length >= 1000);
    expect(source.reads - before).toBeLessThan(50);
  });

  it('delivers a text-only stream line by line, exactly once, with no samples', async () => {
    const { base, source } = await started();
    source.line('session-1', 'a');
    source.line('session-1', 'b');
    const s = stream(`${base}events?since=0&lineSince=0`);
    await until(() => s.batches().flatMap((b) => b.lines).length >= 2);
    source.line('session-1', 'c');
    await until(() => s.batches().flatMap((b) => b.lines).length >= 3);
    await sleep(150);
    expect(s.batches().flatMap((b) => b.lines)).toEqual(['a', 'b', 'c']);
    expect(s.batches().every((b) => b.samples.length === 0)).toBe(true);
  });

  it('resumes lines from Last-Event-ID without losing or repeating any', async () => {
    const { base, source } = await started();
    source.line('session-1', 'a');
    source.line('session-1', 'b');
    const first = stream(`${base}events`);
    await until(() => first.batches().flatMap((b) => b.lines).length >= 2);
    const id = [...first.events].reverse().find((e) => e.event === 'batch')?.id ?? '';
    expect(id).toBe('2.2');
    first.close();
    await until(() => source.subscriberCount('session-1') === 1);
    source.line('session-1', 'c');
    source.line('session-1', 'd');
    const second = stream(`${base}events`, { 'Last-Event-ID': id });
    await until(() => second.batches().flatMap((b) => b.lines).length >= 2);
    await sleep(100);
    expect(second.batches().flatMap((b) => b.lines)).toEqual(['c', 'd']);
  });

  it('sends nothing when nothing advanced', async () => {
    const { base } = await started();
    const s = stream(`${base}events?since=0`);
    await until(() => s.events.length >= 1);
    await sleep(150);
    expect(s.batches()).toEqual([]);
  });

  it('keeps streaming while the session is suspended', async () => {
    const { base, source } = await started();
    const s = stream(`${base}events?since=0`);
    source.setState('session-1', 'suspended');
    await until(() => s.events.some((e) => (e.data as { state?: string }).state === 'suspended'));
    source.setState('session-1', 'open');
    source.sample('session-1', 1);
    await until(() => s.batches().length >= 1);
    expect(s.ended).toBe(false);
  });

  it('ends the stream of a closed session with a final state and arms the idle timer', async () => {
    const { base, source, server } = await started({ idleStopMs: 120 });
    const s = stream(`${base}events?since=0`);
    await until(() => s.events.length >= 1);
    source.sample('session-1', 1);
    source.setState('session-1', 'closed');
    await until(() => s.ended);
    const last = s.events[s.events.length - 1];
    expect(last).toMatchObject({ event: 'state', data: { state: 'closed' } });
    expect(s.batches().flatMap((b) => b.samples)).toHaveLength(1);
    await until(() => !server.status().running);
  });

  it('treats a throwing read as a closed session', async () => {
    const { base, source } = await started();
    const s = stream(`${base}events?since=0`);
    await until(() => s.events.length >= 1);
    source.sessions.delete('session-1');
    source.setState = () => {};
    // The wake comes from the poll timer, since a deleted session cannot notify.
    await until(() => s.ended);
    expect(s.events[s.events.length - 1]).toMatchObject({ data: { state: 'closed' } });
  });

  it('unsubscribes a page from wakes when it disconnects', async () => {
    const { base, server } = await started();
    const s = stream(`${base}events`);
    await until(() => server.status().clients === 1);
    s.close();
    await until(() => server.status().clients === 0);
  });
});

describe('keeping the serial session alive', () => {
  it('touches the session while a page is connected and not otherwise', async () => {
    const { base, source } = await started();
    await sleep(120);
    expect(source.touches).toBe(0);
    const s = stream(`${base}events`);
    await until(() => source.touches >= 2);
    s.close();
    await sleep(80);
    const after = source.touches;
    await sleep(150);
    expect(source.touches).toBe(after);
  });
});

describe('idle stop', () => {
  it('stops itself when no page is connected', async () => {
    const { server } = await started({ idleStopMs: 60 });
    await until(() => !server.status().running);
  });

  it('does not stop while a page is connected, and does once it leaves', async () => {
    const { base, server } = await started({ idleStopMs: 80 });
    const s = stream(`${base}events`);
    await until(() => server.status().clients === 1);
    await sleep(300);
    expect(server.status().running).toBe(true);
    s.close();
    await until(() => !server.status().running);
  });
});

describe('hostile or unlucky input', () => {
  function rawRequest(port: number, target: string): Promise<string> {
    return new Promise((resolve, reject) => {
      let reply = '';
      const socket = net.connect({ host: '127.0.0.1', port }, () => {
        socket.write(
          `GET ${target} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`,
        );
      });
      socket.setEncoding('utf8');
      socket.on('data', (chunk: string) => {
        reply += chunk;
      });
      socket.on('end', () => resolve(reply));
      socket.on('error', reject);
    });
  }

  it('answers a path no URL parser accepts with 404, not a server error', async () => {
    const { server } = await started();
    const reply = await rawRequest(server.status().port ?? 0, '//');
    expect(reply).toMatch(/^HTTP\/1\.1 404/);
  });

  it('stops itself when the first start fails after binding', async () => {
    const { source, server } = setup({ idleStopMs: 30 });
    source.subscribe = () => {
      throw new EmbeddedError('SESSION_NOT_FOUND', 'gone');
    };
    await expect(server.start('session-1')).rejects.toMatchObject({ code: 'SESSION_NOT_FOUND' });
    await until(() => !server.status().running && server.status().port === undefined);
  });

  it('seeds from more lines than a function call can take as arguments', async () => {
    const { source, server } = setup();
    const read = source.read.bind(source);
    const lines = Array.from({ length: 500_000 }, (_, i) => `line ${i}`);
    source.read = (id, since, max) => ({ ...read(id, since, max), lines });
    const link = await server.start('session-1');
    source.read = read;
    const snapshot = JSON.parse((await request(`${link.url}snapshot`)).body) as DashboardSnapshot;
    expect(snapshot.lines).toHaveLength(2000);
    expect(snapshot.lines.at(-1)).toBe('line 499999');
    expect(snapshot.lineCursor).toBe(500_000);
  });

  it('caps the length of a line, so a board with no newlines cannot exhaust memory', async () => {
    const { source, base } = await started();
    source.line('session-1', 'x'.repeat(100_000));
    const snapshot = JSON.parse((await request(`${base}snapshot`)).body) as DashboardSnapshot;
    expect(snapshot.lines[0]?.length).toBeLessThan(5000);
  });
});

describe('the single-use launch link', () => {
  it('redirects once to the real page, then is dead', async () => {
    const { server, base } = await started();
    const launch = server.launchUrl('session-1');
    const first = await request(launch);
    expect(first.status).toBe(302);
    expect(first.headers.location).toBe(new URL(base).pathname);
    expect(first.headers['cache-control']).toBe('no-store');
    expect(first.body).toBe('');
    expect((await request(`${new URL(launch).origin}${first.headers.location}`)).status).toBe(200);
    const second = await request(launch);
    expect(second.status).toBe(404);
    expect(second.body).toBe('');
  });

  it('is dead after it expires', async () => {
    const { server } = await started({ launchTtlMs: 20 });
    const launch = server.launchUrl('session-1');
    await sleep(40);
    expect((await request(launch)).status).toBe(404);
  });

  it('is not spent by a request that fails its other checks', async () => {
    const { server } = await started();
    const launch = server.launchUrl('session-1');
    expect((await request(launch, { host: 'evil.example' })).status).toBe(403);
    expect((await request(launch, { method: 'POST' })).status).toBe(405);
    expect((await request(launch)).status).toBe(302);
  });

  it('is unrelated to the page token, in both directions', async () => {
    const { server, base } = await started();
    const launch = server.launchUrl('session-1');
    const launchToken = new URL(launch).pathname.split('/')[1] ?? '';
    const pageToken = new URL(base).pathname.split('/')[1] ?? '';
    expect(launchToken).not.toBe(pageToken);
    const origin = new URL(base).origin;
    expect((await request(`${origin}/${pageToken}/go`)).status).toBe(404);
    expect((await request(`${origin}/${launchToken}/s/session-1/`)).status).toBe(404);
  });

  it('is dead once the dashboard stops', async () => {
    const { server } = await started();
    const launch = server.launchUrl('session-1');
    const port = server.status().port ?? 0;
    await server.stop();
    expect(await connectFails('127.0.0.1', port)).toBe(true);
    await server.start('session-1');
    const reborn = server.status().port ?? 0;
    expect((await request(launch.replace(`:${port}/`, `:${reborn}/`))).status).toBe(404);
  });

  it('is refused for a session that is not on the dashboard', async () => {
    const { server } = await started();
    expect(() => server.launchUrl('session-9')).toThrow(EmbeddedError);
  });

  it('keeps the number of live links bounded', async () => {
    const { server } = await started();
    const first = server.launchUrl('session-1');
    for (let i = 0; i < 16; i++) server.launchUrl('session-1');
    expect((await request(first)).status).toBe(404);
  });
});

describe('the stream cap', () => {
  it('refuses a seventeenth stream with 503 and leaves the idle stop working', async () => {
    const { server, base } = await started({ idleStopMs: 1_000 });
    const open = Array.from({ length: 16 }, () => stream(`${base}events`));
    // Sixteen connections on a loaded 2-CPU CI runner can take longer than the
    // default wait; the guarantee is the 503, not how fast the streams arrive.
    await until(() => server.status().clients === 16, 10_000);

    const refused = await request(`${base}events`);
    expect(refused.status).toBe(503);
    expect(refused.body).toBe('');
    expect(server.status().clients).toBe(16);

    for (const s of open) s.close();
    await until(() => !server.status().running, 10_000);
  }, 30_000);

  it('admits a stream again once one has left', async () => {
    const { server, base } = await started();
    const open = Array.from({ length: 16 }, () => stream(`${base}events`));
    await until(() => server.status().clients === 16);
    open[0]?.close();
    await until(() => server.status().clients === 15);
    stream(`${base}events`);
    await until(() => server.status().clients === 16);
  });
});

describe('the snapshot cap', () => {
  it('asks the source for no more than the page can hold', async () => {
    const { source, base } = await started();
    const read = source.read.bind(source);
    const asked: Array<number | undefined> = [];
    source.read = (id, since, max) => {
      asked.push(max);
      return read(id, since, max);
    };
    await request(`${base}snapshot`);
    expect(asked.length).toBeGreaterThan(0);
    for (const max of asked) expect(max).toBeLessThanOrEqual(MAX_ROWS);
  });

  it('never reads the whole buffer to seed the line ring', async () => {
    const { source, server } = setup({ snapshotMax: 7 });
    const read = source.read.bind(source);
    const asked: Array<number | undefined> = [];
    source.read = (id, since, max) => {
      asked.push(max);
      return read(id, since, max);
    };
    await server.start('session-1');
    expect(asked).not.toContain(undefined);
  });

  it('opens on the newest records of a long buffer, not the start of the run', async () => {
    const { source, base } = await started({ snapshotMax: 5 });
    for (let i = 0; i < 12; i++) source.sample('session-1', i);

    const snapshot = JSON.parse((await request(`${base}snapshot`)).body) as DashboardSnapshot;
    expect(snapshot.samples.map((s) => s.values.a)).toEqual([7, 8, 9, 10, 11]);
    expect(snapshot.cursor).toBe(12);
    expect(snapshot.dropped).toBe(0);
  });

  it('continues from the snapshot with nothing lost or repeated', async () => {
    const { source, base } = await started({ snapshotMax: 5 });
    for (let i = 0; i < 12; i++) source.sample('session-1', i);
    const snapshot = JSON.parse((await request(`${base}snapshot`)).body) as DashboardSnapshot;

    const page = stream(`${base}events?since=${snapshot.cursor}&lineSince=${snapshot.lineCursor}`);
    await sleep(60);
    for (let i = 12; i < 15; i++) source.sample('session-1', i);
    await until(() => page.batches().flatMap((b) => b.samples).length >= 3);
    const values = [...snapshot.samples, ...page.batches().flatMap((b) => b.samples)].map(
      (s) => s.values.a,
    );
    expect(values).toEqual([7, 8, 9, 10, 11, 12, 13, 14]);
  });
});

describe('the page limit', () => {
  it('is the one the server sizes snapshots by', async () => {
    const { base } = await started();
    expect((await request(base)).body).toContain(`MAX_ROWS = ${MAX_ROWS};`);
  });
});
