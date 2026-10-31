/**
 * Builds the data behind a saved report as records arrive, in bounded memory.
 *
 * A recording is write-only through its handle, so the report cannot be read
 * back from the file; it is accumulated instead. Up to the embed limit every
 * sample is kept exactly, nulls included. Beyond it, samples fall into buckets
 * that keep each channel's minimum and maximum, and when there are too many
 * buckets adjacent pairs merge and the bucket size doubles. A one-sample spike
 * is usually why anyone opens the report, and a mean or a stride would erase
 * it. The summary is always over every sample.
 */

import type { ReportData, ReportFacts } from '../dashboard/report-types.js';
import { REPORT_MAX_LINES, REPORT_MAX_SAMPLES } from '../dashboard/report-types.js';
import { ChannelSummaryBuilder } from './summary.js';
import type { TelemetrySample } from './types.js';

/** Everything about a run that the accumulated records do not carry. */
export interface ReportMeta {
  facts: ReportFacts;
  channels: string[];
  units: Record<string, string>;
  dropped: number;
}

/** Two points per bucket, so this many buckets keep the output within the embed limit. */
const MAX_BUCKETS = Math.floor(REPORT_MAX_SAMPLES / 2);

class Bucket {
  n = 0;
  t1: number;
  /** 0 channel absent, 1 only null readings, 2 has numbers. */
  seen = new Uint8Array(0);
  /** Per channel: min, max, ordinal of the min, ordinal of the max. */
  stats = new Float64Array(0);

  constructor(readonly t0: number) {
    this.t1 = t0;
  }

  private ensure(c: number): void {
    if (c < this.seen.length) return;
    const size = Math.max(c + 1, this.seen.length * 2, 4);
    const seen = new Uint8Array(size);
    const stats = new Float64Array(size * 4);
    seen.set(this.seen);
    stats.set(this.stats);
    this.seen = seen;
    this.stats = stats;
  }

  note(c: number, value: number | null | undefined, at: number): void {
    this.ensure(c);
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      if (this.seen[c] === 0) this.seen[c] = 1;
      return;
    }
    const o = c * 4;
    if (this.seen[c] !== 2) {
      this.seen[c] = 2;
      this.stats.set([value, value, at, at], o);
      return;
    }
    if (value < (this.stats[o] ?? value)) {
      this.stats[o] = value;
      this.stats[o + 2] = at;
    }
    if (value > (this.stats[o + 1] ?? value)) {
      this.stats[o + 1] = value;
      this.stats[o + 3] = at;
    }
  }

  absorb(other: Bucket): void {
    this.t1 = other.t1;
    this.n += other.n;
    for (let c = 0; c < other.seen.length; c++) {
      const theirs = other.seen[c] ?? 0;
      if (theirs === 0) continue;
      this.ensure(c);
      if (theirs === 1) {
        if (this.seen[c] === 0) this.seen[c] = 1;
        continue;
      }
      const o = c * 4;
      if (this.seen[c] !== 2) {
        this.seen[c] = 2;
        this.stats.set(other.stats.subarray(o, o + 4), o);
        continue;
      }
      if ((other.stats[o] ?? 0) < (this.stats[o] ?? 0)) {
        this.stats[o] = other.stats[o] ?? 0;
        this.stats[o + 2] = other.stats[o + 2] ?? 0;
      }
      if ((other.stats[o + 1] ?? 0) > (this.stats[o + 1] ?? 0)) {
        this.stats[o + 1] = other.stats[o + 1] ?? 0;
        this.stats[o + 3] = other.stats[o + 3] ?? 0;
      }
    }
  }

  /** The earlier extreme first, so the drawn line shows them in the order they happened. */
  points(names: readonly string[]): TelemetrySample[] {
    const early: Array<[string, number | null]> = [];
    const late: Array<[string, number | null]> = [];
    for (let c = 0; c < this.seen.length; c++) {
      const name = names[c];
      const state = this.seen[c] ?? 0;
      if (name === undefined || state === 0) continue;
      if (state === 1) {
        early.push([name, null]);
        late.push([name, null]);
        continue;
      }
      const o = c * 4;
      const min = this.stats[o] ?? 0;
      const max = this.stats[o + 1] ?? 0;
      const minFirst = (this.stats[o + 2] ?? 0) <= (this.stats[o + 3] ?? 0);
      early.push([name, minFirst ? min : max]);
      late.push([name, minFirst ? max : min]);
    }
    // Not plain assignment: a channel named `__proto__` must stay an own property.
    const out: TelemetrySample[] = [{ t: this.t0, values: Object.fromEntries(early) }];
    if (this.n > 1) out.push({ t: this.t1, values: Object.fromEntries(late) });
    return out;
  }
}

