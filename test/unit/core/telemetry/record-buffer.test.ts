import { describe, expect, it, vi } from 'vitest';
import {
  lineBudgetFor,
  MAX_RETAINED_LINE_BYTES,
  RecordBuffer,
} from '../../../../src/core/telemetry/record-buffer.js';
import type { TelemetrySample } from '../../../../src/core/telemetry/types.js';

const s = (n: number) => ({ t: n, values: { v: n } });
const fill = (b: RecordBuffer, n: number) => {
  for (let i = 0; i < n; i++) b.pushSample(s(b.cursor));
};

describe('RecordBuffer', () => {
  it('returns everything pushed before the buffer is full', () => {
    const b = new RecordBuffer(5);
    fill(b, 3);
    const r = b.read();
    expect(r.samples.map((x) => x.t)).toEqual([0, 1, 2]);
    expect(r).toMatchObject({ from: 0, cursor: 3, dropped: 0 });
    expect(b.length).toBe(3);
  });

  it('keeps the newest records in order after wrapping', () => {
    const b = new RecordBuffer(3);
    fill(b, 7);
    expect(b.read().samples.map((x) => x.t)).toEqual([4, 5, 6]);
    expect(b.oldest).toBe(4);
    expect(b.evicted).toBe(4);
    expect(b.length).toBe(3);
  });

  it('keeps the cursor absolute past capacity', () => {
    const b = new RecordBuffer(2);
    fill(b, 100);
    expect(b.cursor).toBe(100);
    expect(b.read().cursor).toBe(100);
  });

  it('keeps mixed records in arrival order and splits them by kind', () => {
    const b = new RecordBuffer(10);
    b.pushSample(s(0));
    b.pushLine('a');
    b.pushLine('b');
    b.pushSample(s(3));
    const r = b.read();
    expect(r.samples.map((x) => x.t)).toEqual([0, 3]);
    expect(r.lines).toEqual(['a', 'b']);
    expect(r.cursor).toBe(4);
    expect(b.at(1)).toEqual({ kind: 'line', line: 'a' });
    expect(b.at(3)).toEqual({ kind: 'sample', sample: s(3) });
  });

  it('partitions both kinds across consecutive reads with no repeat or gap', () => {
    const b = new RecordBuffer(1000);
    const samples: number[] = [];
    const lines: string[] = [];
    let cursor = 0;
    for (let round = 0; round < 20; round++) {
      for (let i = 0; i < 4; i++) {
        if ((b.cursor + i) % 3 === 0) b.pushLine(`l${b.cursor}`);
        else b.pushSample(s(b.cursor));
      }
      const r = b.read(cursor, 3);
      samples.push(...r.samples.map((x) => x.t));
      lines.push(...r.lines);
      expect(r.from).toBe(cursor);
      cursor = r.cursor;
    }
    const rest = b.read(cursor);
    samples.push(...rest.samples.map((x) => x.t));
    lines.push(...rest.lines);
    const all = [...samples, ...lines.map((l) => Number(l.slice(1)))].sort((x, y) => x - y);
    expect(all).toEqual([...Array(b.cursor).keys()]);
  });

  it('advances the cursor for a stream of only lines', () => {
    const b = new RecordBuffer(10);
    b.pushLine('boot');
    b.pushLine('ready');
    const r = b.read();
    expect(r).toMatchObject({ samples: [], lines: ['boot', 'ready'], cursor: 2 });
    expect(b.read(2)).toMatchObject({ lines: [], cursor: 2 });
  });

  it('counts max in records, not samples', () => {
    const b = new RecordBuffer(10);
    b.pushLine('a');
    b.pushLine('b');
    b.pushSample(s(2));
    const r = b.read(0, 2);
    expect(r).toMatchObject({ samples: [], lines: ['a', 'b'], cursor: 2 });
  });

  it('reports the exact number of records a slow reader missed', () => {
    const b = new RecordBuffer(4);
    fill(b, 10);
    const r = b.read(2);
    expect(r.dropped).toBe(4);
    expect(r.from).toBe(6);
    expect(r.samples.map((x) => x.t)).toEqual([6, 7, 8, 9]);
  });

  it('yields an empty slice at the end for a future cursor', () => {
    const b = new RecordBuffer(4);
    fill(b, 3);
    expect(b.read(99)).toEqual({ samples: [], lines: [], from: 3, cursor: 3, dropped: 0 });
  });

  it('does not let one reader disturb another', () => {
    const b = new RecordBuffer(10);
    fill(b, 6);
    const a = b.read(4);
    const c = b.read(1, 2);
    expect(a.samples.map((x) => x.t)).toEqual([4, 5]);
    expect(c.samples.map((x) => x.t)).toEqual([1, 2]);
    expect(b.read(4)).toEqual(a);
  });

  it('works with capacity 1', () => {
    const b = new RecordBuffer(1);
    fill(b, 3);
    expect(b.read().samples).toEqual([s(2)]);
    expect(b.read(0).dropped).toBe(2);
  });

  it('floors fractional cursors, treats negatives as 0 and clamps max', () => {
    const b = new RecordBuffer(10);
    fill(b, 5);
    expect(b.read(1.9, 1).samples.map((x) => x.t)).toEqual([1]);
    expect(b.read(-5).from).toBe(0);
    expect(b.read(0, -3).samples).toEqual([]);
    expect(b.read(0, 2.9).samples).toHaveLength(2);
  });

  it('returns undefined from at() outside the retained window', () => {
    const b = new RecordBuffer(3);
    fill(b, 6);
    expect(b.at(2)).toBeUndefined();
    expect(b.at(3)).toEqual({ kind: 'sample', sample: s(3) });
    expect(b.at(6)).toBeUndefined();
    expect(b.at(-1)).toBeUndefined();
  });

  it('evicts oldest records when retained line characters exceed the bound', () => {
    const b = new RecordBuffer(100, 10);
    b.pushLine('aaaa');
    b.pushSample(s(1));
    b.pushLine('bbbb');
    b.pushLine('cccc');
    expect(b.oldest).toBe(1);
    expect(b.read(0)).toMatchObject({ dropped: 1, from: 1, lines: ['bbbb', 'cccc'], cursor: 4 });
    b.pushLine('dddd');
    expect(b.oldest).toBe(3);
    expect(b.read(0)).toMatchObject({ dropped: 3, lines: ['cccc', 'dddd'], samples: [] });
    expect(b.length).toBe(2);
  });

  it('survives a single line longer than the character bound', () => {
    const b = new RecordBuffer(100, 10);
    b.pushSample(s(0));
    b.pushLine('x'.repeat(50));
    expect(b.cursor).toBe(2);
    expect(b.oldest).toBe(2);
    expect(b.length).toBe(0);
    expect(b.read(0)).toEqual({ samples: [], lines: [], from: 2, cursor: 2, dropped: 2 });
    b.pushLine('ok');
    expect(b.read(2).lines).toEqual(['ok']);
  });
});

