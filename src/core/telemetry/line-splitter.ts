/**
 * A LineSplitter that cannot grow without limit.
 *
 * The shared LineSplitter keeps every byte until a terminator arrives, which is
 * right for build output and wrong for a board that streams binary or never
 * prints a newline: the buffer would grow for as long as the session lives.
 * Telemetry lines are short, so an over-long line is noise and is dropped.
 */

import { LineSplitter } from '../process/output-collector.js';

export const MAX_LINE_BYTES = 4096;

export class BoundedLineSplitter {
  private readonly inner = new LineSplitter();
  private pending = 0;
  // The tail of a dropped line must be dropped too: a fragment such as "12,3"
  // would otherwise parse as a sample that the board never printed.
  private skipping = false;

  push(chunk: Buffer): string[] {
    const lines = this.inner.push(chunk);

    let afterTerminator = chunk.length;
    for (let i = chunk.length - 1; i >= 0; i--) {
      const byte = chunk[i];
      if (byte === 0x0a || byte === 0x0d) {
        afterTerminator = chunk.length - 1 - i;
        break;
      }
    }
    const terminated = lines.length > 0;

    if (terminated && this.skipping) {
      lines.shift();
      this.skipping = false;
    }
    this.pending = terminated ? afterTerminator : this.pending + chunk.length;

    if (this.pending > MAX_LINE_BYTES) {
      this.inner.flush();
      this.pending = 0;
      this.skipping = true;
    }
    return lines;
  }

  reset(): void {
    this.inner.flush();
    this.pending = 0;
    this.skipping = false;
  }
}