export class ReportAccumulator {
  private exact: TelemetrySample[] | undefined = [];
  private buckets: Bucket[] = [];
  private size = 2;
  private total = 0;
  private lines: string[] = [];
  private linesTotal = 0;
  private startedAt: number | undefined;
  private endedAt: number | undefined;
  private readonly summary = new ChannelSummaryBuilder();
  private readonly index = new Map<string, number>();
  private readonly names: string[] = [];

  addSample(t: number, values: Record<string, number | null>): void {
    this.summary.addValues(values);
    this.span(t);
    const ordinal = this.total++;
    if (this.exact) {
      this.exact.push({ t, values: { ...values } });
      if (this.exact.length > REPORT_MAX_SAMPLES) this.decimate();
      return;
    }
    this.bucketAdd(ordinal, t, values);
  }

  /** A line's time is optional: the retained buffer does not keep one. */
  addLine(text: string, t?: number): void {
    if (t !== undefined) this.span(t);
    this.lines.push(text);
    this.linesTotal += 1;
    // Trimmed in steps so a chatty run does not shift a large array per line.
    if (this.lines.length >= REPORT_MAX_LINES * 2) this.lines = this.lines.slice(-REPORT_MAX_LINES);
  }

  build(meta: ReportMeta): ReportData {
    const facts: ReportFacts = { ...meta.facts };
    if (this.startedAt !== undefined) facts.startedAt = this.startedAt;
    if (this.endedAt !== undefined) facts.endedAt = this.endedAt;
    const lines = this.lines.slice(-REPORT_MAX_LINES);
    return {
      facts,
      channels: meta.channels,
      units: meta.units,
      samples: this.exact ? this.exact : this.buckets.flatMap((b) => b.points(this.names)),
      lines,
      summary: this.summary.build(meta.channels, meta.units),
      dropped: meta.dropped,
      totalSamples: this.total,
      decimated: this.exact === undefined,
      linesOmitted: this.linesTotal - lines.length,
    };
  }

  private span(t: number): void {
    this.startedAt = this.startedAt === undefined ? t : Math.min(this.startedAt, t);
    this.endedAt = this.endedAt === undefined ? t : Math.max(this.endedAt, t);
  }

  private decimate(): void {
    const kept = this.exact ?? [];
    this.exact = undefined;
    kept.forEach((sample, i) => {
      this.bucketAdd(i, sample.t, sample.values);
    });
  }

  private bucketAdd(ordinal: number, t: number, values: Record<string, number | null>): void {
    let current = this.buckets[this.buckets.length - 1];
    if (!current || current.n >= this.size) {
      this.buckets.push(new Bucket(t));
      if (this.buckets.length > MAX_BUCKETS) this.compact();
      current = this.buckets[this.buckets.length - 1];
    }
    if (!current) return;
    current.n += 1;
    current.t1 = t;
    for (const name of Object.keys(values)) {
      const value = Object.hasOwn(values, name) ? values[name] : undefined;
      current.note(this.channelIndex(name), value, ordinal);
    }
  }

  private compact(): void {
    const merged: Bucket[] = [];
    for (let i = 0; i < this.buckets.length; i += 2) {
      const first = this.buckets[i];
      const second = this.buckets[i + 1];
      if (!first) continue;
      if (second) first.absorb(second);
      merged.push(first);
    }
    this.buckets = merged;
    this.size *= 2;
  }

  private channelIndex(name: string): number {
    const known = this.index.get(name);
    if (known !== undefined) return known;
    this.index.set(name, this.names.length);
    this.names.push(name);
    return this.names.length - 1;
  }
}

export interface BufferReportInput extends ReportMeta {
  samples: readonly TelemetrySample[];
  lines: readonly string[];
}

/** For `telemetry_export`: the retained window is small, but the same limits apply. */
export function reportFromBuffer(input: BufferReportInput): ReportData {
  const acc = new ReportAccumulator();
  for (const sample of input.samples) acc.addSample(sample.t, sample.values);
  for (const line of input.lines) acc.addLine(line);
  return acc.build(input);
}
