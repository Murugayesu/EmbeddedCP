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
        this.head.push(take);
        this.headBytes += take.length;
      }
      rest = rest.subarray(take.length);
      if (rest.length === 0) return;
    }

    this.tail.push(rest);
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
        this.tail[0] = first.subarray(excess);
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
 * across chunk boundaries in every case except a split inside the final
 * partial line.
 */
export class LineSplitter {
  private buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);

  push(chunk: Buffer<ArrayBufferLike>): string[] {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    const lines: string[] = [];
    let start = 0;

    for (let i = 0; i < this.buffer.length; i++) {
      const byte = this.buffer[i];
      if (byte !== 0x0a && byte !== 0x0d) continue;

      lines.push(this.buffer.subarray(start, i).toString('utf8'));

      // Consume a \r\n pair as one terminator.
      if (byte === 0x0d && this.buffer[i + 1] === 0x0a) i++;
      start = i + 1;
    }

    this.buffer = start === 0 ? this.buffer : this.buffer.subarray(start);
    return lines;
  }

  /** Any trailing text not yet terminated by a newline. */
  flush(): string | undefined {
    if (this.buffer.length === 0) return undefined;
    const text = this.buffer.toString('utf8');
    this.buffer = Buffer.alloc(0);
    return text;
  }
}
