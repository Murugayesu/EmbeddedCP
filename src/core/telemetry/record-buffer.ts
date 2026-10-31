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
 * Storage is columnar, because a million records held as objects cost about 260
 * MB: time and each channel live in Float64Arrays, and a sample object exists only
 * while it is being read, which is what keeps a read O(max) whatever the capacity.
 * Columns come in chunks allocated as records arrive, so a short session on a
 * large buffer pays for what it holds, and a channel seen rarely costs only the
 * chunks it appears in.
 *
 * Eviction is by record count and also by retained line bytes: a line can be
 * kilobytes long, so a count bound alone would let a chatty board pin gigabytes.
 */

import type { TelemetrySample } from './types.js';

export const DEFAULT_RECORD_CAPACITY = 10_000;
export const MAX_RECORD_CAPACITY = 1_000_000;
const LINE_BYTES_PER_RECORD = 128;
export const MAX_RETAINED_LINE_BYTES = 64 * 1024 * 1024;

const CHUNK_RECORDS = 4096;
// A channel a sample did not carry, and one it carried as null. Both are safe as
// markers because a stored value is otherwise finite: the board's nan, inf and ovf
// are already null by the time they get here.
const ABSENT = Number.NaN;
const NULL_VALUE = Number.POSITIVE_INFINITY;

/** How many bytes of line text a buffer of this capacity may retain. */
export function lineBudgetFor(capacity: number): number {
  return Math.min(MAX_RETAINED_LINE_BYTES, capacity * LINE_BYTES_PER_RECORD);
}

export type TelemetryRecord =
  | { kind: 'sample'; sample: TelemetrySample }
  | { kind: 'line'; line: string };

export interface RecordRange {
  /** Absolute cursor of the first record covered. */
  from: number;
  /** `from` plus the records walked: hand this back as the next `since`. */
  cursor: number;
  /** Records overwritten between the requested cursor and `from`. */
  dropped: number;
}

export interface RecordSlice extends RecordRange {
  samples: TelemetrySample[];
  lines: string[];
}

interface Chunk {
  t: Float64Array;
  /** Indexed by channel id, and sparse: a column exists once a sample uses it here. */
  columns: Array<Float64Array | undefined>;
  lines?: Array<string | undefined>;
}

export class RecordBuffer {
  readonly capacity: number;
  private readonly maxLineBytes: number;
  private chunks: Array<Chunk | undefined> = [];
  private channelIds = new Map<string, number>();
  private channelNames: string[] = [];
  private start = 0;
  private end = 0;
  private lineBytes = 0;

