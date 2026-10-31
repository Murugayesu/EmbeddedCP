import { describe, expect, it } from 'vitest';
import { RecordBuffer } from '../../../../src/core/telemetry/record-buffer.js';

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
