/**
 * Reading and validating a `.uf2` file without trusting it.
 *
 * A UF2 file looks trivial, 512-byte blocks with magic numbers, and the checks
 * that seem obvious are wrong for most real files. Both traps below came from
 * parsing the official downloads, not from the specification:
 *
 * Block numbering is per family, not per file. The universal `blink.uf2` carries
 * an RP2040 image and an RP2350 image in one file, and interleaves them: 1027
 * RP2040 blocks, then all 1017 absolute-family blocks, then the last RP2040 block.
 * That ordering is deliberate. An RP2040 reboots on its final block, so holding it
 * back to the very end keeps the board alive for the whole copy. Blocks therefore
 * have to be grouped by (family, block count) rather than by position.
 *
 * Every RP2350 build starts with a block that declares itself block 0 of 2 and has
 * no block 1. It is the RP2350-E10 erratum workaround, tagged with the
 * `RP2_IGNORE_BLOCK` extension so the bootrom skips it. Counting it as an image
 * would report every RP2350 firmware in existence as truncated.
 *
 * The file is streamed, so a huge file costs time rather than memory.
 */

import fs from 'node:fs/promises';
import { EmbeddedError } from '../../core/errors.js';
import { describeFamily, FAMILY } from './families.js';

export const UF2_BLOCK_SIZE = 512;

const MAGIC_START0 = 0x0a324655;
const MAGIC_START1 = 0x9e5d5157;
const MAGIC_END = 0x0ab16f30;

const FLAG_NOT_MAIN_FLASH = 0x00000001;
const FLAG_FILE_CONTAINER = 0x00001000;
const FLAG_FAMILY_ID_PRESENT = 0x00002000;
const FLAG_EXTENSION_TAGS_PRESENT = 0x00008000;

/** Bytes `04 e3 57 99`: a tag 4 bytes long, of type 0x9957e3. From the Pico SDK's `boot/uf2.h`. */
const EXTENSION_RP2_IGNORE_BLOCK = 0x9957e304;

const MAX_PAYLOAD = 476;
/** The only payload the RP2040 and RP2350 bootroms accept; others are dropped silently. */
export const RP_PAGE_SIZE = 256;

/** Three images of the largest flash these parts address. Past this it is not firmware. */
const MAX_FILE_BYTES = 256 * 1024 * 1024;
const READ_BLOCKS = 256;
const SRAM_BASE = 0x20000000;

export interface Uf2Group {
  /** Undefined when the blocks carry no family id, which older bootloaders accept. */
  family?: number;
  declaredBlocks: number;
  /** Distinct block numbers seen. */
  present: number;
  duplicates: number;
  /** Byte offset just past the last block of this group. */
  endOffset: number;
  minAddress: number;
  /** One past the last byte written. */
  endAddress: number;
  /** Blocks whose payload is not one 256-byte flash page. */
  nonPageBlocks: number;
  /** Every block is marked to be skipped, so this group programs nothing. */
  ignored: boolean;
  /** Loads into RAM, so it runs once and is gone at the next power cycle. */
  ram: boolean;
}

export type Uf2ProblemKind =
  | 'empty'
  | 'too-large'
  | 'not-whole-blocks'
  | 'bad-magic'
  | 'bad-block-number'
  | 'bad-payload-size'
  | 'missing-blocks'
  | 'duplicate-blocks'
  | 'no-usable-blocks';

export interface Uf2Problem {
  kind: Uf2ProblemKind;
  message: string;
}

export interface Uf2Report {
  file: string;
  bytes: number;
  blocks: number;
  /** Every group, in the order each first appears in the file. */
  groups: Uf2Group[];
  /** Families that program something, in file order; skipped blocks do not count. */
  families: number[];
  /** Blocks with no family id. They reach bootloaders that do not check families. */
  blocksWithoutFamily: number;
  /** File-container blocks hold a filesystem payload, not firmware for this tool. */
  fileContainerBlocks: number;
  problems: Uf2Problem[];
}

interface GroupState extends Uf2Group {
  seen: Set<number>;
  usable: number;
}

