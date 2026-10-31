/**
 * Address ranges from the two text formats, Intel HEX and Motorola S-record.
 *
 * `src/adapters/arduino/chip/intel-hex.ts` is a reader for comparing images. This one
 * answers a different question, what could this file make a programmer write, and
 * programmers do not agree. So it reports an address only where every reader lands on
 * the same one, and refuses the file otherwise. Refusing costs nothing real: these
 * are the shapes no toolchain writes, because objcopy and its like put an address
 * record at every 64 KiB boundary. [R] All of what follows is from reading the sources
 * of OpenOCD's `image.c`, GNU BFD's `ihex.c` and probe-rs; none of them was run.
 *
 * - OpenOCD keeps a running address and replaces only its low 16 bits on each data
 *   record, so bytes that reach a 64 KiB boundary carry into the next record's upper
 *   half. probe-rs does not carry, and the specification wraps inside the segment.
 *   Hence a record may end on a boundary, which is routine, but may not cross one, and
 *   the next data record must follow an address record.
 * - GNU BFD adds the extended linear and extended segment bases. OpenOCD and probe-rs
 *   take whichever came last. So data may not sit where those two sums differ.
 * - OpenOCD drops the low 16 bits of a segment base, so a segment must be a multiple of
 *   64 KiB.
 * - Some tools stop at the end marker and OpenOCD carries on, clearing its address as
 *   it does, so nothing may follow one. A file with no end marker is truncated.
 * - OpenOCD splits lines on LF alone and reads one record from each, so a record behind
 *   a lone CR does not exist for it. A lone CR is therefore not a line end here.
 */

import { malformed, RecordRuns, type WriteRange } from './ranges.js';

const HEX_LINE = /^:(?:[0-9A-Fa-f]{2}){5,}$/;
const SREC_LINE = /^S[0-9](?:[0-9A-Fa-f]{2}){3,}$/;
/** One count byte caps a record, so anything longer is not a record. */
const MAX_HEX_LINE = 1 + 2 * (5 + 255);
const MAX_SREC_LINE = 2 + 2 * 256;
const SEGMENT_SIZE = 0x1_0000;
/** Paragraphs in 64 KiB, less one: the bits a whole-64-KiB segment number has clear. */
const SEGMENT_LOW_BITS = 0x0fff;

function textLines(bytes: Uint8Array): string[] {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return buffer.toString('latin1').split(/\r?\n/);
}

function decode(hex: string): Uint8Array {
  return Buffer.from(hex, 'hex');
}

function byteSum(bytes: Uint8Array): number {
  let sum = 0;
  for (const byte of bytes) sum = (sum + byte) & 0xff;
  return sum;
}

function word(bytes: Uint8Array, at: number): number {
  return ((bytes[at] ?? 0) << 8) | (bytes[at + 1] ?? 0);
}

/** Where a HEX file's address records have left things. */
interface HexAddressing {
  linear: number;
  segment: number;
  segmentCameLast: boolean;
  /** The last data ended on a 64 KiB boundary, so what follows must set its own base. */
  onBoundary: boolean;
}

/** The base of a data record, once every reader agrees on it. */
function agreedBase(
  state: HexAddressing,
  offset: number,
  count: number,
  label: string,
  at: string,
): number {
  if (offset + count > SEGMENT_SIZE) {
    throw malformed(label, `has a record on ${at} that crosses a 64 KiB boundary`);
  }
  if (state.onBoundary) {
    throw malformed(label, `has a record on ${at} that follows a 64 KiB boundary with no address`);
  }
  const lastSet = state.segmentCameLast ? state.segment : state.linear;
  if (lastSet !== state.linear + state.segment) {
    throw malformed(label, `has a record on ${at} under both segment and linear addresses`);
  }
  return lastSet;
}

