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
 *
 * The limits count readings as well as rows, because this memory is held once per
 * recording and a row of 64 channels is not the size of a row of three.
 */

import type { ReportData, ReportFacts } from '../dashboard/report-types.js';
import {
  REPORT_CELL_BUDGET,
  REPORT_MAX_LINE_CHARS,
  REPORT_MAX_LINES,
  REPORT_MAX_SAMPLES,
} from '../dashboard/report-types.js';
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
const MOST_BUCKETS = Math.floor(REPORT_MAX_SAMPLES / 2);

/** Four numbers per channel per bucket, so a wider run affords fewer buckets. */
function bucketLimit(channels: number): number {
  return Math.min(MOST_BUCKETS, Math.floor(REPORT_CELL_BUDGET / (Math.max(1, channels) * 4)));
}

/** Compacts this many dropped lines at once, so a chatty run does not shift an array per line. */
const LINE_COMPACT_AT = 4096;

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
      this.stats[o] = value;
      this.stats[o + 1] = value;
      this.stats[o + 2] = at;
      this.stats[o + 3] = at;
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
  /** The oldest line still kept: lines before it are dropped, awaiting a compact. */
  private lineHead = 0;
  private lineChars = 0;
  private linesTotal = 0;
  private startedAt: number | undefined;
  private endedAt: number | undefined;
  private readonly summary = new ChannelSummaryBuilder();
  private readonly index = new Map<string, number>();
  private readonly names: string[] = [];

  addSample(t: number, values: Record<string, number | null>): void {
    this.span(t);
    const ordinal = this.total++;
    const keys = Object.keys(values);
    for (const name of keys) {
      this.summary.add(name, values[name]);
    }
    if (this.exact) {
      for (const name of keys) this.channelIndex(name);
      this.exact.push({ t, values: { ...values } });
      const held = this.exact.length;
      if (held > REPORT_MAX_SAMPLES || held * this.names.length > REPORT_CELL_BUDGET) {
        this.decimate();
      }
      return;
    }
    this.bucketAdd(ordinal, t, values, keys);
  }

  get samples(): number {
    return this.total;
  }

  get lineCount(): number {
    return this.linesTotal;
  }

  /** A line's time is optional: the retained buffer does not keep one. */
  addLine(text: string, t?: number): void {
    if (t !== undefined) this.span(t);
    this.lines.push(text);
    this.lineChars += text.length;
    this.linesTotal += 1;
    while (
      this.lineChars > REPORT_MAX_LINE_CHARS ||
      this.lines.length - this.lineHead > REPORT_MAX_LINES
    ) {
      this.lineChars -= this.lines[this.lineHead]?.length ?? 0;
      this.lineHead += 1;
    }
    if (this.lineHead >= LINE_COMPACT_AT) {
      this.lines = this.lines.slice(this.lineHead);
      this.lineHead = 0;
    }
  }

  build(meta: ReportMeta): ReportData {
    const facts: ReportFacts = { ...meta.facts };
    if (this.startedAt !== undefined) facts.startedAt = this.startedAt;
    if (this.endedAt !== undefined) facts.endedAt = this.endedAt;
    const lines = this.lines.slice(this.lineHead);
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
      this.bucketAdd(i, sample.t, sample.values, Object.keys(sample.values));
    });
  }

  private bucketAdd(
    ordinal: number,
    t: number,
    values: Record<string, number | null>,
    keys: readonly string[],
  ): void {
    let current = this.buckets[this.buckets.length - 1];
    if (!current || current.n >= this.size) {
      current = new Bucket(t);
      this.buckets.push(current);
    }
    current.n += 1;
    current.t1 = t;
    for (const name of keys) {
      current.note(this.channelIndex(name), values[name], ordinal);
    }
    // After the values, and a loop: a channel appearing late lowers the limit for
    // every bucket already held, and one compaction may not reach the new limit.
    while (this.buckets.length > bucketLimit(this.names.length)) this.compact();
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