/** Validates `file` by reading it end to end. Problems are reported, not thrown. */
export async function inspectUf2(file: string): Promise<Uf2Report> {
  const stat = await fs.stat(file);
  const report = emptyReport(file, stat.size);
  if (stat.size === 0) {
    report.problems.push({ kind: 'empty', message: 'The file is empty.' });
    return report;
  }
  if (stat.size > MAX_FILE_BYTES) {
    report.problems.push({
      kind: 'too-large',
      message: `The file is ${stat.size} bytes; no UF2 firmware image is that large.`,
    });
    return report;
  }

  const handle = await fs.open(file, 'r');
  try {
    const walker = new BlockWalker(report);
    const chunk = Buffer.allocUnsafe(READ_BLOCKS * UF2_BLOCK_SIZE);
    let carried = 0;
    let position = 0;
    for (;;) {
      // A read may return short, so whole blocks are reassembled before parsing.
      const { bytesRead } = await handle.read(chunk, carried, chunk.length - carried, position);
      if (bytesRead === 0) break;
      position += bytesRead;
      const available = carried + bytesRead;
      const whole = available - (available % UF2_BLOCK_SIZE);
      for (let at = 0; at < whole; at += UF2_BLOCK_SIZE) walker.block(chunk, at);
      carried = available - whole;
      chunk.copyWithin(0, whole, available);
    }
    walker.finish();
  } finally {
    await handle.close();
  }
  return report;
}

/** Parses one in-memory image; lets a test build an exact file without touching disk. */
export function inspectUf2Buffer(data: Buffer, file = '<buffer>'): Uf2Report {
  const report = emptyReport(file, data.length);
  if (data.length === 0) {
    report.problems.push({ kind: 'empty', message: 'The file is empty.' });
    return report;
  }
  const walker = new BlockWalker(report);
  const whole = data.length - (data.length % UF2_BLOCK_SIZE);
  for (let at = 0; at < whole; at += UF2_BLOCK_SIZE) walker.block(data, at);
  walker.finish();
  return report;
}

function emptyReport(file: string, bytes: number): Uf2Report {
  return {
    file,
    bytes,
    blocks: 0,
    groups: [],
    families: [],
    blocksWithoutFamily: 0,
    fileContainerBlocks: 0,
    problems: [],
  };
}

class BlockWalker {
  private readonly groups = new Map<string, GroupState>();
  private badMagic = 0;
  private firstBadMagic = -1;
  private badNumber = 0;
  private badPayload = 0;
  private index = 0;

  constructor(private readonly report: Uf2Report) {}

  block(data: Buffer, at: number): void {
    const index = this.index++;
    this.report.blocks++;
    if (
      data.readUInt32LE(at) !== MAGIC_START0 ||
      data.readUInt32LE(at + 4) !== MAGIC_START1 ||
      data.readUInt32LE(at + 508) !== MAGIC_END
    ) {
      this.badMagic++;
      if (this.firstBadMagic < 0) this.firstBadMagic = index;
      return;
    }

    const flags = data.readUInt32LE(at + 8);
    const address = data.readUInt32LE(at + 12);
    const payload = data.readUInt32LE(at + 16);
    const blockNo = data.readUInt32LE(at + 20);
    const declared = data.readUInt32LE(at + 24);
    const word = data.readUInt32LE(at + 28);

    if (payload > MAX_PAYLOAD) {
      this.badPayload++;
      return;
    }
    if (blockNo >= declared) {
      this.badNumber++;
      return;
    }

    const container = (flags & FLAG_FILE_CONTAINER) !== 0;
    if (container) this.report.fileContainerBlocks++;
    // In a file container this word is a file size, so it must not read as a family.
    const hasFamily = !container && (flags & FLAG_FAMILY_ID_PRESENT) !== 0;
    if (!hasFamily) this.report.blocksWithoutFamily++;

    const family = hasFamily ? word >>> 0 : undefined;
    const group = this.groupFor(family, declared);
    if (group.seen.has(blockNo)) group.duplicates++;
    else group.seen.add(blockNo);
    group.present = group.seen.size;
    group.endOffset = (index + 1) * UF2_BLOCK_SIZE;
    group.minAddress = Math.min(group.minAddress, address);
    group.endAddress = Math.max(group.endAddress, address + payload);
    if (payload !== RP_PAGE_SIZE) group.nonPageBlocks++;
    if (!isSkipped(data, at, flags, payload)) {
      group.usable++;
      group.ignored = false;
    }
  }

