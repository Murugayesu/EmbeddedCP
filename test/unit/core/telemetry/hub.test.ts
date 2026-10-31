/**
 * The telemetry hub against a real session manager and the scripted backend.
 *
 * The guarantees here are the ones the dashboard and the tools code against:
 * cursors that never reset, a sample readable before any subscriber hears of it,
 * a read that touches nothing, and a buffer that cannot outlive its session.
 */

import { describe, expect, it, vi } from 'vitest';
import { ConfigSchema } from '../../../../src/core/config/schema.js';
import { silentLogger } from '../../../../src/core/logging.js';
import { FakeSerialBackend } from '../../../../src/core/serial/backends/fake.js';
import { SerialSessionManager } from '../../../../src/core/serial/manager.js';
import { TelemetryHub } from '../../../../src/core/telemetry/hub.js';
import { MAX_CHANNELS } from '../../../../src/core/telemetry/parser.js';
import { RecordBuffer } from '../../../../src/core/telemetry/record-buffer.js';
import type {
  TelemetryOptions,
  TelemetryReadResult,
  TelemetryUpdate,
} from '../../../../src/core/telemetry/types.js';

const PORT = '/dev/cu.usbmodem1';
/** Forcing the shape keeps these tests about the hub rather than about detection. */
const AB: TelemetryOptions = { parser: 'csv', channelNames: ['a', 'b'] };

