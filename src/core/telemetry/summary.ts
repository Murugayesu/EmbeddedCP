/**
 * Per-channel statistics that stay correct over a run of millions of readings.
 *
 * A recording can hold far more samples than memory should, so the figures are
 * accumulated one reading at a time. The mean is a running mean rather than a
 * sum divided at the end: a sum of millions of large readings loses low-order
 * digits, and a long run of a steady value would drift.
 *
 * The same builder serves a saved recording and `telemetry_export`, so a report
 * quotes identical figures whichever route produced it.
 */

import type { ReportChannelSummary } from '../dashboard/report-types.js';

interface Running {
  min: number;
  max: number;
  mean: number;
  last: number;
  count: number;
}

export class ChannelSummaryBuilder {
  // A Map because a board can name a channel `__proto__`, which a plain object would swallow.
  private readonly stats = new Map<string, Running>();

  /** Null, NaN and infinities are skipped: they are not readings. */
  add(channel: string, value: number | null | undefined): void {
    if (typeof value !== 'number' || !Number.isFinite(value)) return;
    const current = this.stats.get(channel);
    if (current === undefined) {
      this.stats.set(channel, { min: value, max: value, mean: value, last: value, count: 1 });
      return;
    }
    current.count += 1;
    current.mean += (value - current.mean) / current.count;
    current.last = value;
    if (value < current.min) current.min = value;
    if (value > current.max) current.max = value;
  }

  /** A channel the sample lacks is skipped, not counted as a gap. */
  addValues(values: Record<string, number | null>): void {
    for (const channel of Object.keys(values)) {
      this.add(channel, Object.hasOwn(values, channel) ? values[channel] : undefined);
    }
  }

  /** One entry per channel in the given order, so a channel with no readings still appears. */
  build(channels: readonly string[], units?: Record<string, string>): ReportChannelSummary[] {
    return channels.map((name) => {
      const stats = this.stats.get(name);
      const entry: ReportChannelSummary = {
        name,
        min: stats?.min ?? null,
        max: stats?.max ?? null,
        mean: stats?.mean ?? null,
        last: stats?.last ?? null,
        count: stats?.count ?? 0,
      };
      if (units && Object.hasOwn(units, name) && units[name]) entry.unit = units[name];
      return entry;
    });
  }
}
