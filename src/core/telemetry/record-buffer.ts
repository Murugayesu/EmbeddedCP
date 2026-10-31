/**
 * The retained window of telemetry records, and how a cursor reads from it.
 *
 * A record is one sample or one non-numeric line, in arrival order, sharing one
 * absolute cursor that never resets. A board that prints only text still moves
 * the cursor, and a reader holding cursor N gets exactly "everything since N"
 * over both kinds, with no overlap and no gap. Loss to the bounded window is
 * reported as a drop count of records, never silently skipped. Reads have no
 * side effects, so several readers can share one buffer.
 *
 * Eviction is by record count and also by retained line characters: a line can
 * be kilobytes long, so a count bound alone would let 10k lines pin tens of
 * megabytes per session.
 */

import type { TelemetrySample } from './types.js';

export const DEFAULT_RECORD_CAPACITY = 10_000;
export const MAX_RETAINED_LINE_CHARS = 1024 * 1024;

export type TelemetryRecord =
  | { kind: 'sample'; sample: TelemetrySample }
  | { kind: 'line'; line: string };

export interface RecordSlice {
  samples: TelemetrySample[];
  lines: string[];
  /** Absolute cursor of the first record covered. */
  from: number;
  /** `from` plus the records walked: hand this back as the next `since`. */
  cursor: number;
  /** Records overwritten between the requested cursor and `from`. */
  dropped: number;
}

export class RecordBuffer {
  private readonly store: Array<TelemetryRecord | undefined>;
  private readonly maxLineChars: number;
  private start = 0;
  private end = 0;
  private lineChars = 0;

  constructor(
    capacity: number = DEFAULT_RECORD_CAPACITY,
    maxLineChars: number = MAX_RETAINED_LINE_CHARS,
  ) {
    const size = Number.isFinite(capacity) ? Math.max(1, Math.floor(capacity)) : 1;
    this.store = new Array<TelemetryRecord | undefined>(size).fill(undefined);
    this.maxLineChars = Math.max(0, Math.floor(maxLineChars));
  }

  get capacity(): number {
    return this.store.length;
  }

  get cursor(): number {
    return this.end;
  }

  get oldest(): number {
    return this.start;
  }

  get length(): number {
    return this.end - this.start;
  }

  get evicted(): number {
    return this.start;
  }

  pushSample(sample: TelemetrySample): void {
    this.append({ kind: 'sample', sample });
  }

  pushLine(line: string): void {
    this.lineChars += line.length;
    this.append({ kind: 'line', line });
  }

  /**
   * Records from `since` onwards, capped at `max` records.
   *
   * A cursor in the future (from a replaced session) yields an empty slice at
   * the end rather than an error, so the caller's next poll resumes cleanly.
   */
  read(since?: number, max?: number): RecordSlice {
    const floored = since === undefined ? this.start : Math.floor(since);
    const requested = Number.isNaN(floored) ? 0 : Math.max(0, floored);
    const from = Math.min(Math.max(requested, this.start), this.end);
    const dropped = requested < this.start ? this.start - requested : 0;

    const available = this.end - from;
    const flooredMax = max === undefined ? available : Math.floor(max);
    const limit = Number.isNaN(flooredMax) ? 0 : Math.max(0, flooredMax);
    const count = Math.min(available, limit);

    const samples: TelemetrySample[] = [];
    const lines: string[] = [];
    for (let i = 0; i < count; i++) {
      const record = this.store[(from + i) % this.store.length];
      if (record === undefined) continue;
      if (record.kind === 'sample') samples.push(record.sample);
      else lines.push(record.line);
    }
    return { samples, lines, from, cursor: from + count, dropped };
  }

  /** The record at an absolute cursor, or undefined outside the retained window. */
  at(cursor: number): TelemetryRecord | undefined {
    if (!Number.isInteger(cursor) || cursor < this.start || cursor >= this.end) return undefined;
    return this.store[cursor % this.store.length];
  }

  private append(record: TelemetryRecord): void {
    // Make room first: when the window is full the oldest record shares a slot
    // with the one being written, and evicting afterwards would clear the new one.
    if (this.end - this.start >= this.store.length) this.evictOldest();
    this.store[this.end % this.store.length] = record;
    this.end += 1;
    // A line longer than the whole character budget evicts itself too, leaving
    // an empty but consistent window with the cursor still advanced.
    while (this.lineChars > this.maxLineChars && this.start < this.end) this.evictOldest();
  }

  private evictOldest(): void {
    const slot = this.start % this.store.length;
    const record = this.store[slot];
    if (record?.kind === 'line') this.lineChars -= record.line.length;
    this.store[slot] = undefined;
    this.start += 1;
  }
}
