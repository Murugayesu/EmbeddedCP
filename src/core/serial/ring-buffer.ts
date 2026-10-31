/**
 * The retained byte window, and how a cursor reads lines out of it.
 *
 * A model reading a serial monitor cannot stream: it polls, and between polls
 * the board keeps talking. Offsets here are absolute and never reset, so a
 * caller holding offset N asks for "everything since N" and gets exactly that,
 * with no overlap and no gap.
 *
 * When N is older than what is still retained the difference is reported as a
 * drop count rather than papered over. A monitor that silently skipped output
 * would be worse than one that admits it lost 4 KiB, because the model has no
 * other way to tell that the log it is reasoning about is incomplete.
 */

import { LineSplitter } from '../process/output-collector.js';
import type { SerialOpenOptions } from './types.js';

type Encoding = NonNullable<SerialOpenOptions['encoding']>;

const CR = 0x0d;
const LF = 0x0a;
/**
 * LFs remembered as belonging to a line already delivered. Each reader holds one
 * cursor, so this only runs out if this many other reads land on a CR between two
 * polls of a slower reader, and that reader's next drop then counts one byte high.
 */
const DELIVERED_LF_MEMORY = 64;

export interface RingSlice {
  bytes: Buffer;
  /** Absolute offset of the first byte in `bytes`. */
  from: number;
  /**
   * Bytes that were overwritten between the requested offset and `from`, leaving
   * out the LF of a line the caller already has, which carried nothing it lacks.
   */
  dropped: number;
}

export class RingBuffer {
  /**
   * One byte longer than the capacity. The extra byte is the one just evicted,
   * never readable, kept so a CRLF split by eviction can still be recognised: an
   * LF at the oldest offset would otherwise read as a blank line of its own.
   */
  private readonly store: Buffer;
  /** Absolute offset one past the newest byte ever pushed. */
  private end = 0;
  /** A cursor handed out just after a CR, while the next byte had yet to arrive. */
  private cursorAfterCr?: number;
  /** Offsets of LFs that finished a line whose CR had already been delivered. */
  private readonly deliveredLfs: number[] = [];

  constructor(capacity: number) {
    this.store = Buffer.alloc(Math.max(1, Math.floor(capacity)) + 1);
  }

  get capacity(): number {
    return this.store.length - 1;
  }

  /** Absolute offset one past the newest byte. Also the total bytes received. */
  get cursor(): number {
    return this.end;
  }

  /** Absolute offset of the oldest byte still retained. */
  get oldest(): number {
    return Math.max(0, this.end - this.capacity);
  }

  get length(): number {
    return this.end - this.oldest;
  }

  /** Total bytes evicted since the buffer was created. */
  get evicted(): number {
    return this.oldest;
  }

  push(chunk: Buffer): void {
    if (chunk.length === 0) return;
    if (this.cursorAfterCr === this.end && chunk[0] === LF) {
      this.deliveredLfs.push(this.end);
      if (this.deliveredLfs.length > DELIVERED_LF_MEMORY) this.deliveredLfs.shift();
    }
    this.cursorAfterCr = undefined;
    const slots = this.store.length;
    // A chunk larger than the whole buffer keeps only its tail, but `end` still
    // advances by the full length so the drop accounting stays truthful.
    const kept = chunk.length > slots ? chunk.subarray(chunk.length - slots) : chunk;
    // Every absolute offset lives at `offset % slots`, so the retained tail is
    // placed at its own offset, not at the start of the discarded chunk.
    const start = (this.end + (chunk.length - kept.length)) % slots;
    const firstRun = Math.min(kept.length, slots - start);
    kept.copy(this.store, start, 0, firstRun);
    if (firstRun < kept.length) kept.copy(this.store, 0, firstRun);
    this.end += chunk.length;
  }

  /**
   * Everything from `since` onwards, capped at `maxBytes`.
   *
   * An offset in the future (a cursor from a session that was replaced) yields
   * an empty slice rather than an error: the caller's next poll then resumes
   * cleanly instead of the tool failing.
   */
  read(since?: number, maxBytes?: number): RingSlice {
    const oldest = this.oldest;
    const requested = since === undefined ? oldest : Math.max(0, Math.floor(since));
    const from = Math.min(Math.max(requested, oldest), this.end);
    const delivered = this.deliveredLfs.includes(requested) ? 1 : 0;
    const dropped = requested < oldest ? oldest - requested - delivered : 0;

    const available = this.end - from;
    const limit = maxBytes === undefined ? available : Math.max(0, Math.floor(maxBytes));
    const length = Math.min(available, limit);

    const bytes = Buffer.alloc(length);
    if (length > 0) {
      const slots = this.store.length;
      const start = from % slots;
      const firstRun = Math.min(length, slots - start);
      this.store.copy(bytes, 0, start, start + firstRun);
      if (firstRun < length) this.store.copy(bytes, firstRun, 0, length - firstRun);
    }
    return { bytes, from, dropped };
  }