async function setup(opts: { capacity?: number; encoding?: 'hex' } = {}) {
  let clock = 1_000_000;
  const backend = new FakeSerialBackend();
  const sessions = new SerialSessionManager({
    config: ConfigSchema.parse({ serial: { idleTtlMs: 10_000 } }),
    logger: silentLogger(),
    backends: [backend],
    now: () => clock,
    sleep: async () => {},
  });
  const warnings: string[] = [];
  const logger = { ...silentLogger(), warn: (message: string) => warnings.push(message) };
  const hub = new TelemetryHub({
    sessions,
    logger,
    now: () => clock,
    ...(opts.capacity !== undefined ? { capacity: opts.capacity } : {}),
  });
  const info = await sessions.open(PORT, {
    baud: 115_200,
    ...(opts.encoding ? { encoding: opts.encoding } : {}),
  });
  const id = info.sessionId;
  return {
    backend,
    sessions,
    hub,
    id,
    warnings,
    emit: (chunk: string | Buffer) => backend.latest().emit(chunk),
    setClock: (t: number) => {
      clock = t;
    },
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

const tick = () => new Promise<void>((r) => setTimeout(r, 5));

describe('reading', () => {
  it('returns an empty csv result with the real state for a session with no pipeline', async () => {
    const { hub, id } = await setup();
    expect(hub.read(id)).toEqual({
      sessionId: id,
      cursor: 0,
      channels: [],
      samples: [],
      dropped: 0,
      parser: 'csv',
      state: 'open',
    });
  });

  it('throws SESSION_NOT_FOUND from every entry point for an unknown session', async () => {
    const { hub } = await setup();
    const code = { code: 'SESSION_NOT_FOUND' };
    expect(() => hub.read('nope')).toThrowError(expect.objectContaining(code));
    expect(() => hub.status('nope')).toThrowError(expect.objectContaining(code));
    expect(() => hub.stop('nope')).toThrowError(expect.objectContaining(code));
    expect(() => hub.start('nope')).toThrowError(expect.objectContaining(code));
    expect(() => hub.subscribe('nope', () => {})).toThrowError(expect.objectContaining(code));
    expect(() => hub.touch('nope')).toThrowError(expect.objectContaining(code));
    await expect(hub.readWait('nope')).rejects.toMatchObject(code);
  });

  it('read has no side effects: no pipeline, no touch', async () => {
    const { hub, id, advance, sessions } = await setup();
    advance(6000);
    hub.read(id);
    advance(6000);
    expect(hub.list()).toEqual([]);
    await sessions.sweepIdle();
    expect(sessions.list()[0]?.state).toBe('closed');
  });

  it('stamps t with the arrival time and never lets it go backwards', async () => {
    const { hub, id, emit, setClock } = await setup();
    hub.start(id, AB);
    setClock(5000);
    emit('1,2\n');
    setClock(4000);
    emit('3,4\n');
    setClock(6000);
    emit('5,6\n');
    expect(hub.read(id).samples.map((s) => s.t)).toEqual([5000, 5000, 6000]);
  });

  it('reports a session id equal to the serial one and the sample values', async () => {
    const { hub, id, emit } = await setup();
    hub.start(id, AB);
    emit('1,2\n');
    const result = hub.read(id);
    expect(result.sessionId).toBe(id);
    expect(result.channels).toEqual(['a', 'b']);
    expect(result.samples[0]?.values).toEqual({ a: 1, b: 2 });
    expect(result.parser).toBe('csv');
  });

  it('counts dropped records between the cursor and the oldest retained', async () => {
    const { hub, id, emit } = await setup({ capacity: 3 });
    hub.start(id, AB);
    for (let i = 0; i < 5; i++) emit(`${i},0\n`);
    const result = hub.read(id, 0);
    expect(result.dropped).toBe(2);
    expect(result.samples.map((s) => s.values.a)).toEqual([2, 3, 4]);
    expect(result.cursor).toBe(5);
  });

  it('rejoins a line split across two chunks', async () => {
    const { hub, id, emit } = await setup();
    hub.start(id, AB);
    emit('12');
    emit('3,4\n');
    expect(hub.read(id).samples.map((s) => s.values)).toEqual([{ a: 123, b: 4 }]);
  });

  it('sees raw bytes even when the session renders hex', async () => {
    const { hub, id, emit, sessions } = await setup({ encoding: 'hex' });
    hub.start(id, AB);
    emit('7,8\n');
    expect(hub.read(id).samples.map((s) => s.values)).toEqual([{ a: 7, b: 8 }]);
    expect((await sessions.read(id, { sinceCursor: 0 })).lines.join('')).toContain('37');
  });
});

describe('a log line as wide as a CSV stream', () => {
  it('leaves the channel list alone, so a chart keeps its traces', async () => {
    const { hub, id, emit } = await setup();
    hub.start(id);
    emit('512,3.3,21.5\n498,3.3,21.6\nSensor warm-up complete\n517,3.3,21.7\n');
    const result = hub.read(id);
    expect(result.channels).toEqual(['ch0', 'ch1', 'ch2']);
    expect(result.samples).toHaveLength(3);
    expect(result.lines).toContain('Sensor warm-up complete');
  });
});

describe('text records', () => {
  it('shows a text-only stream through read with an advancing cursor and no samples', async () => {
    const { hub, id, emit } = await setup();
    hub.start(id, AB);
    emit('booting\n');
    const first = hub.read(id);
    emit('ready\n');
    const second = hub.read(id, first.cursor);
    expect(first.samples).toEqual([]);
    expect(first.lines).toEqual(['booting']);
    expect(second.lines).toEqual(['ready']);
    expect(second.cursor).toBeGreaterThan(first.cursor);
  });

  it('makes a boot message readable at once', async () => {
    const { hub, id, emit } = await setup();
    hub.start(id, AB);
    emit('Booting v1.2\n');
    expect(hub.read(id).lines).toEqual(['Booting v1.2']);
    expect(hub.status(id).logLines).toBe(1);
  });

  it('partitions a mixed stream by record range with no repeat or gap', async () => {
    const { hub, id, emit } = await setup();
    hub.start(id, AB);
    const seenSamples: number[] = [];
    const seenLines: string[] = [];
    let cursor = 0;
    const take = () => {
      const r = hub.read(id, cursor, 2);
      cursor = r.cursor;
      for (const s of r.samples) seenSamples.push(s.values.a ?? -1);
      seenLines.push(...(r.lines ?? []));
      return r.samples.length + (r.lines?.length ?? 0);
    };
    for (let i = 0; i < 12; i++) {
      emit(i % 3 === 0 ? `note ${i}\n` : `${i},0\n`);
      take();
    }
    while (take() > 0) {}
    expect(seenSamples).toEqual([1, 2, 4, 5, 7, 8, 10, 11]);
    expect(seenLines).toEqual(['note 0', 'note 3', 'note 6', 'note 9']);
  });
});

describe('starting and stopping', () => {
  it('throws before changing anything when the options are invalid', async () => {
    const { hub, id } = await setup();
    expect(() => hub.start(id, { channelNames: ['a', 'a'] })).toThrow();
    expect(hub.list()).toEqual([]);
  });

  it('is idempotent for equal options and keeps cursors when options change', async () => {
    const { hub, id, emit } = await setup();
    hub.start(id, AB);
    emit('1,2\n');
    const again = hub.start(id, { parser: 'csv', channelNames: ['a', 'b'] });
    expect(again.cursor).toBe(1);
    expect(again.running).toBe(true);

    hub.start(id, { parser: 'csv', channelNames: ['x', 'y'] });
    emit('3,4\n');
    const result = hub.read(id);
    expect(result.cursor).toBe(2);
    expect(result.channels).toEqual(['a', 'b', 'x', 'y']);
  });

  it('keeps data readable after stop and ignores later bytes', async () => {
    const { hub, id, emit } = await setup();
    hub.start(id, AB);
    emit('1,2\n');
    const status = hub.stop(id);
    emit('3,4\n');
    expect(status.running).toBe(false);
    expect(hub.stop(id).running).toBe(false);
    expect(hub.read(id).samples).toHaveLength(1);
    expect(hub.retained(id).samples).toHaveLength(1);
  });

  it('returns a not-running status for a known session that never started', async () => {
    const { hub, id } = await setup();
    expect(hub.stop(id)).toMatchObject({ running: false, cursor: 0, channels: [] });
    expect(hub.status(id)).toMatchObject({ running: false, cursor: 0 });
  });

  it('primes from retained bytes without turning them into samples', async () => {
    const { hub, id, emit } = await setup();
    emit('a,b\n1,2\n3,');
    hub.start(id);
    expect(hub.read(id).samples).toEqual([]);
    emit('4\n5,6\n');
    const result = hub.read(id);
    expect(result.channels).toEqual(['a', 'b']);
    expect(result.samples.map((s) => s.values)).toEqual([
      { a: 3, b: 4 },
      { a: 5, b: 6 },
    ]);
  });

  it('re-detects after a reflash behind a suspend and resume', async () => {
    const { hub, id, emit, sessions } = await setup();
    hub.start(id);
    emit('a,b\n1,2\n');
    await sessions.suspend(id);
    await sessions.resume(id);
    emit('c,d\n7,8\n');
    const result = hub.read(id);
    expect(result.channels).toEqual(expect.arrayContaining(['c', 'd']));
    expect(result.samples.at(-1)?.values).toEqual({ c: 7, d: 8 });
  });
});

describe('capacity', () => {
  it('retains what it was given, and keeps the default otherwise', async () => {
    const { hub, id, emit } = await setup();
    expect(hub.start(id, AB).capacity).toBe(10_000);
    expect(hub.start(id, { ...AB, capacity: 3 }).capacity).toBe(3);
    for (let i = 0; i < 5; i++) emit(`${i},0\n`);
    const result = hub.read(id, 0);
    expect(result.capacity).toBe(3);
    expect(result.dropped).toBe(2);
  });

  it.each([0, -1, 1.5, 1_000_001, Number.NaN])(
    'refuses %d and changes nothing',
    async (capacity) => {
      const { hub, id } = await setup();
      hub.start(id, AB);
      expect(() => hub.start(id, { capacity })).toThrowError(
        expect.objectContaining({ code: 'INVALID_ARGUMENT' }),
      );
      expect(hub.status(id).capacity).toBe(10_000);
    },
  );

  it('accepts the maximum without allocating for it up front', async () => {
    const { hub, id } = await setup();
    expect(hub.start(id, { ...AB, capacity: 1_000_000 }).capacity).toBe(1_000_000);
  });

  it('keeps the capacity it has when a later start does not name one', async () => {
    const { hub, id } = await setup();
    hub.start(id, { ...AB, capacity: 50 });
    expect(hub.start(id, AB).capacity).toBe(50);
    expect(hub.start(id, { parser: 'json' }).capacity).toBe(50);
  });

  it('resizes a session a dashboard subscribed to first, keeping cursors and data', async () => {
    const { hub, id, emit } = await setup();
    hub.subscribe(id, () => {});
    hub.start(id, AB);
    for (let i = 0; i < 6; i++) emit(`${i},0\n`);
    hub.start(id, { ...AB, capacity: 2 });
    const shrunk = hub.read(id, 0);
    expect(shrunk.samples.map((s) => s.values.a)).toEqual([4, 5]);
    expect(shrunk.dropped).toBe(4);
    expect(shrunk.cursor).toBe(6);

    hub.start(id, { ...AB, capacity: 100 });
    emit('6,0\n');
    expect(hub.read(id).samples.map((s) => s.values.a)).toEqual([4, 5, 6]);
  });

  it('does not re-read the buffer or restart the parser for a capacity change', async () => {
    const { hub, id, emit } = await setup();
    hub.start(id);
    emit('a,b\n1,2\n3,4\n');
    const before = hub.read(id);
    hub.start(id, { capacity: 500 });
    expect(hub.read(id).samples).toEqual(before.samples);
    emit('5,6\n');
    expect(hub.read(id).samples.at(-1)?.values).toEqual({ a: 5, b: 6 });
  });

  it('reports the retained window from the arrival of its oldest and newest records', async () => {
    const { hub, id, emit, setClock } = await setup({ capacity: 2 });
    hub.start(id, AB);
    expect(hub.read(id).windowStartT).toBeUndefined();
    setClock(2_000_000);
    emit('1,2\n');
    setClock(2_000_100);
    emit('a note\n');
    setClock(2_000_200);
    emit('3,4\n');
    const result = hub.read(id);
    // The first sample has been evicted, and a text line counts as a record.
    expect(result.windowStartT).toBe(2_000_100);
    expect(result.windowEndT).toBe(2_000_200);
  });

  it('has neither when a session never started', async () => {
    const { hub, id } = await setup();
    expect(Object.keys(hub.read(id))).not.toContain('capacity');
  });
});

describe('stop with release', () => {
  it('frees the records but keeps the cursor, so a restart carries on from it', async () => {
    const { hub, id, emit } = await setup();
    hub.start(id, AB);
    emit('1,2\n3,4\n');
    expect(hub.stop(id, { release: true })).toMatchObject({ running: false, cursor: 2 });
    expect(hub.read(id, 0)).toMatchObject({ samples: [], channels: [], dropped: 2, cursor: 2 });

    hub.start(id, AB);
    emit('5,6\n');
    const after = hub.read(id, 2);
    expect(after.samples.map((s) => s.values)).toEqual([{ a: 5, b: 6 }]);
    expect(after.cursor).toBe(3);
  });

  it('keeps everything readable when release is not asked for', async () => {
    const { hub, id, emit } = await setup();
    hub.start(id, AB);
    emit('1,2\n');
    hub.stop(id);
    expect(hub.read(id).samples).toHaveLength(1);
  });

  it('forgets units, which described what was freed', async () => {
    const { hub, id, emit } = await setup();
    hub.start(id, { parser: 'csv', channelNames: ['dt'] });
    emit('12.5 ms\n');
    hub.stop(id, { release: true });
    expect(hub.read(id).units).toBeUndefined();
  });

  it('wakes a long poll and does not fail on a session that never started', async () => {
    const { hub, id } = await setup();
    expect(hub.stop(id, { release: true }).running).toBe(false);
    hub.start(id, AB);
    const pending = hub.readWait(id, { waitMs: 5000 });
    await tick();
    hub.stop(id, { release: true });
    expect((await pending).samples).toEqual([]);
  });
});

describe('a read of a large buffer', () => {
  it('builds only the records it returns, however many are retained', async () => {
    const { hub, id, emit } = await setup({ capacity: 50_000 });
    hub.start(id, AB);
    const lines: string[] = [];
    for (let i = 0; i < 50_000; i++) lines.push(`${i},0\n`);
    emit(lines.join(''));

    const entries = vi.spyOn(Object, 'fromEntries');
    const result = hub.read(id, 49_990, 5);
    const built = entries.mock.calls.length;
    entries.mockRestore();
    expect(result.samples).toHaveLength(5);
    expect(built).toBe(5);
  });

  it('walks a window once when the character budget forces fewer points', async () => {
    const { hub, id, emit } = await setup({ capacity: 2000 });
    hub.start(id, AB);
    const lines: string[] = [];
    for (let i = 0; i < 2000; i++) lines.push(i === 700 ? '999,0\n' : `${i % 10},0\n`);
    emit(lines.join(''));

    const at = vi.spyOn(RecordBuffer.prototype, 'at');
    const result = await hub.readWait(id, { sinceSample: 0, downsampleTo: 1000, maxChars: 4000 });
    const walked = at.mock.calls.length;
    at.mockRestore();

    expect(walked).toBeLessThanOrEqual(2000);
    expect(result.samples.length).toBeGreaterThan(1);
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(4000);
    expect(Math.max(...result.samples.map((s) => s.values.a ?? 0))).toBe(999);
  });

  it('downsamples a whole window, keeps its spike, and returns the text in it', async () => {
    const { hub, id, emit } = await setup({ capacity: 50_000 });
    hub.start(id, AB);
    const lines: string[] = [];
    for (let i = 0; i < 40_000; i++) lines.push(i === 20_000 ? '999,0\n' : `${i % 10},0\n`);
    lines.push('a note\n');
    emit(lines.join(''));

    const result = await hub.readWait(id, { sinceSample: 0, downsampleTo: 100 });
    expect(result.samples.length).toBeLessThanOrEqual(100);
    expect(Math.max(...result.samples.map((s) => s.values.a ?? 0))).toBe(999);
    expect(result.cursor).toBe(40_001);
    expect(result.lines).toEqual(['a note']);
  });
});

describe('priming', () => {
  it('never turns a line held during priming into a sample', async () => {
    const { hub, id, emit, setClock } = await setup();
    emit('1,2\n');
    setClock(2_000_000);
    hub.start(id);
    setClock(3_000_000);
    emit('3,4\n');
    setClock(4_000_000);
    emit('5,6\n');
    const samples = hub.read(id).samples;
    expect(samples.map((s) => s.values)).toEqual([
      { ch0: 3, ch1: 4 },
      { ch0: 5, ch1: 6 },
    ]);
    expect(samples.map((s) => s.t)).toEqual([3_000_000, 4_000_000]);
  });
});

describe('channel admission', () => {
  it('keeps a `__proto__` channel as an own property with its value', async () => {
    const { hub, id, emit } = await setup();
    hub.start(id, { parser: 'json' });
    emit('{"__proto__":1,"a":2}\n');
    const result = hub.read(id);
    const values = result.samples[0]?.values ?? {};
    expect(Object.hasOwn(values, '__proto__')).toBe(true);
    expect(Object.entries(values)).toEqual([
      ['__proto__', 1],
      ['a', 2],
    ]);
    expect(result.channels).toEqual(['__proto__', 'a']);
  });

  it('caps the channel set and drops samples left with no values', async () => {
    const { hub, id, emit } = await setup();
    hub.start(id, { parser: 'json' });
    const wide = Object.fromEntries(Array.from({ length: MAX_CHANNELS }, (_, i) => [`c${i}`, i]));
    emit(`${JSON.stringify(wide)}\n`);
    emit(`${JSON.stringify({ extra: 1 })}\n`);
    emit(`${JSON.stringify({ c0: 5, extra: 1 })}\n`);
    const result = hub.read(id);
    expect(result.channels).toHaveLength(MAX_CHANNELS);
    expect(result.channels).not.toContain('extra');
    expect(result.samples).toHaveLength(2);
    expect(result.samples[1]?.values).toEqual({ c0: 5 });
  });
});

describe('subscribers', () => {
  it('stores the sample before the callback fires and batches one chunk into one update', async () => {
    const { hub, id, emit } = await setup();
    hub.start(id, AB);
    const updates: TelemetryUpdate[] = [];
    const seenInside: number[] = [];
    hub.subscribe(id, (u) => {
      updates.push(u);
      seenInside.push(hub.read(id).samples.length);
    });
    emit('1,2\n3,4\nnote\n');
    expect(updates).toHaveLength(1);
    expect(updates[0]?.samples).toHaveLength(2);
    expect(updates[0]?.lines).toEqual(['note']);
    expect(seenInside).toEqual([2]);
  });

  it('isolates a throwing subscriber and unsubscribes idempotently', async () => {
    const { hub, id, emit } = await setup();
    hub.start(id, AB);
    const good: TelemetryUpdate[] = [];
    hub.subscribe(id, () => {
      throw new Error('boom');
    });
    const off = hub.subscribe(id, (u) => good.push(u));
    emit('1,2\n');
    off();
    off();
    emit('3,4\n');
    expect(good).toHaveLength(1);
  });

  it('works before start and then receives samples', async () => {
    const { hub, id, emit } = await setup();
    const updates: TelemetryUpdate[] = [];
    hub.subscribe(id, (u) => updates.push(u));
    emit('1,2\n');
    expect(updates).toEqual([]);
    hub.start(id, AB);
    emit('3,4\n');
    expect(updates).toHaveLength(1);
  });

  it('sends a state update with no records on a session event', async () => {
    const { hub, id, sessions } = await setup();
    hub.start(id, AB);
    const updates: TelemetryUpdate[] = [];
    hub.subscribe(id, (u) => updates.push(u));
    await sessions.suspend(id);
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ samples: [], lines: [], state: 'suspended' });
  });
});

