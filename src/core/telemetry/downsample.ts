/**
 * Reduces a window of samples to a plotting budget without losing spikes.
 *
 * Averaging or striding would smooth away a one-sample spike, and a spike is
 * usually why someone is looking at the graph. Each bucket therefore keeps
 * every channel's minimum and maximum, ordered as they occurred in time.
 *
 * The output points are synthetic: different channels' extremes may come from
 * different source samples, so a point's values never co-occurred on the board
 * unless its bucket held a single sample. Each value is a real observation.
 */

import type { TelemetrySample } from './types.js';

interface Extremes {
  min: number;
  minAt: number;
  max: number;
  maxAt: number;
}

export function downsample(samples: readonly TelemetrySample[], target: number): TelemetrySample[] {
  const limit = Math.max(2, Number.isNaN(target) ? 2 : Math.floor(target));
  const total = samples.length;
  if (total <= limit) return samples.map((s) => ({ t: s.t, values: { ...s.values } }));

  const buckets = Math.floor(limit / 2);
  const out: TelemetrySample[] = [];
  for (let i = 0; i < buckets; i++) {
    const start = Math.floor((i * total) / buckets);
    const stop = Math.floor(((i + 1) * total) / buckets);
    const first = samples[start];
    const last = samples[stop - 1];
    if (first === undefined || last === undefined) continue;
    if (stop - start === 1) {
      out.push({ t: first.t, values: { ...first.values } });
      continue;
    }
    out.push(...bucketPoints(samples, start, stop, first.t, last.t));
  }
  return out;
}

function bucketPoints(
  samples: readonly TelemetrySample[],
  start: number,
  stop: number,
  firstT: number,
  lastT: number,
): [TelemetrySample, TelemetrySample] {
  // A Map keeps `__proto__` an ordinary key while accumulating.
  const seen = new Map<string, Extremes | null>();
  for (let i = start; i < stop; i++) {
    const sample = samples[i];
    if (sample === undefined) continue;
    for (const key of Object.keys(sample.values)) {
      const value = Object.hasOwn(sample.values, key) ? sample.values[key] : undefined;
      if (!seen.has(key)) seen.set(key, null);
      if (typeof value !== 'number') continue;
      const current = seen.get(key);
      if (current === null || current === undefined) {
        seen.set(key, { min: value, minAt: i, max: value, maxAt: i });
        continue;
      }
      if (value < current.min) {
        current.min = value;
        current.minAt = i;
      }
      if (value > current.max) {
        current.max = value;
        current.maxAt = i;
      }
    }
  }

  const a: Array<[string, number | null]> = [];
  const b: Array<[string, number | null]> = [];
  for (const [key, ex] of seen) {
    if (ex === null) {
      a.push([key, null]);
      b.push([key, null]);
    } else if (ex.minAt <= ex.maxAt) {
      a.push([key, ex.min]);
      b.push([key, ex.max]);
    } else {
      a.push([key, ex.max]);
      b.push([key, ex.min]);
    }
  }
  return [
    { t: firstT, values: Object.fromEntries(a) },
    { t: lastT, values: Object.fromEntries(b) },
  ];
}
