/**
 * The dashboard against the real capture side.
 *
 * The server's own tests use a fake source, so they prove the server against what
 * it was told to expect. This runs real bytes through the session manager and
 * `TelemetryHub` to a real HTTP client, which is where a disagreement between the
 * two sides would show: nothing here is hardware, the serial backend is scripted.
 */

import * as http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { ConfigSchema } from '../../../../src/core/config/schema.js';
import { DashboardServer } from '../../../../src/core/dashboard/server.js';
import type {
  DashboardBatch,
  DashboardSnapshot,
  DashboardStateChange,
} from '../../../../src/core/dashboard/types.js';
import { silentLogger } from '../../../../src/core/logging.js';
import { FakeSerialBackend } from '../../../../src/core/serial/backends/fake.js';
import { SerialSessionManager } from '../../../../src/core/serial/manager.js';
import { TelemetryHub } from '../../../../src/core/telemetry/index.js';
import { captureWith } from '../../../../src/tools/dashboard.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
});

async function rig(limits: { capacity?: number; snapshotMax?: number } = {}) {
  const logger = silentLogger();
  const backend = new FakeSerialBackend();
  const sessions = new SerialSessionManager({
    config: ConfigSchema.parse({}),
    logger,
    backends: [backend],
  });
  const hub = new TelemetryHub({
    sessions,
    logger,
    ...(limits.capacity === undefined ? {} : { capacity: limits.capacity }),
  });
  const server = new DashboardServer({
    source: hub,
    logger,
    pollMs: 20,
    heartbeatMs: 60_000,
    ...(limits.snapshotMax === undefined ? {} : { snapshotMax: limits.snapshotMax }),
  });
  cleanups.push(
    () => sessions.closeAll(),
    () => server.stop(),
  );
  const { sessionId } = await sessions.open('/dev/cu.usbserial-TEST', { baud: 115200 });
  const connection = backend.connections.at(-1);
  if (!connection) throw new Error('the backend opened nothing');
  return { sessions, hub, server, sessionId, emit: (text: string) => connection.emit(text) };
}

function get(url: string): Promise<string> {
  return new Promise((resolve, reject) => {
    http
      .get(url, { agent: false }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c: string) => {
          body += c;
        });
        res.on('end', () => resolve(body));
      })
      .on('error', reject);
  });
}

function listen(url: string) {
  const batches: DashboardBatch[] = [];
  const states: DashboardStateChange[] = [];
  let raw = '';
  const req = http.get(url, { agent: false }, (res) => {
    res.setEncoding('utf8');
    res.on('data', (chunk: string) => {
      raw += chunk;
      for (let at = raw.indexOf('\n\n'); at >= 0; at = raw.indexOf('\n\n')) {
        const block = raw.slice(0, at);
        raw = raw.slice(at + 2);
        const data = /^data: (.*)$/m.exec(block)?.[1];
        if (data === undefined) continue;
        if (/^event: batch$/m.test(block)) batches.push(JSON.parse(data) as DashboardBatch);
        if (/^event: state$/m.test(block)) states.push(JSON.parse(data) as DashboardStateChange);
      }
    });
  });
  req.on('error', () => undefined);
  cleanups.push(() => void req.destroy());
  return { batches, states };
}

