import { describe, expect, it } from 'vitest';
import { RingBuffer, readLines } from '../../../../src/core/serial/ring-buffer.js';

const buf = (s: string) => Buffer.from(s, 'utf8');

describe('RingBuffer cursors', () => {
  it('returns everything since an offset, and nothing twice', () => {
    const ring = new RingBuffer(64);
    ring.push(buf('hello '));
    const first = ring.read(0);
    expect(first.bytes.toString()).toBe('hello ');
    expect(first.from).toBe(0);

    ring.push(buf('world'));
    const second = ring.read(first.from + first.bytes.length);
    expect(second.bytes.toString()).toBe('world');
    expect(second.dropped).toBe(0);
  });

  it('keeps offsets absolute across a wrap', () => {
    const ring = new RingBuffer(8);
    ring.push(buf('abcdefgh'));
    ring.push(buf('ijkl'));
    expect(ring.cursor).toBe(12);
    expect(ring.oldest).toBe(4);
    expect(ring.read(4).bytes.toString()).toBe('efghijkl');
  });

  it('reports how much was lost rather than returning a silent gap', () => {
    // This is the whole point of the drop count: a model reasoning about a boot
    // log has no other way to know the log it was handed is incomplete.
    const ring = new RingBuffer(8);
    ring.push(buf('abcdefgh'));
    ring.push(buf('ijkl'));
    const slice = ring.read(0);
    expect(slice.dropped).toBe(4);
    expect(slice.from).toBe(4);
    expect(slice.bytes.toString()).toBe('efghijkl');
  });

  it('keeps the tail of a chunk larger than the whole buffer', () => {
    const ring = new RingBuffer(4);
    ring.push(buf('abcdefghij'));
    expect(ring.read(0).bytes.toString()).toBe('ghij');
    expect(ring.read(0).dropped).toBe(6);
    expect(ring.cursor).toBe(10);
  });

  it('treats a cursor from the future as nothing new', () => {
    const ring = new RingBuffer(16);
    ring.push(buf('abc'));
    const slice = ring.read(99);
    expect(slice.bytes.length).toBe(0);
    expect(slice.dropped).toBe(0);
  });

  it('reads what is buffered when no cursor is given', () => {
    const ring = new RingBuffer(16);
    ring.push(buf('abc'));
    expect(ring.read().bytes.toString()).toBe('abc');
    expect(ring.read().dropped).toBe(0);
  });

  it('caps a read at maxBytes without counting the remainder as dropped', () => {
    const ring = new RingBuffer(32);
    ring.push(buf('abcdefgh'));
    const slice = ring.read(0, 3);
    expect(slice.bytes.toString()).toBe('abc');
    expect(slice.dropped).toBe(0);
  });
});

describe('readLines', () => {
  const read = (ring: RingBuffer, since?: number) =>
    readLines(ring, since === undefined ? { maxBytes: 4096 } : { since, maxBytes: 4096 });

  it('stops the cursor before an unterminated line so it arrives whole', () => {
    const ring = new RingBuffer(64);
    ring.push(buf('ready\nboot'));
    const first = read(ring, 0);
    expect(first.lines).toEqual(['ready']);
    expect(first.partial).toBe('boot');
    expect(first.cursor).toBe(6);

    ring.push(buf('ing\n'));
    const second = read(ring, first.cursor);
    expect(second.lines).toEqual(['booting']);
    expect(second.partial).toBe('');
  });

  it('rejoins a multi-byte character split across two chunks', () => {
    const ring = new RingBuffer(64);
    const bytes = buf('café\n');
    ring.push(bytes.subarray(0, 4));
    ring.push(bytes.subarray(4));
    expect(read(ring, 0).lines).toEqual(['café']);
  });

  it('terminates a line on a bare carriage return', () => {
    // esptool and avrdude redraw progress with \r and never emit a newline.
    const ring = new RingBuffer(64);
    ring.push(buf('10%\r20%\r'));
    expect(read(ring, 0).lines).toEqual(['10%', '20%']);
  });

  it('does not invent a blank line when CRLF straddles two reads', () => {
    const ring = new RingBuffer(64);
    ring.push(buf('one\r'));
    const first = read(ring, 0);
    expect(first.lines).toEqual(['one']);

    ring.push(buf('\ntwo\n'));
    const second = read(ring, first.cursor);
    expect(second.lines).toEqual(['two']);
  });

  it('surrenders an unterminated run longer than the read cap', () => {
    // Otherwise a board that never emits a newline would pin the cursor forever.
    const ring = new RingBuffer(64);
    ring.push(buf('x'.repeat(20)));
    const result = readLines(ring, { since: 0, maxBytes: 10 });
    expect(result.lines).toEqual([]);
    expect(result.partial).toBe('x'.repeat(10));
    expect(result.cursor).toBe(10);
  });

  it('renders bytes with the session encoding', () => {
    const ring = new RingBuffer(64);
    ring.push(Buffer.from([0x41, 0x42, 0x0a]));
    expect(readLines(ring, { since: 0, maxBytes: 64, encoding: 'hex' }).lines).toEqual(['4142']);
  });
});