export function intelHexRegions(bytes: Uint8Array, label: string): WriteRange[] {
  const runs = new RecordRuns(label);
  const state: HexAddressing = {
    linear: 0,
    segment: 0,
    segmentCameLast: false,
    onBoundary: false,
  };
  let sawEof = false;

  for (const [index, raw] of textLines(bytes).entries()) {
    const line = raw.trim();
    if (line.length === 0) continue;
    const at = `line ${index + 1}`;
    if (line.length > MAX_HEX_LINE || !HEX_LINE.test(line)) {
      throw malformed(label, `has something other than an Intel HEX record on ${at}`);
    }
    const record = decode(line.slice(1));
    const count = record[0] ?? 0;
    const offset = word(record, 1);
    const type = record[3];
    if (record.length !== count + 5) {
      throw malformed(label, `has a record on ${at} whose length does not match its count`);
    }
    if (byteSum(record) !== 0) throw malformed(label, `fails its checksum on ${at}`);
    if (sawEof) throw malformed(label, `has a record after its end-of-file record, on ${at}`);

    switch (type) {
      case 0x00: {
        if (count === 0) break;
        const base = agreedBase(state, offset, count, label, at);
        runs.add(base + offset, count, index + 1);
        state.onBoundary = offset + count === SEGMENT_SIZE;
        break;
      }
      case 0x01:
        sawEof = true;
        break;
      case 0x02: {
        if (count !== 2) throw malformed(label, `has a bad segment address record on ${at}`);
        const segment = word(record, 4);
        if ((segment & SEGMENT_LOW_BITS) !== 0) {
          throw malformed(label, `has a segment address that is not 64 KiB aligned on ${at}`);
        }
        state.segment = segment * 16;
        state.segmentCameLast = true;
        state.onBoundary = false;
        break;
      }
      case 0x04:
        if (count !== 2) throw malformed(label, `has a bad linear address record on ${at}`);
        state.linear = word(record, 4) * SEGMENT_SIZE;
        state.segmentCameLast = false;
        state.onBoundary = false;
        break;
      case 0x03:
      case 0x05:
        // Where execution starts, not where data lands.
        break;
      default:
        throw malformed(label, `has an unknown record type on ${at}`);
    }
  }
  if (!sawEof) throw malformed(label, 'is truncated: it has no end-of-file record');
  return runs.ranges();
}

/** Address width by record type, and whether the record carries data. */
const SREC_TYPES: Readonly<Record<string, { width: number; data: boolean; end: boolean }>> = {
  '0': { width: 2, data: false, end: false },
  '1': { width: 2, data: true, end: false },
  '2': { width: 3, data: true, end: false },
  '3': { width: 4, data: true, end: false },
  '5': { width: 2, data: false, end: false },
  '6': { width: 3, data: false, end: false },
  '7': { width: 4, data: false, end: true },
  '8': { width: 3, data: false, end: true },
  '9': { width: 2, data: false, end: true },
};

export function srecRegions(bytes: Uint8Array, label: string): WriteRange[] {
  const runs = new RecordRuns(label);
  let sawEnd = false;

  for (const [index, raw] of textLines(bytes).entries()) {
    const line = raw.trim();
    if (line.length === 0) continue;
    const at = `line ${index + 1}`;
    if (line.length > MAX_SREC_LINE || !SREC_LINE.test(line)) {
      throw malformed(label, `has something other than an S-record on ${at}`);
    }
    const kind = SREC_TYPES[line.charAt(1)];
    if (!kind) throw malformed(label, `has an unknown record type on ${at}`);
    const record = decode(line.slice(2));
    const count = record[0] ?? 0;
    const length = count - kind.width - 1;
    if (record.length !== count + 1 || length < 0) {
      throw malformed(label, `has a record on ${at} whose length does not match its count`);
    }
    if (byteSum(record) !== 0xff) throw malformed(label, `fails its checksum on ${at}`);
    if (sawEnd) throw malformed(label, `has a record after its termination record, on ${at}`);

    if (kind.end) sawEnd = true;
    if (!kind.data || length === 0) continue;
    let address = 0;
    for (let i = 0; i < kind.width; i++) address = address * 256 + (record[1 + i] ?? 0);
    // Each record carries a whole address, so nothing carries over between records, but
    // one that outruns its own width either wraps or does not, depending on the reader.
    if (address + length > 256 ** kind.width) {
      throw malformed(label, `has a record on ${at} that runs past the top of its addresses`);
    }
    runs.add(address, length, index + 1);
  }
  if (!sawEnd) throw malformed(label, 'is truncated: it has no termination record');
  return runs.ranges();
}
