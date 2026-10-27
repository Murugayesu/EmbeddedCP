/**
 * A small Intel HEX reader.
 *
 * Two files reach this server in Intel HEX: the stock bootloader a core ships
 * (`bootloaders/optiboot/optiboot_atmega328.hex`) and the flash image avrdude
 * reads back from a board. Both are compared byte for byte, so the parser has
 * to be exact about addresses, including the extended address records an
 * ATmega2560's 256 KiB of flash needs, and has to refuse a corrupt record
 * rather than guess: a checksum error read as data would show up as a
 * "modified bootloader" and send the user hunting for a fault that is not there.
 *
 * Text-mode Intel HEX is used for the read-back rather than raw binary on
 * purpose: avrdude opens a raw file in binary mode only when built with
 * WIN32NATIVE, and a text-mode raw file would turn every 0x0A byte into 0x0D 0x0A.
 */

import { EmbeddedError } from '../../../core/errors.js';

export interface HexChunk {
  address: number;
  data: Uint8Array;
}

export interface HexImage {
  /** Data records in file order, already placed at their absolute addresses. */
  chunks: HexChunk[];
  /** Lowest address holding data; undefined for a file with no data records. */
  minAddress?: number;
  /** One past the highest address holding data; 0 when there is none. */
  endAddress: number;
  /** Number of data bytes, counting an address written twice once per write. */
  byteCount: number;
}

const RECORD = /^:([0-9A-Fa-f]{2})([0-9A-Fa-f]{4})([0-9A-Fa-f]{2})([0-9A-Fa-f]*)([0-9A-Fa-f]{2})$/;

export function parseIntelHex(text: string, label = 'Intel HEX file'): HexImage {
  const chunks: HexChunk[] = [];
  let base = 0;
  let minAddress: number | undefined;
  let endAddress = 0;
  let byteCount = 0;
  let sawEof = false;

  const lines = text.split(/\r?\n|\r/);
  for (const [index, raw] of lines.entries()) {
    const line = raw.trim();
    if (line.length === 0) continue;
    if (sawEof) break;
    const lineNo = index + 1;
    const m = RECORD.exec(line);
    if (!m) throw hexError(label, lineNo, 'is not an Intel HEX record');

    const length = Number.parseInt(m[1] ?? '', 16);
    const offset = Number.parseInt(m[2] ?? '', 16);
    const type = Number.parseInt(m[3] ?? '', 16);
    const payload = m[4] ?? '';
    if (payload.length !== length * 2) {
      throw hexError(
        label,
        lineNo,
        `declares ${length} data bytes but carries ${payload.length / 2}`,
      );
    }

    const bytes = hexBytes(line.slice(1));
    const sum = bytes.reduce((acc, b) => (acc + b) & 0xff, 0);
    if (sum !== 0) throw hexError(label, lineNo, 'fails its checksum');
    const data = bytes.slice(4, 4 + length);

    switch (type) {
      case 0x00: {
        const address = base + offset;
        chunks.push({ address, data });
        if (length > 0) {
          minAddress = minAddress === undefined ? address : Math.min(minAddress, address);
          endAddress = Math.max(endAddress, address + length);
          byteCount += length;
        }
        break;
      }
      case 0x01:
        sawEof = true;
        break;
      case 0x02:
        // Extended segment address: the value is a paragraph number.
        base = word(data, label, lineNo) * 16;
        break;
      case 0x04:
        base = word(data, label, lineNo) * 0x10000;
        break;
      case 0x03:
      case 0x05:
        // Start addresses say where execution begins, not where data lives.
        break;
      default:
        throw hexError(label, lineNo, `has unknown record type 0x${type.toString(16)}`);
    }
  }

  return { chunks, ...(minAddress === undefined ? {} : { minAddress }), endAddress, byteCount };
}

/**
 * Lays the image out over `size` bytes of erased flash.
 *
 * `covered` marks the bytes the file actually defines, which is what lets a
 * comparison tell "this byte differs from the stock bootloader" apart from
 * "the stock file says nothing about this byte".
 */
export function fillImage(
  hex: HexImage,
  size: number,
): { bytes: Uint8Array; covered: Uint8Array; outside: number } {
  const bytes = new Uint8Array(size).fill(0xff);
  const covered = new Uint8Array(size);
  let outside = 0;
  for (const chunk of hex.chunks) {
    for (let i = 0; i < chunk.data.length; i++) {
      const address = chunk.address + i;
      if (address >= size) {
        outside++;
        continue;
      }
      bytes[address] = chunk.data[i] ?? 0xff;
      covered[address] = 1;
    }
  }
  return { bytes, covered, outside };
}

function hexBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function word(data: Uint8Array, label: string, lineNo: number): number {
  if (data.length !== 2) throw hexError(label, lineNo, 'has an address record without 2 bytes');
  return ((data[0] ?? 0) << 8) | (data[1] ?? 0);
}

function hexError(label: string, lineNo: number, problem: string): EmbeddedError {
  return new EmbeddedError('ARTIFACT_INVALID', `Line ${lineNo} of the ${label} ${problem}.`, {
    remediation: ['The file is corrupt or not Intel HEX; nothing was compared against it.'],
    details: { file: label, line: lineNo },
  });
}
