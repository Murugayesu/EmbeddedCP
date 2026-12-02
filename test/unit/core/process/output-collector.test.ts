import { describe, expect, it } from 'vitest';
import { LineSplitter, OutputCollector } from '../../../../src/core/process/output-collector.js';

const buf = (s: string) => Buffer.from(s, 'utf8');

describe('OutputCollector', () => {
  it('keeps everything when the output fits', () => {
    const c = new OutputCollector({ maxBytes: 1000 });
    c.push(buf('hello world'));
    expect(c.toString()).toBe('hello world');
    expect(c.truncated).toBe(false);
  });

  it('keeps both ends when the output does not fit', () => {
    // The end of a build log holds the error; the start holds the command.
    const c = new OutputCollector({ maxBytes: 100 });
    c.push(buf(`START${'x'.repeat(5000)}END`));
    const text = c.toString();
    expect(c.truncated).toBe(true);
    expect(text).toContain('START');
    expect(text).toContain('END');
    expect(text).toContain('bytes omitted');
  });

  it('reports how much was dropped', () => {
    const c = new OutputCollector({ maxBytes: 100 });
    c.push(buf('y'.repeat(1100)));
    expect(c.dropped).toBe(1000);
    expect(c.total).toBe(1100);
  });

  it('retains a snapshot of a large chunk instead of referencing its allocation', () => {
    const c = new OutputCollector({ maxBytes: 100 });
    const chunk = buf(`START${'x'.repeat(5000)}END`);
    c.push(chunk);
    chunk.fill(0x7a);
    expect(c.toString()).toContain('START');
    expect(c.toString()).toContain('END');
  });

  it('handles output arriving in many small chunks', () => {
    const c = new OutputCollector({ maxBytes: 10_000 });
    for (let i = 0; i < 100; i++) c.push(buf(`chunk${i} `));
    expect(c.toString()).toContain('chunk0 ');
    expect(c.toString()).toContain('chunk99 ');
  });
});

describe('LineSplitter', () => {
  it('splits on newlines', () => {
    const s = new LineSplitter();
    expect(s.push(buf('a\nb\n'))).toEqual(['a', 'b']);
  });

  it('treats a carriage return as a line boundary', () => {
    // esptool and avrdude redraw progress with a bare \r and never emit a
    // newline; without this a whole flash would buffer into one line.
    const s = new LineSplitter();
    expect(s.push(buf('10%\r20%\r'))).toEqual(['10%', '20%']);
  });

  it('consumes a CRLF pair as one boundary', () => {
    const s = new LineSplitter();
    expect(s.push(buf('a\r\nb\r\n'))).toEqual(['a', 'b']);
  });

  it('holds a partial line until its terminator arrives', () => {
    const s = new LineSplitter();
    expect(s.push(buf('par'))).toEqual([]);
    expect(s.push(buf('tial\n'))).toEqual(['partial']);
  });

  it('keeps multi-byte characters intact across a chunk boundary', () => {
    const s = new LineSplitter();
    const bytes = buf('café\n');
    // Split in the middle of the two-byte é.
    expect(s.push(bytes.subarray(0, 4))).toEqual([]);
    expect(s.push(bytes.subarray(4))).toEqual(['café']);
  });

  it('returns trailing text with no terminator on flush', () => {
    const s = new LineSplitter();
    s.push(buf('no newline'));
    expect(s.flush()).toBe('no newline');
    expect(s.flush()).toBeUndefined();
  });

  it('bounds an unfinished line and keeps its tail', () => {
    const s = new LineSplitter(128);
    expect(s.push(buf(`START${'x'.repeat(100_000)}`))).toEqual([]);
    const line = s.flush();
    expect(line?.length).toBeLessThan(200);
    expect(line).toContain('bytes omitted');
    expect(line).toContain('x'.repeat(32));
  });

  it('resets the omission count at a line boundary', () => {
    const s = new LineSplitter(16);
    const lines = s.push(buf(`${'x'.repeat(100)}\rnext\n`));
    expect(lines[0]).toContain('bytes omitted');
    expect(lines[1]).toBe('next');
    expect(s.flush()).toBeUndefined();
  });

  it('consumes CRLF split across chunks as one boundary', () => {
    const s = new LineSplitter();
    expect(s.push(buf('a\r'))).toEqual(['a']);
    expect(s.push(buf('\nb\n'))).toEqual(['b']);
  });
});
