/**
 * Given a firmware file, the address ranges it would write.
 *
 * A `.bin` goes where its address argument says, but ELF, HEX and S-record files carry
 * their own addresses, so an argument check says nothing about them. This reads the
 * file itself. A file's extension is not taken on trust either: OpenOCD identifies an
 * image by its first bytes, so an ELF named `.bin` would be loaded as an ELF, with
 * addresses this module never saw. Content that disagrees with the name is refused.
 *
 * Reading the whole file is deliberate, and it happens on every call, a dry run
 * included. There is still a gap between this read and the tool's own. Closing it
 * would take a private copy of every image; a file changing in that window is outside
 * what this check promises.
 */

import fs from 'node:fs/promises';
import { EmbeddedError } from '../errors.js';
import { elfRegions } from './elf.js';
import type { WriteRange } from './ranges.js';
import { ADDRESS_SPACE, malformed } from './ranges.js';
import { intelHexRegions, srecRegions } from './records.js';

export type { SectionSpan, WriteRange } from './ranges.js';

export type FirmwareKind = 'elf' | 'ihex' | 'srec' | 'bin';

export interface FirmwareRegions {
  kind: FirmwareKind;
  ranges: WriteRange[];
}

const KIND_BY_EXTENSION: Readonly<Record<string, FirmwareKind>> = {
  '.elf': 'elf',
  '.hex': 'ihex',
  '.srec': 'srec',
  '.s19': 'srec',
  '.bin': 'bin',
};

const KIND_NAMES: Readonly<Record<FirmwareKind, string>> = {
  elf: 'an ELF file',
  ihex: 'Intel HEX',
  srec: 'an S-record file',
  bin: 'a raw binary',
};

/** Debug info makes ELFs large, but not this large; the whole file is held in memory. */
const MAX_PARSED_BYTES = 256 * 1024 * 1024;
/** As many bytes as it takes to recognise a format, which is what OpenOCD looks at. */
const SNIFF_BYTES = 9;

function baseName(file: string): string {
  return file.split(/[\\/]/).pop() ?? file;
}

const char = (bytes: Uint8Array, at: number) => String.fromCharCode(bytes[at] ?? 0);
const isHex = (bytes: Uint8Array, at: number) => /^[0-9A-Fa-f]$/.test(char(bytes, at));

/**
 * What the first bytes say, by OpenOCD's own autodetection in `image.c`, test for test:
 * `:`, six hex digits, `0` and a record type from 0 to 5 is Intel HEX; `S`, a digit from
 * 0 to 8 and two more hex digits is S-records. [R] from OpenOCD's source, not run.
 *
 * A test looser or stricter than OpenOCD's is not a matter of taste. When this one
 * called a file raw and OpenOCD called it records, OpenOCD wrote addresses the guard had
 * never seen: a `.bin` starting `S001FE` then an S3 record reached nRF52 UICR.
 */
export function sniffFirmware(bytes: Uint8Array): FirmwareKind | undefined {
  if (bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46) {
    return 'elf';
  }
  // OpenOCD reads nine bytes and refuses a shorter file outright.
  if (bytes.length < SNIFF_BYTES) return undefined;
  const at = (i: number) => char(bytes, i);
  const hexAt = (...positions: number[]) => positions.every((i) => isHex(bytes, i));
  if (at(0) === ':' && hexAt(1, 2, 3, 4, 5, 6) && at(7) === '0' && at(8) >= '0' && at(8) <= '5') {
    return 'ihex';
  }
  if (at(0) === 'S' && hexAt(1, 2, 3) && at(1) >= '0' && at(1) <= '8') return 'srec';
  return undefined;
}

/**
 * The name and the content must agree, in both directions. Some programmers go by the
 * name and OpenOCD goes by the content, so a disagreement means the guard and the tool
 * would read different addresses:
 * - A raw binary may not start like any other format. It is refused even on a first
 *   `S` or `:`, a margin beyond OpenOCD's exact test, because a raw image has no reason
 *   to start with either.
 * - A record or ELF file must start like one, or OpenOCD would write it as raw bytes.
 */