describe('columnar storage', () => {
  it('keeps null, zero, negatives and an absent channel apart', () => {
    const b = new RecordBuffer(10);
    b.pushSample({ t: 1, values: { a: 0, b: null, c: -2.5 } });
    b.pushSample({ t: 2, values: { b: 7 } });
    expect(b.read().samples).toEqual([
      { t: 1, values: { a: 0, b: null, c: -2.5 } },
      { t: 2, values: { b: 7 } },
    ]);
  });

  it('stores a non-finite value as null, as the wire contract says', () => {
    const b = new RecordBuffer(10);
    b.pushSample({ t: 1, values: { a: Number.NaN, b: Number.POSITIVE_INFINITY } });
    expect(b.read().samples[0]?.values).toEqual({ a: null, b: null });
  });

  it('does not let an evicted record show through the one replacing it', () => {
    const b = new RecordBuffer(2);
    b.pushSample({ t: 1, values: { old: 1 } });
    b.pushLine('text', 2);
    b.pushSample({ t: 3, values: { fresh: 3 } });
    b.pushSample({ t: 4, values: { fresh: 4 } });
    expect(b.read().samples).toEqual([
      { t: 3, values: { fresh: 3 } },
      { t: 4, values: { fresh: 4 } },
    ]);
    expect(b.at(2)).toEqual({ kind: 'sample', sample: { t: 3, values: { fresh: 3 } } });
    expect(b.lineAt(2)).toBeUndefined();
  });

  it('keeps a `__proto__` channel as an own property', () => {
    const b = new RecordBuffer(4);
    b.pushSample({ t: 1, values: Object.fromEntries([['__proto__', 5]]) });
    const values = b.read().samples[0]?.values ?? {};
    expect(Object.hasOwn(values, '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(values)).toBe(Object.prototype);
  });

  it.each([1, 3, 4095, 4096, 4097, 9000])(
    'behaves like a plain list at capacity %i, through wraps and reads',
    (capacity) => {
      // A small fixed generator, so a failure repeats exactly.
      let seed = 12345;
      const next = (limit: number) => {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff;
        return seed % limit;
      };
      type Row = { sample: TelemetrySample } | { line: string };
      const model: Row[] = [];
      const b = new RecordBuffer(capacity, Number.MAX_SAFE_INTEGER);
      const check = (since: number) => {
        const slice = b.read(since, capacity);
        const oldest = Math.max(0, model.length - capacity);
        const from = Math.max(since, oldest);
        const rows = model.slice(from, from + capacity);
        expect(slice.from).toBe(from);
        expect(slice.dropped).toBe(Math.max(0, oldest - since));
        expect(slice.samples).toEqual(rows.flatMap((r) => ('sample' in r ? [r.sample] : [])));
        expect(slice.lines).toEqual(rows.flatMap((r) => ('line' in r ? [r.line] : [])));
      };
      for (let i = 0; i < 3 * capacity + 50; i++) {
        if (next(5) === 0) {
          b.pushLine(`line ${i}`, i);
          model.push({ line: `line ${i}` });
        } else {
          const values: Record<string, number | null> = {};
          if (next(2)) values.a = i;
          if (next(3)) values.b = next(4) === 0 ? null : -i;
          if (next(9) === 0) values[`rare${next(5)}`] = i * 0.5;
          const sample = { t: i, values };
          b.pushSample(sample);
          model.push({ sample });
        }
        if (i % Math.max(1, Math.floor(capacity / 3)) === 0) check(next(model.length));
      }
      check(0);
      expect(b.cursor).toBe(model.length);
    },
  );

  it('allocates as records arrive, so an unused capacity costs nothing', () => {
    const before = process.memoryUsage().arrayBuffers;
    const held = Array.from({ length: 20 }, () => new RecordBuffer(1_000_000));
    for (const b of held) b.pushSample({ t: 1, values: { a: 1 } });
    const grown = process.memoryUsage().arrayBuffers - before;
    // Twenty full buffers of one channel would be 320 MB.
    expect(grown).toBeLessThan(16 * 1024 * 1024);
    expect(held).toHaveLength(20);
  });

  it('builds only the records a read returns', () => {
    const b = new RecordBuffer(20_000);
    fill(b, 20_000);
    const at = vi.spyOn(b, 'at');
    expect(b.read(19_990, 4).samples).toHaveLength(4);
    expect(at).toHaveBeenCalledTimes(4);
  });

  it('answers range, time and kind without building anything', () => {
    const b = new RecordBuffer(100);
    fill(b, 3);
    b.pushLine('note', 77);
    const at = vi.spyOn(b, 'at');
    expect(b.range(1, 2)).toEqual({ from: 1, cursor: 3, dropped: 0 });
    expect(b.timeAt(1)).toBe(1);
    expect(b.isSampleAt(1)).toBe(true);
    expect(b.isSampleAt(3)).toBe(false);
    expect(b.oldestT).toBe(0);
    expect(b.newestT).toBe(77);
    expect(at).not.toHaveBeenCalled();
  });

  it('reports no time for a line pushed without one, or an empty window', () => {
    const b = new RecordBuffer(4);
    expect(b.oldestT).toBeUndefined();
    b.pushLine('no time');
    expect(b.newestT).toBeUndefined();
  });
});

describe('the line budget', () => {
  it('scales with capacity up to 64 MiB', () => {
    expect(lineBudgetFor(10_000)).toBe(1_280_000);
    expect(lineBudgetFor(100_000)).toBe(12_800_000);
    expect(lineBudgetFor(1_000_000)).toBe(MAX_RETAINED_LINE_BYTES);
    expect(MAX_RETAINED_LINE_BYTES).toBe(64 * 1024 * 1024);
  });

  it('applies by default, so a chatty board evicts at the scaled budget', () => {
    const b = new RecordBuffer(100);
    for (let i = 0; i < 100; i++) b.pushLine('x'.repeat(1000));
    expect(b.length).toBe(12);
    expect(b.oldest).toBe(88);
  });

  it('counts bytes, not characters', () => {
    const b = new RecordBuffer(100, 10);
    b.pushLine('é'.repeat(4));
    b.pushLine('é'.repeat(2));
    expect(b.read().lines).toEqual(['é'.repeat(2)]);
  });
});

describe('clear', () => {
  it('frees everything, keeps the cursor, and reports the loss to a reader', () => {
    const b = new RecordBuffer(10);
    fill(b, 4);
    b.pushLine('note');
    b.clear();
    expect(b.length).toBe(0);
    expect(b.cursor).toBe(5);
    expect(b.read(0)).toMatchObject({ samples: [], lines: [], from: 5, cursor: 5, dropped: 5 });
    expect(b.oldestT).toBeUndefined();
  });

  it('carries on from the same cursor, with the line budget emptied too', () => {
    const b = new RecordBuffer(100, 10);
    b.pushLine('123456789');
    b.clear();
    b.pushLine('123456789');
    expect(b.read().lines).toEqual(['123456789']);
    b.pushSample(s(1));
    expect(b.cursor).toBe(3);
  });
});

describe('resized', () => {
  /** What a resize must hold: the newest records that fit, read one by one. */
  const expectedAfter = (b: RecordBuffer, capacity: number) => {
    const first = Math.max(b.oldest, b.cursor - capacity);
    return Array.from({ length: b.cursor - first }, (_, i) => b.at(first + i));
  };

  it.each([
    [10, 4],
    [5000, 4096],
    [5000, 4097],
    [9000, 13_000],
    [4096, 8192],
    [13_000, 5000],
    [1, 3],
    [3, 1],
  ])('copies a wrapped buffer of %i into %i exactly', (from, to) => {
    const b = new RecordBuffer(from, Number.MAX_SAFE_INTEGER);
    for (let i = 0; i < from + 37; i++) {
      if (i % 7 === 3) b.pushLine(`line ${i}`, i);
      else b.pushSample({ t: i, values: i % 2 ? { a: i } : { a: null, b: -i } });
    }
    const expected = expectedAfter(b, to);
    const next = b.resized(to);
    expect(next.oldest).toBe(b.cursor - expected.length);
    expect(next.cursor).toBe(b.cursor);
    expect(expected.map((_, i) => next.at(next.oldest + i))).toEqual(expected);
    expect(next.timeAt(next.cursor - 1)).toBe(b.timeAt(b.cursor - 1));
  });

  it('keeps working after the copy, with channels and slots intact', () => {
    const b = new RecordBuffer(5000);
    for (let i = 0; i < 6000; i++) b.pushSample({ t: i, values: { a: i } });
    const next = b.resized(4500);
    for (let i = 0; i < 6000; i++) next.pushSample({ t: i, values: { fresh: i } });
    expect(next.read().samples[0]).toEqual({ t: 1500, values: { fresh: 1500 } });
    expect(next.length).toBe(4500);
  });

  it('applies the smaller line budget of the new capacity', () => {
    const b = new RecordBuffer(100);
    for (let i = 0; i < 10; i++) b.pushLine('x'.repeat(1000), i);
    const next = b.resized(10);
    // 10 x 128 bytes holds one 1000-byte line, and the newest stays.
    expect(next.length).toBe(1);
    expect(next.read().lines).toHaveLength(1);
    expect(next.cursor).toBe(10);
  });

  it('builds no records, and copies a full million of 8 channels well inside a second', () => {
    const b = new RecordBuffer(1_000_000);
    const values = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`ch${i}`, i * 0.5]));
    for (let i = 0; i < 1_000_000; i++) b.pushSample({ t: i, values });

    const at = vi.spyOn(b, 'at');
    const started = performance.now();
    const next = b.resized(999_983);
    const elapsed = performance.now() - started;

    expect(at).not.toHaveBeenCalled();
    // macOS Intel runners measure this copy at ~1.1 s under load (run #24,
    // 2026-12-21); every other platform keeps the one-second bound. A real
    // regression in the copy path lands in seconds, not milliseconds.
    const budgetMs = process.platform === 'darwin' && process.arch === 'x64' ? 2500 : 1000;
    expect(elapsed).toBeLessThan(budgetMs);
    expect(next.read(999_999).samples).toEqual([{ t: 999_999, values }]);
  }, 30_000);

  it('keeps every record and cursor when it grows', () => {
    const b = new RecordBuffer(5);
    fill(b, 7);
    b.pushLine('note', 70);
    const grown = b.resized(100);
    expect(grown.capacity).toBe(100);
    expect(grown.oldest).toBe(3);
    expect(grown.cursor).toBe(8);
    expect(grown.read(3)).toMatchObject({
      samples: b.read(3).samples,
      lines: ['note'],
      dropped: 0,
    });
    expect(grown.newestT).toBe(70);
  });

  it('keeps the newest when it shrinks, and counts the rest as evicted', () => {
    const b = new RecordBuffer(10);
    fill(b, 6);
    const small = b.resized(2);
    expect(small.read(0)).toMatchObject({ from: 4, cursor: 6, dropped: 4 });
    expect(small.read().samples.map((x) => x.t)).toEqual([4, 5]);
    small.pushSample(s(6));
    expect(small.read().samples.map((x) => x.t)).toEqual([5, 6]);
  });
});