  finish(): void {
    const { report } = this;
    const remainder = report.bytes % UF2_BLOCK_SIZE;
    if (remainder !== 0) {
      report.problems.push({
        kind: 'not-whole-blocks',
        message: `The file ends ${remainder} bytes into a block, so it was cut short.`,
      });
    }
    if (this.badMagic > 0) {
      report.problems.push({
        kind: 'bad-magic',
        message:
          `${this.badMagic} of ${report.blocks} blocks lack the UF2 magic numbers, the first at ` +
          `block ${this.firstBadMagic} (offset ${this.firstBadMagic * UF2_BLOCK_SIZE}). ` +
          'This is not a UF2 file, or it is corrupted.',
      });
    }
    if (this.badNumber > 0) {
      report.problems.push({
        kind: 'bad-block-number',
        message: `${this.badNumber} blocks claim a block number past their own block count.`,
      });
    }
    if (this.badPayload > 0) {
      report.problems.push({
        kind: 'bad-payload-size',
        message: `${this.badPayload} blocks claim a payload over ${MAX_PAYLOAD} bytes.`,
      });
    }

    for (const state of this.groups.values()) {
      const { seen: _seen, usable: _usable, ...group } = state;
      group.ram = group.minAddress >= SRAM_BASE;
      report.groups.push(group);
      if (!group.ignored && group.family !== undefined && !report.families.includes(group.family)) {
        report.families.push(group.family);
      }
      // An all-skipped group declares a count it never meant to fill.
      if (group.ignored) continue;
      const name =
        group.family === undefined ? 'blocks with no family' : describeFamily(group.family);
      if (group.present < group.declaredBlocks) {
        report.problems.push({
          kind: 'missing-blocks',
          message:
            `${name}: only ${group.present} of ${group.declaredBlocks} blocks are present, ` +
            'so the file is truncated and the bootloader would wait for the rest.',
        });
      }
      if (group.duplicates > 0) {
        report.problems.push({
          kind: 'duplicate-blocks',
          message: `${name}: ${group.duplicates} block numbers appear more than once.`,
        });
      }
    }

    if (report.blocks > 0 && !report.groups.some((g) => !g.ignored) && this.badMagic === 0) {
      report.problems.push({
        kind: 'no-usable-blocks',
        message: 'Every block is marked to be skipped, so the file programs nothing.',
      });
    }
  }

  private groupFor(family: number | undefined, declared: number): GroupState {
    const key = `${family ?? 'none'}:${declared}`;
    const existing = this.groups.get(key);
    if (existing) return existing;
    const group: GroupState = {
      declaredBlocks: declared,
      present: 0,
      duplicates: 0,
      endOffset: 0,
      minAddress: Number.MAX_SAFE_INTEGER,
      endAddress: 0,
      nonPageBlocks: 0,
      ignored: true,
      ram: true,
      seen: new Set(),
      usable: 0,
    };
    if (family !== undefined) group.family = family;
    this.groups.set(key, group);
    return group;
  }
}

function isSkipped(data: Buffer, at: number, flags: number, payload: number): boolean {
  if ((flags & FLAG_NOT_MAIN_FLASH) !== 0) return true;
  if ((flags & FLAG_EXTENSION_TAGS_PRESENT) === 0) return false;
  // Extension tags sit word-aligned straight after the payload.
  const tagAt = at + 32 + ((payload + 3) & ~3);
  if (tagAt + 4 > at + 508) return false;
  return data.readUInt32LE(tagAt) === EXTENSION_RP2_IGNORE_BLOCK;
}

/** Whether this report describes a file that may be written to a device at all. */
export function assertUf2Valid(report: Uf2Report): void {
  const first = report.problems[0];
  if (!first) return;
  throw new EmbeddedError('ARTIFACT_INVALID', `\`${report.file}\` is not a usable UF2 file.`, {
    hint: first.message,
    remediation: [
      ...report.problems.slice(1, 4).map((p) => p.message),
      'Rebuild the firmware or download it again: an interrupted copy leaves exactly this.',
    ],
    details: { file: report.file, bytes: report.bytes, problems: report.problems },
  });
}

/** Whether the file carries an image an RP-series bootrom could use. */
export function hasRpFamily(report: Uf2Report): boolean {
  return report.families.some((f) => f >= FAMILY.RP2040 && f <= FAMILY.RP2350_ARM_NS);
}
