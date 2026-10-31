import { describe, expect, it } from 'vitest';
import { downsample, downsampleRange } from '../../../../src/core/telemetry/downsample.js';
import type { TelemetrySample } from '../../../../src/core/telemetry/types.js';

const mk = (n: number, f: (i: number) => Record<string, number | null>): TelemetrySample[] =>
  Array.from({ length: n }, (_, i) => ({ t: 1000 + i, values: f(i) }));

const column = (out: TelemetrySample[], k: string) => out.map((p) => p.values[k]);

describe('downsample', () => {
  it('returns short input unchanged', () => {
    const input = mk(5, (i) => ({ a: i }));
    expect(downsample(input, 5)).toEqual(input);
    expect(downsample(input, 50)).toEqual(input);
  });

  it('keeps a one-sample spike and dip in every channel', () => {
    const input = mk(1000, (i) => ({
      a: i === 437 ? 999 : 1,
      b: i === 612 ? -999 : 1,
    }));
    const out = downsample(input, 20);
    expect(column(out, 'a')).toContain(999);
    expect(column(out, 'b')).toContain(-999);
  });

  it('preserves extremes of two channels that occur in different samples', () => {
    const input = mk(10, (i) => ({ a: i === 1 ? 50 : 0, b: i === 8 ? 70 : 0 }));
    const out = downsample(input, 2);
    expect(out).toHaveLength(2);
    expect(Math.max(...(column(out, 'a') as number[]))).toBe(50);
    expect(Math.max(...(column(out, 'b') as number[]))).toBe(70);
  });

  it('puts the minimum first when it occurred before the maximum', () => {
    const out = downsample(
      mk(6, (i) => ({ a: [3, 1, 2, 5, 4, 4][i] ?? 0 })),
      2,
    );
    expect(column(out, 'a')).toEqual([1, 5]);
  });

  it('puts the maximum first when it occurred before the minimum', () => {
    const out = downsample(
      mk(6, (i) => ({ a: [3, 9, 2, 1, 4, 4][i] ?? 0 })),
      2,
    );
    expect(column(out, 'a')).toEqual([9, 1]);
  });

  it('stamps the two points with the first and last time of the bucket', () => {
    const out = downsample(
      mk(6, (i) => ({ a: i })),
      2,
    );
    expect(out.map((p) => p.t)).toEqual([1000, 1005]);
  });

  it('ignores nulls and absent keys when finding extremes', () => {
    const input: TelemetrySample[] = [
      { t: 1, values: { a: null, b: 4 } },
      { t: 2, values: { a: 2 } },
      { t: 3, values: { a: null, b: 9 } },
      { t: 4, values: { a: 8 } },
    ];
    const out = downsample(input, 2);
    expect(out[0]?.values).toEqual({ a: 2, b: 4 });
    expect(out[1]?.values).toEqual({ a: 8, b: 9 });
  });

  it('emits null for an all-null channel and omits one that never appeared', () => {
    const input: TelemetrySample[] = [
      { t: 1, values: { a: null } },
      { t: 2, values: { a: null } },
      { t: 3, values: { b: 1 } },
      { t: 4, values: { b: 2 } },
    ];
    const out = downsample(input, 2);
    expect(out[0]?.values).toEqual({ a: null, b: 1 });
    expect(out[1]?.values).toEqual({ a: null, b: 2 });
    const second = downsample(
      [...input, { t: 5, values: { c: 1 } }, { t: 6, values: { c: 1 } }],
      4,
    );
    expect(Object.hasOwn(second[0]?.values ?? {}, 'c')).toBe(false);
  });

  it('never exceeds the target and keeps time non-decreasing', () => {
    for (const n of [3, 7, 10, 99, 1000]) {
      const input = mk(n, (i) => ({ a: Math.sin(i) }));
      for (const target of [-4, 0, 1, 2, 3, 4, 5, 7, 11, 100]) {
        const out = downsample(input, target);
        if (n > Math.max(2, target)) expect(out.length).toBeLessThanOrEqual(Math.max(2, target));
        for (let i = 1; i < out.length; i++) {
          expect(out[i]?.t ?? 0).toBeGreaterThanOrEqual(out[i - 1]?.t ?? 0);
        }
      }
    }
  });

  it('emits a single-sample bucket as that sample', () => {
    const input = mk(5, (i) => ({ a: i }));
    const out = downsample(input, 4);
    expect(out.length).toBeLessThanOrEqual(4);
    expect(out.every((p) => typeof p.values.a === 'number')).toBe(true);
  });

  it('treats __proto__ and constructor as ordinary channels', () => {
    const input = mk(10, (i) => {
      const values = JSON.parse(`{"__proto__": ${i}, "constructor": ${10 - i}}`) as Record<
        string,
        number
      >;
      return values;
    });
    const out = downsample(input, 2);
    const first = out[0]?.values ?? {};
    expect(Object.hasOwn(first, '__proto__')).toBe(true);
    expect(Object.getOwnPropertyDescriptor(first, '__proto__')?.value).toBe(0);
    expect(Object.getOwnPropertyDescriptor(out[1]?.values ?? {}, '__proto__')?.value).toBe(9);
    expect(first.constructor).toBe(10);
    expect(Object.getPrototypeOf(first)).toBe(Object.prototype);
  });
});

describe('downsampleRange', () => {
  const series = Array.from({ length: 500 }, (_, i) => ({
    t: i,
    values: { a: i === 250 ? 1000 : i % 3 },
  }));

  it('matches downsample over an array', () => {
    expect(downsampleRange(series.length, 20, (i) => series[i])).toEqual(downsample(series, 20));
  });

  it('keeps extremes when some positions hold text rather than samples', () => {
    const points = downsampleRange(1000, 20, (i) => (i % 2 === 0 ? series[i / 2] : undefined));
    expect(points.length).toBeLessThanOrEqual(20);
    expect(Math.max(...points.map((p) => p.values.a ?? 0))).toBe(1000);
  });

  it('returns nothing for a range of only text', () => {
    expect(downsampleRange(100, 10, () => undefined)).toEqual([]);
  });

  it('keeps a lone sample in a bucket as it is', () => {
    const points = downsampleRange(100, 10, (i) => (i === 50 ? series[0] : undefined));
    expect(points).toEqual([series[0]]);
  });

  it('holds no more than one sample at a time, however long the range', () => {
    let reads = 0;
    downsampleRange(100_000, 10, (i) => {
      reads++;
      return { t: i, values: { a: i } };
    });
    expect(reads).toBe(100_000);
  });
});