describe('readWait', () => {
  it('throws TELEMETRY_NOT_STARTED when telemetry never started', async () => {
    const { hub, id } = await setup();
    await expect(hub.readWait(id)).rejects.toMatchObject({ code: 'TELEMETRY_NOT_STARTED' });
    hub.subscribe(id, () => {});
    await expect(hub.readWait(id)).rejects.toMatchObject({ code: 'TELEMETRY_NOT_STARTED' });
    expect(() => hub.retained(id)).not.toThrow();
  });

  it('wakes on a sample', async () => {
    const { hub, id, emit } = await setup();
    hub.start(id, AB);
    const pending = hub.readWait(id, { waitMs: 5000 });
    await tick();
    emit('1,2\n');
    expect((await pending).samples).toHaveLength(1);
  });

  it('wakes on a text line', async () => {
    const { hub, id, emit } = await setup();
    hub.start(id, AB);
    const pending = hub.readWait(id, { waitMs: 5000 });
    await tick();
    emit('hello\n');
    expect((await pending).lines).toEqual(['hello']);
  });

  it('wakes on close and on stop, returning promptly', async () => {
    const { hub, id, sessions } = await setup();
    hub.start(id, AB);
    const onClose = hub.readWait(id, { waitMs: 5000 });
    await tick();
    await sessions.close(id);
    expect((await onClose).state).toBe('closed');

    const second = await setup();
    second.hub.start(second.id, AB);
    const onStop = second.hub.readWait(second.id, { waitMs: 5000 });
    await tick();
    second.hub.stop(second.id);
    expect((await onStop).samples).toEqual([]);
  });

  it('honours its deadline when nothing arrives', async () => {
    const { hub, id, sessions } = await setup();
    hub.start(id, AB);
    const began = Date.now();
    const result = await hub.readWait(id, { waitMs: 40 });
    expect(result.samples).toEqual([]);
    expect(Date.now() - began).toBeLessThan(2000);
    expect(sessions.list()[0]?.state).toBe('open');
  });

  it('touches the session so a graphed session is not swept', async () => {
    const { hub, id, advance, sessions } = await setup();
    hub.start(id, AB);
    advance(6000);
    await hub.readWait(id);
    advance(6000);
    await sessions.sweepIdle();
    expect(sessions.list()[0]?.state).toBe('open');
  });

  it('touch refreshes idle on a session with no pipeline', async () => {
    const { hub, id, advance, sessions } = await setup();
    advance(6000);
    hub.touch(id);
    advance(6000);
    await sessions.sweepIdle();
    expect(sessions.list()[0]?.state).toBe('open');
  });

  it('paginates by maxChars reaching every record with no gap or repeat', async () => {
    const { hub, id, emit } = await setup();
    hub.start(id, AB);
    for (let i = 0; i < 10; i++) {
      if (i === 4) emit('midway note\n');
      emit(`${i},${i * 2}\n`);
    }
    const seen: number[] = [];
    const lines: string[] = [];
    let cursor = 0;
    for (let guard = 0; guard < 50; guard++) {
      const r: TelemetryReadResult = await hub.readWait(id, { sinceSample: cursor, maxChars: 60 });
      if (r.cursor === cursor) break;
      cursor = r.cursor;
      seen.push(...r.samples.map((s) => s.values.a ?? -1));
      lines.push(...(r.lines ?? []));
    }
    expect(seen).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(lines).toEqual(['midway note']);
  });

  it('counts the channel list and fixed fields against the budget', async () => {
    const { hub, id, emit } = await setup();
    hub.start(id, { parser: 'json' });
    const wide = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`channel_${i}`, i]));
    for (let i = 0; i < 50; i++) emit(`${JSON.stringify(wide)}\n`);
    const maxChars = 4000;
    const result = await hub.readWait(id, { sinceSample: 0, maxChars });
    expect(result.samples.length).toBeGreaterThan(0);
    expect(result.cursor).toBeLessThan(50);
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(maxChars);
  });

  it('always makes progress even when one record exceeds the budget', async () => {
    const { hub, id, emit } = await setup();
    hub.start(id, AB);
    emit('1,2\n3,4\n');
    const r = await hub.readWait(id, { sinceSample: 0, maxChars: 1 });
    expect(r.samples).toHaveLength(1);
    expect(r.cursor).toBe(1);
  });

  it('covers the whole window when downsampling', async () => {
    const { hub, id, emit } = await setup();
    hub.start(id, AB);
    for (let i = 0; i < 100; i++) emit(`${i},${100 - i}\n`);
    const r = await hub.readWait(id, { sinceSample: 0, downsampleTo: 10 });
    expect(r.cursor).toBe(100);
    expect(r.samples.length).toBeLessThanOrEqual(10);
    expect(r.samples[0]?.values.a).toBe(0);
    expect(r.samples.at(-1)?.values.a).toBe(99);
  });
});