  /** The byte at an absolute offset, or undefined once it has been overwritten. */
  byteAt(offset: number): number | undefined {
    if (offset < this.oldest || offset >= this.end) return undefined;
    return this.store[offset % this.store.length];
  }

  /**
   * Marks a cursor that stopped just after a CR with nothing following it yet.
   *
   * If the next byte is an LF it finishes a line the holder of this cursor already
   * has. Once evicted the ring could no longer tell, and would charge that LF to
   * the holder as a lost byte.
   */
  noteCursorAfterCr(cursor: number): void {
    if (cursor === this.end) this.cursorAfterCr = cursor;
  }

  /** The byte just before an offset, which outlives `byteAt` by one eviction. */
  byteBefore(offset: number): number | undefined {
    const previous = offset - 1;
    if (previous < 0 || previous >= this.end || previous < this.end - this.store.length) {
      return undefined;
    }
    return this.store[previous % this.store.length];
  }
}

export interface LineRead {
  lines: string[];
  /** Trailing bytes with no terminator yet. Not consumed: the cursor stops before them. */
  partial: string;
  /** Absolute offset to read from next. */
  cursor: number;
  dropped: number;
}

export interface LineReadOptions {
  since?: number;
  maxBytes: number;
  encoding?: Encoding;
}

/**
 * Complete lines since a cursor, plus whatever trailing fragment follows them.
 *
 * The cursor advances only past terminated lines, so a line split across two
 * polls arrives whole on the second one instead of arriving as two fragments
 * the caller would have to rejoin.
 */
export function readLines(ring: RingBuffer, options: LineReadOptions): LineRead {
  const encoding = options.encoding ?? 'utf8';
  const maxBytes = Math.max(1, options.maxBytes);
  const slice = ring.read(options.since, maxBytes);
  let bytes = slice.bytes;
  let from = slice.from;

  // A CRLF pair can straddle two reads. Suppressing the orphaned LF by looking
  // at the byte before the cursor, rather than by holding the CR back, keeps a
  // bare CR terminating a progress line the instant it arrives.
  if (bytes[0] === LF && ring.byteBefore(from) === CR) {
    bytes = bytes.subarray(1);
    from += 1;
  }

  const consumed = terminatedLength(bytes);
  const rest = bytes.subarray(consumed);
  // An unterminated run longer than the read cap would pin the cursor forever,
  // so it is handed over as the partial it is and the cursor moves past it.
  const stalled = consumed === 0 && rest.length >= maxBytes;
  let cursor = from + consumed + (stalled ? rest.length : 0);

  // Nothing follows a CR here, so the read may have stopped inside a CRLF. A cursor
  // left there would be charged for the LF if it were evicted before the next read.
  if (consumed > 0 && consumed === bytes.length && bytes[consumed - 1] === CR) {
    if (ring.byteAt(cursor) === LF) cursor += 1;
    else ring.noteCursorAfterCr(cursor);
  }

  return {
    lines: splitLines(bytes.subarray(0, consumed), encoding),
    partial: rest.toString(encoding),
    cursor,
    dropped: slice.dropped,
  };
}

/** Offset one past the last line terminator, i.e. the bytes safe to consume. */
function terminatedLength(bytes: Buffer): number {
  for (let i = bytes.length - 1; i >= 0; i--) {
    const byte = bytes[i];
    if (byte === 0x0a || byte === 0x0d) return i + 1;
  }
  return 0;
}

function splitLines(bytes: Buffer, encoding: Encoding): string[] {
  if (encoding === 'utf8') return new LineSplitter().push(bytes);
  // latin1 and hex are byte-faithful renderings that a utf8 decode would
  // corrupt, so they split on the same terminators without going through it.
  const lines: string[] = [];
  let start = 0;
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i];
    if (byte !== 0x0a && byte !== 0x0d) continue;
    lines.push(bytes.subarray(start, i).toString(encoding));
    if (byte === 0x0d && bytes[i + 1] === 0x0a) i++;
    start = i + 1;
  }
  return lines;
}
