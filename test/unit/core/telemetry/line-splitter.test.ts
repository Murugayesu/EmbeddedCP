import { describe, expect, it } from 'vitest';
import {
  BoundedLineSplitter,
  MAX_LINE_BYTES,
} from '../../../../src/core/telemetry/line-splitter.js';

const buf = (text: string) => Buffer.from(text, 'utf8');

describe('BoundedLineSplitter', () => {
  it('returns complete lines and holds the unterminated tail', () => {
    const s = new BoundedLineSplitter();
    expect(s.push(buf('1,2\r\n3,'))).toEqual(['1,2']);
    expect(s.push(buf('4\n'))).toEqual(['3,4']);
  });

  it('discards an oversized unterminated line and the tail that follows it', () => {
    const s = new BoundedLineSplitter();
    expect(s.push(Buffer.alloc(MAX_LINE_BYTES + 1, '1'))).toEqual([]);
    // "12,3" must not surface as a sample the board never printed.
    expect(s.push(buf('12,3\nok\n'))).toEqual(['ok']);
  });

  it('discards the oversized line when it arrives over several chunks', () => {
    const s = new BoundedLineSplitter();
    expect(s.push(Buffer.alloc(3000, '1'))).toEqual([]);
    expect(s.push(Buffer.alloc(3000, '1'))).toEqual([]);
    expect(s.push(buf('99\r\n7\r\n'))).toEqual(['7']);
  });

  it('survives a megabyte with no terminator and then recovers', () => {
    const s = new BoundedLineSplitter();
    for (let i = 0; i < 256; i++) s.push(Buffer.alloc(4096, '5'));
    expect(s.push(buf('7\n8\n'))).toEqual(['8']);
  });

  it('counts only the bytes after the last terminator as pending', () => {
    const s = new BoundedLineSplitter();
    const longComplete = `${'1'.repeat(MAX_LINE_BYTES - 10)}\n`;
    expect(s.push(buf(`${longComplete}${longComplete}abc`))).toHaveLength(2);
    expect(s.push(buf('d\n'))).toEqual(['abcd']);
  });

  it('keeps a line of exactly the limit', () => {
    const s = new BoundedLineSplitter();
    s.push(Buffer.alloc(MAX_LINE_BYTES, '1'));
    expect(s.push(buf('\n'))).toEqual(['1'.repeat(MAX_LINE_BYTES)]);
  });

  it('produces no bogus sample when CRLF is split across chunks', () => {
    const s = new BoundedLineSplitter();
    const first = s.push(buf('512,3.3\r'));
    const second = s.push(buf('\n498,3.3\r\n'));
    expect(first).toEqual(['512,3.3']);
    expect(second.filter((l) => l.trim() !== '')).toEqual(['498,3.3']);
  });

  it('drops a partial line on reset', () => {
    const s = new BoundedLineSplitter();
    s.push(buf('12,3'));
    s.reset();
    expect(s.push(buf('4\n'))).toEqual(['4']);
  });

  it('forgets the skip flag on reset', () => {
    const s = new BoundedLineSplitter();
    s.push(Buffer.alloc(MAX_LINE_BYTES + 1, '1'));
    s.reset();
    expect(s.push(buf('5,6\n'))).toEqual(['5,6']);
  });
});