async function until(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('the dashboard over a real TelemetryHub', () => {
  it('starts parsing a session nobody called telemetry_start for', async () => {
    const { hub, server, sessionId, emit } = await rig();
    expect(hub.status(sessionId).running).toBe(false);
    captureWith(hub)(sessionId);
    const { url } = await server.start(sessionId);
    const page = listen(`${url}events?since=0&lineSince=0`);

    emit('1,2\n3,4\n5,6\n');
    await until(() => page.batches.flatMap((b) => b.samples).length >= 2);
    expect(page.batches.flatMap((b) => b.samples)[0]?.values).toBeDefined();
  });

  it('keeps a parser the user forced', async () => {
    const { hub, sessionId } = await rig();
    hub.start(sessionId, { parser: 'json' });
    captureWith(hub)(sessionId);
    expect(hub.status(sessionId)).toMatchObject({ running: true, forced: true, parser: 'json' });
  });

  it('delivers a boot message once, with no sample to carry it', async () => {
    const { hub, server, sessionId, emit } = await rig();
    captureWith(hub)(sessionId);
    const { url } = await server.start(sessionId);
    const page = listen(`${url}events?since=0&lineSince=0`);

    emit('ESP-ROM:esp32c3 boot\n');
    await until(() => page.batches.flatMap((b) => b.lines).length > 0);
    await new Promise((r) => setTimeout(r, 100));
    expect(page.batches.flatMap((b) => b.lines)).toEqual(['ESP-ROM:esp32c3 boot']);
  });

  it('shows a late page what was printed before it connected, once', async () => {
    const { hub, server, sessionId, emit } = await rig();
    captureWith(hub)(sessionId);
    const { url } = await server.start(sessionId);
    emit('booting\n1,2\n3,4\n5,6\n');
    await until(() => hub.read(sessionId).samples.length >= 2);

    const snapshot = JSON.parse(await get(`${url}snapshot`)) as DashboardSnapshot;
    expect(snapshot.lines).toEqual(['booting']);
    expect(snapshot.samples.length).toBeGreaterThanOrEqual(2);

    const page = listen(`${url}events?since=${snapshot.cursor}&lineSince=${snapshot.lineCursor}`);
    emit('7,8\n');
    await until(() => page.batches.length > 0);
    expect(page.batches.flatMap((b) => b.lines)).toEqual([]);
    expect(page.batches.flatMap((b) => b.samples)).toHaveLength(1);
  });

  it('leaves channels absent, not null, when a board prints one reading per line', async () => {
    // The page bridges an absent channel but breaks the line on null, so this
    // shape decides whether such a board draws as a line or as dots.
    // Forced, because auto-detection needs two consecutive lines of one shape,
    // and a board alternating from its first line never offers that.
    const { hub, server, sessionId, emit } = await rig();
    hub.start(sessionId, { parser: 'labelled' });
    captureWith(hub)(sessionId);
    const { url } = await server.start(sessionId);
    const page = listen(`${url}events?since=0&lineSince=0`);

    emit('temp:21.5\nhum:40\ntemp:21.6\nhum:41\ntemp:21.7\nhum:42\n');
    await until(() => page.batches.flatMap((b) => b.samples).length >= 4);
    for (const sample of page.batches.flatMap((b) => b.samples)) {
      expect(Object.keys(sample.values)).toHaveLength(1);
    }
  });

  it('keeps the session from the idle sweep only while a page is connected', async () => {
    const { hub, server, sessions, sessionId } = await rig();
    captureWith(hub)(sessionId);
    const { url } = await server.start(sessionId);
    const idleSince = () => sessions.list().find((s) => s.sessionId === sessionId);
    expect(idleSince()).toBeDefined();
    const touched: string[] = [];
    const touch = hub.touch.bind(hub);
    hub.touch = (id) => {
      touched.push(id);
      touch(id);
    };
    expect(touched).toEqual([]);
    listen(`${url}events?since=0&lineSince=0`);
    await until(() => touched.length >= 2);
    expect(new Set(touched)).toEqual(new Set([sessionId]));
  });

  it('opens on the newest samples of a full buffer and reports no false loss', async () => {
    const { hub, server, sessionId, emit } = await rig({ capacity: 40, snapshotMax: 5 });
    captureWith(hub)(sessionId);
    const { url } = await server.start(sessionId);
    emit(Array.from({ length: 200 }, (_, i) => `${i},${i * 2}\n`).join(''));
    await until(() => hub.read(sessionId).cursor >= 190);

    const snapshot = JSON.parse(await get(`${url}snapshot`)) as DashboardSnapshot;
    expect(snapshot.samples).toHaveLength(5);
    expect(snapshot.samples.at(-1)).toEqual(hub.read(sessionId).samples.at(-1));
    expect(snapshot.cursor).toBe(hub.read(sessionId).cursor);
    expect(snapshot.dropped).toBe(0);
  });

  it('tells a connected page the units the board prints', async () => {
    const { hub, server, sessionId, emit } = await rig();
    hub.start(sessionId, { parser: 'labelled' });
    const { url } = await server.start(sessionId);
    const page = listen(`${url}events?since=0&lineSince=0`);

    emit('temp:21.5C\ntemp:21.6C\n');
    await until(() => page.states.some((s) => s.units?.temp === 'C'));
  });

  it('ends the stream when the serial session closes', async () => {
    const { hub, server, sessions, sessionId } = await rig();
    captureWith(hub)(sessionId);
    const { url } = await server.start(sessionId);
    const page = listen(`${url}events?since=0&lineSince=0`);
    await until(() => page.states.length > 0);

    await sessions.close(sessionId);
    await until(() => page.states.some((s) => s.state === 'closed'));
    await until(() => server.status().clients === 0);
  });
});
