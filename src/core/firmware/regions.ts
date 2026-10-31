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

function isHexDigits(bytes: Uint8Array, from: number): boolean {
  if (bytes.length < SNIFF_BYTES) return false;
  for (let i = from; i < SNIFF_BYTES; i++) {
    if (!/[0-9A-Fa-f]/.test(String.fromCharCode(bytes[i] ?? 0))) return false;
  }
  return true;
}

/** What the first bytes say, using the same tests OpenOCD applies. */
export function sniffFirmware(bytes: Uint8Array): FirmwareKind | undefined {
  if (bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46) {
    return 'elf';
  }
  if (bytes[0] === 0x3a && isHexDigits(bytes, 1)) return 'ihex';
  const type = bytes[1] ?? 0;
  if (bytes[0] === 0x53 && type >= 0x30 && type <= 0x39 && isHexDigits(bytes, 2)) return 'srec';
  return undefined;
}

function assertContent(bytes: Uint8Array, kind: FirmwareKind, label: string): void {
  const found = sniffFirmware(bytes);
  if (found === undefined || found === kind) return;
  throw new EmbeddedError(
    'ARTIFACT_INVALID',
    `${label} is named as ${KIND_NAMES[kind]}, but it holds ${KIND_NAMES[found]}.`,
    {
      hint: 'Some programmers go by the content and some by the name, so the addresses it would write depend on the tool.',
      remediation: ['Give the file the extension that matches what it holds.'],
      details: { file: label, named: kind, found },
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
