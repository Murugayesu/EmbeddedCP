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
  return downsampleRange(samples.length, target, (i) => samples[i]);
}

/**
 * The same reduction over `count` positions read one at a time.
 *
 * A position may hold no sample. Reading this way means a window of a million
 * records is walked in constant memory, where an array of them would cost hundreds
 * of megabytes for as long as the read took.
 */
export function downsampleRange(
  count: number,
  target: number,
  at: (index: number) => TelemetrySample | undefined,
): TelemetrySample[] {
  const limit = Math.max(2, Number.isNaN(target) ? 2 : Math.floor(target));
  const out: TelemetrySample[] = [];
  if (count <= limit) {
    for (let i = 0; i < count; i++) {
      const sample = at(i);
      if (sample) out.push({ t: sample.t, values: { ...sample.values } });
    }
    return out;
  }
  const buckets = Math.floor(limit / 2);
  for (let i = 0; i < buckets; i++) {
    const start = Math.floor((i * count) / buckets);
    const stop = Math.floor(((i + 1) * count) / buckets);
    out.push(...bucketPoints(at, start, stop));
  }
  return out;
}

function bucketPoints(
  at: (index: number) => TelemetrySample | undefined,
  start: number,
  stop: number,
): TelemetrySample[] {
  // A Map keeps `__proto__` an ordinary key while accumulating.
  const seen = new Map<string, Extremes | null>();
  let first: TelemetrySample | undefined;
  let lastT = 0;
  let held = 0;
  for (let i = start; i < stop; i++) {
    const sample = at(i);
    if (sample === undefined) continue;
    first ??= sample;
    lastT = sample.t;
    held++;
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

  if (!first) return [];
  if (held === 1) return [{ t: first.t, values: { ...first.values } }];
  const firstT = first.t;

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