function assertContent(bytes: Uint8Array, kind: FirmwareKind, label: string): void {
  const found = sniffFirmware(bytes);
  if (found === kind) return;
  const startsLikeRecords = bytes[0] === 0x53 || bytes[0] === 0x3a;
  if (kind === 'bin' && found === undefined && !startsLikeRecords) return;

  const holds =
    found !== undefined
      ? KIND_NAMES[found]
      : kind === 'bin'
        ? 'text that starts like a record file'
        : 'no recognisable header, so OpenOCD would write it as raw bytes';
  throw new EmbeddedError(
    'ARTIFACT_INVALID',
    `${label} is named as ${KIND_NAMES[kind]}, but it holds ${holds}.`,
    {
      hint: 'Some programmers go by the content and some by the name, so the addresses it would write depend on the tool.',
      remediation: [
        'Give the file the extension that matches what it holds.',
        'A record file must start with its first record: no blank line, comment or byte-order mark before it.',
      ],
      details: { file: label, named: kind, found: found ?? 'unrecognised' },
    },
  );
}

function kindOf(extension: string): FirmwareKind {
  const kind = KIND_BY_EXTENSION[extension.toLowerCase()];
  if (kind) return kind;
  throw new EmbeddedError(
    'ARTIFACT_INVALID',
    `There is no way to tell what a ${extension} file would write.`,
    {
      remediation: [`Use one of: ${Object.keys(KIND_BY_EXTENSION).join(', ')}.`],
      details: { extension },
    },
  );
}

/** A raw image covers every byte from its address on, not just the address. */
function binRange(address: string | undefined, size: number, label: string): WriteRange {
  const start = address === undefined ? Number.NaN : Number.parseInt(address, 16);
  if (Number.isNaN(start)) {
    throw new EmbeddedError('ADDRESS_INVALID', `${label} is a raw binary with no load address.`, {
      remediation: ['Pass `address`, or flash the .elf the build produced.'],
      details: { file: label },
    });
  }
  return {
    start,
    end: Math.min(start + size, ADDRESS_SPACE),
    origin: 'the whole file',
    sections: [],
  };
}

/** The parse alone, for bytes already in memory. Not for a `.bin`, which needs its address. */
export function regionsFromBytes(
  bytes: Uint8Array,
  extension: string,
  label: string,
): FirmwareRegions {
  const kind = kindOf(extension);
  assertContent(bytes, kind, label);
  let ranges: WriteRange[] = [];
  if (kind === 'elf') ranges = elfRegions(bytes, label);
  if (kind === 'ihex') ranges = intelHexRegions(bytes, label);
  if (kind === 'srec') ranges = srecRegions(bytes, label);
  if (ranges.length === 0 && kind !== 'bin') throw malformed(label, 'holds no data to write');
  return { kind, ranges };
}

async function readHead(file: string): Promise<Uint8Array> {
  const handle = await fs.open(file, 'r');
  try {
    const head = Buffer.alloc(SNIFF_BYTES);
    const { bytesRead } = await handle.read(head, 0, SNIFF_BYTES, 0);
    return head.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

export async function firmwareRegions(
  file: string,
  extension: string,
  address?: string,
): Promise<FirmwareRegions> {
  const label = baseName(file);
  const kind = kindOf(extension);
  const { size } = await fs.stat(file);
  if (kind === 'bin') {
    assertContent(await readHead(file), kind, label);
    return { kind, ranges: [binRange(address, size, label)] };
  }
  if (size > MAX_PARSED_BYTES) {
    throw malformed(label, `is ${size} bytes, too large to inspect`);
  }
  return regionsFromBytes(await fs.readFile(file), extension, label);
}