describe('retirement', () => {
  it('makes read throw SESSION_NOT_FOUND once the sweeper forgets the session', async () => {
    const { hub, id, advance, sessions, emit } = await setup();
    hub.start(id, AB);
    emit('1,2\n');
    await sessions.close(id);
    advance(11_000);
    await sessions.sweepIdle();
    expect(hub.list()).toEqual([]);
    expect(() => hub.read(id)).toThrowError(expect.objectContaining({ code: 'SESSION_NOT_FOUND' }));
  });

  it('wakes waiters and clears subscribers when the session is retired', async () => {
    const { hub, id, sessions } = await setup();
    hub.start(id, AB);
    const updates: TelemetryUpdate[] = [];
    hub.subscribe(id, (u) => updates.push(u));
    const pending = hub.readWait(id, { waitMs: 5000 });
    await tick();
    await sessions.closeAll();
    await pending;
    expect(hub.list()).toEqual([]);
    expect(updates.map((u) => u.state)).toEqual(['closed']);
  });
});

describe('a repeating cycle of labelled lines', () => {
  it('reaches a reader and a subscriber as channels, not as log lines', async () => {
    const { hub, id, emit } = await setup();
    hub.start(id);
    const updates: TelemetryUpdate[] = [];
    hub.subscribe(id, (u) => updates.push(u));
    emit('temp:21\nhum:40\ntemp:22\nhum:41\ntemp:23\nhum:42\ntemp:24\nhum:43\n');

    const read = hub.read(id);
    expect(read.parser).toBe('labelled');
    expect(read.channels).toEqual(['temp', 'hum']);
    expect(read.samples.map((s) => s.values)).toEqual([
      { temp: 21, hum: 40 },
      { temp: 22, hum: 41 },
      { temp: 23, hum: 42 },
      { temp: 24, hum: 43 },
    ]);
    expect(updates.at(-1)?.channels).toEqual(['temp', 'hum']);
  });

  it('builds no samples from a cycle already in the buffer when telemetry starts', async () => {
    const { hub, id, emit } = await setup();
    emit('temp:21\nhum:40\ntemp:22\nhum:41\ntemp:23\nhum:42\ntemp:24\n');
    hub.start(id);
    expect(hub.read(id).samples).toEqual([]);
    emit('hum:43\ntemp:25\nhum:44\n');
    expect(hub.read(id).samples.map((s) => s.values)).toEqual([
      { temp: null, hum: 43 },
      { temp: 25, hum: 44 },
    ]);
  });
});