  constructor(capacity: number = DEFAULT_RECORD_CAPACITY, maxLineBytes?: number) {
    this.capacity = Number.isFinite(capacity) ? Math.max(1, Math.floor(capacity)) : 1;
    this.maxLineBytes = Math.max(0, Math.floor(maxLineBytes ?? lineBudgetFor(this.capacity)));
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

  /** Arrival time of the oldest retained record. */
  get oldestT(): number | undefined {
    return this.timeAt(this.start);
  }

  /** Arrival time of the newest retained record. */
  get newestT(): number | undefined {
    return this.timeAt(this.end - 1);
  }

  pushSample(sample: TelemetrySample): void {
    const { chunk, offset } = this.append(sample.t);
    for (const [name, value] of Object.entries(sample.values)) {
      const id = this.channelId(name);
      const column = chunk.columns[id] ?? this.addColumn(chunk, id);
      column[offset] = value === null || !Number.isFinite(value) ? NULL_VALUE : value;
    }
  }

  pushLine(line: string, t: number = Number.NaN): void {
    const { chunk, offset } = this.append(t);
    chunk.lines ??= new Array<string | undefined>(CHUNK_RECORDS).fill(undefined);
    chunk.lines[offset] = line;
    this.lineBytes += Buffer.byteLength(line);
    // A line longer than the whole budget evicts itself too, leaving an empty but
    // consistent window with the cursor still advanced.
    while (this.lineBytes > this.maxLineBytes && this.start < this.end) this.evictOldest();
  }

  /** What a read from `since` would cover, without building any of it. */
  range(since?: number, max?: number): RecordRange {
    const floored = since === undefined ? this.start : Math.floor(since);
    const requested = Number.isNaN(floored) ? 0 : Math.max(0, floored);
    const from = Math.min(Math.max(requested, this.start), this.end);
    const dropped = requested < this.start ? this.start - requested : 0;

    const available = this.end - from;
    const flooredMax = max === undefined ? available : Math.floor(max);
    const limit = Number.isNaN(flooredMax) ? 0 : Math.max(0, flooredMax);
    return { from, cursor: from + Math.min(available, limit), dropped };
  }

  /**
   * Records from `since` onwards, capped at `max` records.
   *
   * A cursor in the future (from a replaced session) yields an empty slice at
   * the end rather than an error, so the caller's next poll resumes cleanly.
   */
  read(since?: number, max?: number): RecordSlice {
    const range = this.range(since, max);
    const samples: TelemetrySample[] = [];
    const lines: string[] = [];
    for (let c = range.from; c < range.cursor; c++) {
      const record = this.at(c);
      if (record?.kind === 'sample') samples.push(record.sample);
      else if (record) lines.push(record.line);
    }
    return { ...range, samples, lines };
  }

  /** The record at an absolute cursor, or undefined outside the retained window. */
  at(cursor: number): TelemetryRecord | undefined {
    const place = this.locate(cursor);
    if (!place) return undefined;
    const { chunk, offset } = place;
    const line = chunk.lines?.[offset];
    if (line !== undefined) return { kind: 'line', line };

    const entries: Array<[string, number | null]> = [];
    chunk.columns.forEach((column, id) => {
      const value = column?.[offset] ?? ABSENT;
      const name = this.channelNames[id];
      if (name === undefined || Number.isNaN(value)) return;
      entries.push([name, value === NULL_VALUE ? null : value]);
    });
    // Not plain assignment: a channel named `__proto__` must stay an own property.
    return {
      kind: 'sample',
      sample: { t: chunk.t[offset] ?? 0, values: Object.fromEntries(entries) },
    };
  }

  /** The line at a cursor, or undefined for a sample or outside the window. */
  lineAt(cursor: number): string | undefined {
    const place = this.locate(cursor);
    return place?.chunk.lines?.[place.offset];
  }

  /** The arrival time at a cursor, which costs no object however wide the record is. */
  timeAt(cursor: number): number | undefined {
    const place = this.locate(cursor);
    const t = place?.chunk.t[place.offset];
    return t === undefined || Number.isNaN(t) ? undefined : t;
  }

  /** Whether the record at a cursor is a sample. */
  isSampleAt(cursor: number): boolean {
    const place = this.locate(cursor);
    return place !== undefined && place.chunk.lines?.[place.offset] === undefined;
  }

  /** Frees everything held. The cursor stays, so a reader is told what it lost. */
  clear(): void {
    this.chunks = [];
    this.channelIds = new Map();
    this.channelNames = [];
    this.start = this.end;
    this.lineBytes = 0;
  }

  /**
   * A buffer of another capacity holding the newest records that fit.
   *
   * Absolute cursors carry over, so a reader holding one is unaffected, and what no
   * longer fits counts as evicted. Columns are copied as runs, never through record
   * objects: a resize happens on a running session, and rebuilding a full buffer
   * would block the data path for seconds with both copies alive.
   */
  resized(capacity: number): RecordBuffer {
    const next = new RecordBuffer(capacity);
    next.channelIds = new Map(this.channelIds);
    next.channelNames = [...this.channelNames];
    next.start = Math.max(this.start, this.end - next.capacity);
    next.end = this.end;

    for (let c = next.start; c < this.end; ) {
      const run = Math.min(this.end - c, this.contiguousFrom(c), next.contiguousFrom(c));
      this.copyRun(c, run, next);
      c += run;
    }
    while (next.lineBytes > next.maxLineBytes && next.start < next.end) next.evictOldest();
    return next;
  }

  /** How many records from `cursor` sit side by side in one chunk. */
  private contiguousFrom(cursor: number): number {
    const position = cursor % this.capacity;
    return Math.min(this.capacity - position, CHUNK_RECORDS - (position % CHUNK_RECORDS));
  }

  private copyRun(cursor: number, run: number, into: RecordBuffer): void {
    const source = this.slot(cursor);
    const from = this.chunks[source.index];
    if (!from) return;
    const target = into.slot(cursor);
    const to = into.chunkAt(target.index);
    const range = (array: Float64Array) => array.subarray(source.offset, source.offset + run);

    to.t.set(range(from.t), target.offset);
    from.columns.forEach((column, id) => {
      if (!column) return;
      const copy = to.columns[id] ?? into.addColumn(to, id);
      copy.set(range(column), target.offset);
    });
    for (let i = 0; i < run; i++) {
      const line = from.lines?.[source.offset + i];
      if (line === undefined) continue;
      to.lines ??= new Array<string | undefined>(CHUNK_RECORDS).fill(undefined);
      to.lines[target.offset + i] = line;
      into.lineBytes += Buffer.byteLength(line);
    }
  }

  private locate(cursor: number): { chunk: Chunk; offset: number } | undefined {
    if (!Number.isInteger(cursor) || cursor < this.start || cursor >= this.end) return undefined;
    const { index, offset } = this.slot(cursor);
    const chunk = this.chunks[index];
    return chunk ? { chunk, offset } : undefined;
  }

  private slot(cursor: number): { index: number; offset: number } {
    const position = cursor % this.capacity;
    return { index: Math.floor(position / CHUNK_RECORDS), offset: position % CHUNK_RECORDS };
  }

  private append(t: number): { chunk: Chunk; offset: number } {
    // Make room first: when the window is full the oldest record shares a slot
    // with the one being written, and evicting afterwards would clear the new one.
    if (this.end - this.start >= this.capacity) this.evictOldest();
    const { index, offset } = this.slot(this.end);
    const chunk = this.chunkAt(index);
    chunk.t[offset] = t;
    // The slot may hold an evicted record, which must not show through this one.
    for (const column of chunk.columns) if (column) column[offset] = ABSENT;
    this.end += 1;
    return { chunk, offset };
  }

  private chunkAt(index: number): Chunk {
    let chunk = this.chunks[index];
    if (!chunk) {
      chunk = { t: new Float64Array(CHUNK_RECORDS), columns: [] };
      this.chunks[index] = chunk;
    }
    return chunk;
  }

  private channelId(name: string): number {
    let id = this.channelIds.get(name);
    if (id === undefined) {
      id = this.channelNames.length;
      this.channelNames.push(name);
      this.channelIds.set(name, id);
    }
    return id;
  }

  private addColumn(chunk: Chunk, id: number): Float64Array {
    const column = new Float64Array(CHUNK_RECORDS).fill(ABSENT);
    chunk.columns[id] = column;
    return column;
  }

  private evictOldest(): void {
    const { index, offset } = this.slot(this.start);
    const lines = this.chunks[index]?.lines;
    const line = lines?.[offset];
    if (lines && line !== undefined) {
      this.lineBytes -= Buffer.byteLength(line);
      lines[offset] = undefined;
    }
    this.start += 1;
  }
}
