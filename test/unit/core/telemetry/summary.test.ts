/**
 * The per-channel statistics behind every saved report.
 *
 * A recording can be millions of readings, so the guarantees that matter are
 * numerical stability and that nothing a board prints can corrupt the figures.
 */

import { describe, expect, it } from 'vitest';
import { ChannelSummaryBuilder } from '../../../../src/core/telemetry/summary.js';

describe('ChannelSummaryBuilder', () => {
  it('reports min, max, mean, last and count over the readings it was given', () => {
    const b = new ChannelSummaryBuilder();
    for (const v of [3, -1, 10, 4]) b.add('a', v);
    expect(b.build(['a'])).toEqual([{ name: 'a', min: -1, max: 10, mean: 4, last: 4, count: 4 }]);
  });

  it('skips null, NaN, infinities and absent channels instead of counting them', () => {
    const b = new ChannelSummaryBuilder();
    b.addValues({ a: 1, b: null });
    b.addValues({ a: Number.NaN });
    b.addValues({ a: Number.POSITIVE_INFINITY, b: 7 });
    b.addValues({ a: 3 });
    const [a, bb, c] = b.build(['a', 'b', 'c']);
    expect(a).toMatchObject({ min: 1, max: 3, mean: 2, last: 3, count: 2 });
    expect(bb).toMatchObject({ min: 7, count: 1 });
    expect(c).toEqual({ name: 'c', min: null, max: null, mean: null, last: null, count: 0 });
  });

  it('keeps a steady value exactly steady over a million readings', () => {
    // A sum divided at the end drifts here; a running mean does not.
    const b = new ChannelSummaryBuilder();
    for (let i = 0; i < 1_000_000; i++) b.add('v', 0.1);
    expect(b.build(['v'])[0]?.mean).toBe(0.1);
  });

  it('stays accurate around a large offset', () => {
    const b = new ChannelSummaryBuilder();
    for (let i = 0; i < 100_000; i++) b.add('v', 1e9 + (i % 2));
    const mean = b.build(['v'])[0]?.mean ?? Number.NaN;
    expect(Math.abs(mean - (1e9 + 0.5))).toBeLessThan(1e-3);
  });

  it('treats a channel named __proto__ as an ordinary channel', () => {
    const b = new ChannelSummaryBuilder();
    b.addValues(Object.fromEntries([['__proto__', 5]]));
    b.add('constructor', 2);
    const rows = b.build(['__proto__', 'constructor', 'toString']);
    expect(rows.map((r) => [r.name, r.count])).toEqual([
      ['__proto__', 1],
      ['constructor', 1],
      ['toString', 0],
    ]);
  });

  it('attaches a unit only when one was printed', () => {
    const b = new ChannelSummaryBuilder();
    b.add('t', 1);
    b.add('h', 2);
    const rows = b.build(['t', 'h'], { t: 'C' });
    expect(rows[0]?.unit).toBe('C');
    expect(rows[1]).not.toHaveProperty('unit');
  });
});