describe('units', () => {
  const MS: TelemetryOptions = { parser: 'csv', channelNames: ['dt'] };

  it('forgets units across a reflash, because the new sketch may print none', async () => {
    const { hub, id, emit, sessions } = await setup();
    hub.start(id, MS);
    emit('12.5 ms\n');
    expect(hub.read(id).units).toEqual({ dt: 'ms' });
    await sessions.suspend(id);
    await sessions.resume(id);
    emit('7\n');
    expect(hub.read(id).units).toBeUndefined();
  });

  it('exposes units on read, retained and updates once a unit has been printed', async () => {
    const { hub, id, emit } = await setup();
    hub.start(id, MS);
    const updates: TelemetryUpdate[] = [];
    hub.subscribe(id, (u) => updates.push(u));
    emit('12.5 ms\n');
    expect(hub.read(id).units).toEqual({ dt: 'ms' });
    expect(hub.retained(id).units).toEqual({ dt: 'ms' });
    expect((await hub.readWait(id)).units).toEqual({ dt: 'ms' });
    expect(updates.at(-1)?.units).toEqual({ dt: 'ms' });
  });

  it('omits units from every result when no unit was printed', async () => {
    const { hub, id, emit } = await setup();
    hub.start(id, AB);
    const updates: TelemetryUpdate[] = [];
    hub.subscribe(id, (u) => updates.push(u));
    emit('1,2\n');
    expect(hub.read(id)).not.toHaveProperty('units');
    expect(hub.retained(id)).not.toHaveProperty('units');
    expect(await hub.readWait(id)).not.toHaveProperty('units');
    expect(updates.at(-1)).not.toHaveProperty('units');
  });

  it('has exactly the same read keys as before when no unit was printed', async () => {
    const { hub, id, emit } = await setup();
    hub.start(id, AB);
    emit('1,2\n');
    expect(Object.keys(hub.read(id)).sort()).toEqual(
      [
        'capacity',
        'channels',
        'cursor',
        'dropped',
        'parser',
        'samples',
        'sessionId',
        'state',
        'windowEndT',
        'windowStartT',
      ].sort(),
    );
  });

  it('lets the latest unit win and warns once per pipeline', async () => {
    const { hub, id, emit, warnings } = await setup();
    hub.start(id, MS);
    emit('950 ms\n1.2 s\n3 ms\n4 s\n');
    expect(hub.read(id).units).toEqual({ dt: 's' });
    expect(warnings).toHaveLength(1);
  });

  it('keeps a channel own property called __proto__ in the units map', async () => {
    const { hub, id, emit } = await setup();
    hub.start(id, { parser: 'labelled' });
    emit('__proto__:1V\n');
    const units = hub.read(id).units;
    expect(Object.hasOwn(units ?? {}, '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(units)).toBe(Object.prototype);
  });

  it('records no unit for a channel the cap rejected', async () => {
    const { hub, id, emit } = await setup();
    hub.start(id, { parser: 'labelled' });
    const full = Array.from({ length: MAX_CHANNELS }, (_, i) => `c${i}:1`).join(' ');
    emit(`${full} extra:1V\n`);
    const read = hub.read(id);
    expect(read.channels).not.toContain('extra');
    expect(read).not.toHaveProperty('units');
  });

  it('counts the units map against the budget', async () => {
    const { hub, id, emit } = await setup();
    hub.start(id, { parser: 'labelled' });
    const wide = Array.from({ length: 40 }, (_, i) => `channel_${i}:${i}mAh`).join(' ');
    for (let i = 0; i < 50; i++) emit(`${wide}\n`);
    const maxChars = 4000;
    const result = await hub.readWait(id, { sinceSample: 0, maxChars });
    expect(result.units).toBeDefined();
    expect(result.cursor).toBeLessThan(50);
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(maxChars);
  });
});
