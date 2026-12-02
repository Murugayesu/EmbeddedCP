/**
 * Bounded capture of a child process's output.
 *
 * Embedded builds emit megabytes; a tool result may carry tens of kilobytes.
 * Truncating the tail alone loses the compiler invocation, truncating the head
 * alone loses the error, so this keeps a slice of both ends and records how much
 * vanished in between.
 *
 * It also splits lines on the byte stream. Progress meters from esptool and
 * avrdude redraw with a bare carriage return and never emit a newline, so a
 * `\n`-only splitter would buffer an entire flash operation into one line.
 */

export interface OutputCollectorOptions {
  /** Total bytes retained across head and tail. */
  maxBytes: number;
  /** Fraction of the budget kept from the start of the stream. */
  headRatio?: number;
}

export class OutputCollector {
  private readonly headLimit: number;
  private readonly tailLimit: number;
  private head: Buffer<ArrayBufferLike>[] = [];
  private headBytes = 0;
  private tail: Buffer<ArrayBufferLike>[] = [];
  private tailBytes = 0;
  private droppedBytes = 0;
  private totalBytes = 0;

  constructor(options: OutputCollectorOptions) {
    const ratio = options.headRatio ?? 0.25;
    this.headLimit = Math.max(0, Math.floor(options.maxBytes * ratio));
    this.tailLimit = Math.max(0, options.maxBytes - this.headLimit);
  }

  push(chunk: Buffer<ArrayBufferLike>): void {
    this.totalBytes += chunk.length;
    let rest = chunk;

    if (this.headBytes < this.headLimit) {
      const room = this.headLimit - this.headBytes;
      const take = rest.subarray(0, room);
      if (take.length > 0) {
        // Copy only the retained bytes. A slice of a huge child chunk keeps
        // the whole allocation alive until this collector is released.
        this.head.push(Buffer.from(take));
        this.headBytes += take.length;
      }
      rest = rest.subarray(take.length);
      if (rest.length === 0) return;
    }

    if (rest.length >= this.tailLimit) {
      this.droppedBytes += this.tailBytes + rest.length - this.tailLimit;
      this.tail =
        this.tailLimit > 0 ? [Buffer.from(rest.subarray(rest.length - this.tailLimit))] : [];
      this.tailBytes = this.tailLimit;
      return;
    }

    this.tail.push(Buffer.from(rest));
    this.tailBytes += rest.length;
    while (this.tailBytes > this.tailLimit && this.tail.length > 0) {
      const first = this.tail[0];
      if (first === undefined) break;
      const excess = this.tailBytes - this.tailLimit;
      if (first.length <= excess) {
        this.tail.shift();
        this.tailBytes -= first.length;
        this.droppedBytes += first.length;
      } else {
        this.tail[0] = Buffer.from(first.subarray(excess));
        this.tailBytes -= excess;
        this.droppedBytes += excess;
      }
    }
  }

  get truncated(): boolean {
    return this.droppedBytes > 0;
  }

  get dropped(): number {
    return this.droppedBytes;
  }

  get total(): number {
    return this.totalBytes;
  }

  toString(): string {
    const headText = Buffer.concat(this.head).toString('utf8');
    const tailText = Buffer.concat(this.tail).toString('utf8');
    if (!this.truncated) return headText + tailText;
    return `${headText}\n... [${this.droppedBytes} bytes omitted] ...\n${tailText}`;
  }
}

/**
 * Incremental line splitter over a byte stream.
 *
 * Treats `\n`, `\r\n` and a lone `\r` as terminators, so carriage-return
 * progress meters surface as they are drawn instead of accumulating.
 * Decoding happens per complete line, which keeps multi-byte UTF-8 intact
 * across chunk boundaries. A truncated line can begin mid-character.
 */
/** No unfinished progress line may retain more than this many bytes. */
export const DEFAULT_MAX_PENDING_LINE_BYTES = 64 * 1024;

export class LineSplitter {
  private buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  private droppedBytes = 0;
  private skipLeadingLf = false;

  constructor(private readonly maxPendingBytes = DEFAULT_MAX_PENDING_LINE_BYTES) {
    if (!Number.isInteger(maxPendingBytes) || maxPendingBytes < 1) {
      throw new RangeError('maxPendingBytes must be a positive integer.');
    }
  }

  push(chunk: Buffer<ArrayBufferLike>): string[] {
    const lines: string[] = [];
    let start = 0;

    // A CRLF pair can straddle two child-process chunks.
    if (this.skipLeadingLf && chunk.length > 0) {
      if (chunk[0] === 0x0a) start = 1;
      this.skipLeadingLf = false;
    }

    for (let i = start; i < chunk.length; i++) {
      const byte = chunk[i];
      if (byte !== 0x0a && byte !== 0x0d) continue;

      this.append(chunk.subarray(start, i));
      lines.push(this.takeLine());

      if (byte === 0x0d && chunk[i + 1] === 0x0a) i++;
      else if (byte === 0x0d && i === chunk.length - 1) this.skipLeadingLf = true;
      start = i + 1;
    }

    this.append(chunk.subarray(start));
    return lines;
  }

  /** Any trailing text not yet terminated by a newline. */
  flush(): string | undefined {
    if (this.buffer.length === 0 && this.droppedBytes === 0) return undefined;
    return this.takeLine();
  }

  private append(chunk: Buffer<ArrayBufferLike>): void {
    if (chunk.length === 0) return;
    const combined = this.buffer.length + chunk.length;
    if (combined <= this.maxPendingBytes) {
      this.buffer =
        this.buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buffer, chunk]);
      return;
    }

    this.droppedBytes += combined - this.maxPendingBytes;
    this.buffer =
      chunk.length >= this.maxPendingBytes
        ? Buffer.from(chunk.subarray(chunk.length - this.maxPendingBytes))
        : Buffer.concat([this.buffer.subarray(combined - this.maxPendingBytes), chunk]);
  }

  private takeLine(): string {
    const note = this.droppedBytes > 0 ? `... [${this.droppedBytes} bytes omitted] ...` : '';
    const text = note + this.buffer.toString('utf8');
    this.buffer = Buffer.alloc(0);
    this.droppedBytes = 0;
    return text;
  }
}
