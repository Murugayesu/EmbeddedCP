/**
 * Address ranges from an ELF file, read as a programmer would read it.
 *
 * Programmers place PT_LOAD segments by physical address, so that is the answer here:
 * initialised data has its RAM address as the virtual one and its flash copy as the
 * physical one. Two things widen that, each because a tool would otherwise slip past:
 *
 * - When every physical address is zero, OpenOCD falls back to the virtual addresses,
 *   so those are reported as well. [R] from memory of `src/target/image.c`.
 * - How CubeProgrammer reads an ELF is not documented, so every allocated section with
 *   bytes in the file is reported at its own address too, wherever a segment puts them.
 *
 * Segment virtual addresses are otherwise ignored on purpose: an STM32's initialised
 * CCM RAM has a virtual address of 0x1000xxxx, which means nothing on that chip. Its
 * section address is the same number, so that range is marked `loadedElsewhere`, and
 * `findProtectedWrites` knows not to hold it against a chip that may not have that
 * memory at all.
 *
 * Every field comes from an untrusted file, so offsets are checked before any read,
 * and all arithmetic is on bigints: on ELF64 a sum of two fields can overflow a double.
 * Each section is compared with each segment, so both tables are capped. Past a cap the
 * file is refused: reading only part of a table would be a way round this check.
 */

import { ADDRESS_SPACE, malformed, type SectionSpan, type WriteRange } from './ranges.js';

const PT_LOAD = 1;
const SHT_NULL = 0;
const SHT_STRTAB = 3;
const SHT_NOBITS = 8;
const SHF_ALLOC = 2n;
/** The count lives elsewhere when it reads this; no firmware has that many segments. */
const PN_XNUM = 0xffff;
/** Far past any linked firmware, which has tens of each. */
const MAX_PROGRAM_HEADERS = 256;
const MAX_SECTION_HEADERS = 4096;
const MAX_SECTION_NAME = 64;
/** Names reach error text a model reads and a person may paste, so they stay plain. */
const PLAIN_NAME = /^[A-Za-z0-9_.$][A-Za-z0-9_.$-]*$/;

interface Layout {
  wide: boolean;
  headerSize: number;
  phoff: number;
  shoff: number;
  phentsize: number;
  phnum: number;
  shentsize: number;
  shnum: number;
  shstrndx: number;
  /**
   * The one program and section header size the format defines. OpenOCD ignores
   * `e_phentsize` and steps by its own struct size, so a file declaring any other size
   * shows this reader one set of segments and OpenOCD another. Only the standard size
   * is accepted.
   */
  phent: number;
  shent: number;
  ph: { offset: number; vaddr: number; paddr: number; filesz: number };
  sh: { flags: number; addr: number; offset: number; size: number };
}

const ELF32: Layout = {
  wide: false,
  headerSize: 52,
  phoff: 28,
  shoff: 32,
  phentsize: 42,
  phnum: 44,
  shentsize: 46,
  shnum: 48,
  shstrndx: 50,
  phent: 32,
  shent: 40,
  ph: { offset: 4, vaddr: 8, paddr: 12, filesz: 16 },
  sh: { flags: 8, addr: 12, offset: 16, size: 20 },
};

const ELF64: Layout = {
  wide: true,
  headerSize: 64,
  phoff: 32,
  shoff: 40,
  phentsize: 54,
  phnum: 56,
  shentsize: 58,
  shnum: 60,
  shstrndx: 62,
  phent: 56,
  shent: 64,
  ph: { offset: 8, vaddr: 16, paddr: 24, filesz: 32 },
  sh: { flags: 8, addr: 16, offset: 24, size: 32 },
};

/** Bounds-checked reads: every access to the file goes through here. */
class Reader {
  private readonly view: DataView;
  readonly size: number;

  constructor(
    bytes: Uint8Array,
    private readonly little: boolean,
    private readonly wide: boolean,
    readonly label: string,
  ) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.size = bytes.byteLength;
  }

  private need(at: number, length: number): void {
    if (at < 0 || at + length > this.size) throw malformed(this.label, 'is truncated');
  }

  u8(at: number): number {
    this.need(at, 1);
    return this.view.getUint8(at);
  }

  u16(at: number): number {
    this.need(at, 2);
    return this.view.getUint16(at, this.little);
  }

  u32(at: number): number {
    this.need(at, 4);
    return this.view.getUint32(at, this.little);
  }

  /** An address, offset or size: 4 bytes on ELF32 and 8 on ELF64. */
  word(at: number): bigint {
    if (!this.wide) return BigInt(this.u32(at));
    this.need(at, 8);
    return this.view.getBigUint64(at, this.little);
  }

  /** Whether a span taken from the file lies inside it. */
  holds(offset: bigint, length: bigint): boolean {
    return offset + length <= BigInt(this.size);
  }
}

interface Load {
  index: number;
  offset: bigint;
  size: bigint;
  paddr: bigint;
  vaddr: bigint;
}

interface Section {
  name?: string;
  index: number;
  address: bigint;
  offset: bigint;
  size: bigint;
}

function openImage(bytes: Uint8Array, label: string): { reader: Reader; layout: Layout } {
  const magic = bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46;
  if (!magic) throw malformed(label, 'is not an ELF file');
  const elfClass = bytes[4];
  const encoding = bytes[5];
  if (elfClass !== 1 && elfClass !== 2) throw malformed(label, 'has an unknown ELF class');
  if (encoding !== 1 && encoding !== 2) throw malformed(label, 'has an unknown ELF byte order');
  if (bytes[6] !== 1) throw malformed(label, 'has an unknown ELF version');
  const layout = elfClass === 1 ? ELF32 : ELF64;
  if (bytes.byteLength < layout.headerSize) throw malformed(label, 'is truncated');
  return { reader: new Reader(bytes, encoding === 1, layout.wide, label), layout };
}

/** Segments that put bytes in memory; one with nothing in the file writes nothing. */
function readLoads(reader: Reader, layout: Layout): Load[] {
  const phoff = reader.word(layout.phoff);
  const entry = reader.u16(layout.phentsize);
  const count = reader.u16(layout.phnum);
  if (count === PN_XNUM) throw malformed(reader.label, 'has an extended segment count');
  if (count > MAX_PROGRAM_HEADERS) {
    throw malformed(reader.label, `has ${count} program headers, more than any firmware`);
  }
  if (count > 0 && entry !== layout.phent) {
    throw malformed(reader.label, `has ${entry}-byte program headers, not ${layout.phent}`);
  }
  if (!reader.holds(phoff, BigInt(count) * BigInt(entry))) {
    throw malformed(reader.label, 'is truncated: its program headers run past the end');
  }

  const loads: Load[] = [];
  for (let index = 0; index < count; index++) {
    const at = Number(phoff) + index * entry;
    if (reader.u32(at) !== PT_LOAD) continue;
    const size = reader.word(at + layout.ph.filesz);
    if (size === 0n) continue;
    const offset = reader.word(at + layout.ph.offset);
    if (!reader.holds(offset, size)) {
      throw malformed(reader.label, `is truncated: segment ${index} runs past the end`);
    }
    loads.push({
      index,
      offset,
      size,
      paddr: reader.word(at + layout.ph.paddr),
      vaddr: reader.word(at + layout.ph.vaddr),
    });
  }
  return loads;
}

/** A name a person can be told to pass to objcopy, or nothing. */
function sectionName(reader: Reader, tableAt: bigint, tableSize: bigint, nameAt: number) {
  if (BigInt(nameAt) >= tableSize) return undefined;
  const start = Number(tableAt) + nameAt;
  const end = Math.min(Number(tableAt + tableSize), start + MAX_SECTION_NAME + 1);
  let name = '';
  for (let at = start; at < end; at++) {
    const byte = reader.u8(at);
    if (byte === 0) return PLAIN_NAME.test(name) ? name : undefined;
    name += String.fromCharCode(byte);
  }
  return undefined;
}

function readSections(reader: Reader, layout: Layout): Section[] {
  const shoff = reader.word(layout.shoff);
  const entry = reader.u16(layout.shentsize);
  const count = reader.u16(layout.shnum);
  // A stripped file has no table, and the segments are the primary answer anyway.
  if (shoff === 0n) return [];
  // With a table present, zero means the real count is stored in its first entry.
  if (count === 0) throw malformed(reader.label, 'has an extended section count');
  if (count > MAX_SECTION_HEADERS) {
    throw malformed(reader.label, `has ${count} section headers, more than any firmware`);
  }
  if (entry !== layout.shent) {
    throw malformed(reader.label, `has ${entry}-byte section headers, not ${layout.shent}`);
  }
  if (!reader.holds(shoff, BigInt(count) * BigInt(entry))) {
    throw malformed(reader.label, 'is truncated: its section headers run past the end');
  }
  const header = (index: number) => Number(shoff) + index * entry;

  const stringIndex = reader.u16(layout.shstrndx);
  let names: { at: bigint; size: bigint } | undefined;
  if (stringIndex < count && reader.u32(header(stringIndex) + 4) === SHT_STRTAB) {
    const at = reader.word(header(stringIndex) + layout.sh.offset);
    const size = reader.word(header(stringIndex) + layout.sh.size);
    if (reader.holds(at, size)) names = { at, size };
  }

  const sections: Section[] = [];
  for (let index = 0; index < count; index++) {
    const at = header(index);
    const type = reader.u32(at + 4);
    if (type === SHT_NULL || type === SHT_NOBITS) continue;
    const offset = reader.word(at + layout.sh.offset);
    const size = reader.word(at + layout.sh.size);
    if (!reader.holds(offset, size)) {
      throw malformed(reader.label, `is truncated: section ${index} runs past the end`);
    }
    if (size === 0n || (reader.word(at + layout.sh.flags) & SHF_ALLOC) === 0n) continue;
    const name = names && sectionName(reader, names.at, names.size, reader.u32(at));
    sections.push({
      index,
      address: reader.word(at + layout.sh.addr),
      offset,
      size,
      ...(name === undefined ? {} : { name }),
    });
  }
  return sections;
}

function span(reader: Reader, start: bigint, size: bigint): { start: number; end: number } {
  const end = start + size;
  if (end > BigInt(ADDRESS_SPACE)) {
    throw malformed(reader.label, 'writes above 4 GiB, which no chip these tools flash has');
  }
  return { start: Number(start), end: Number(end) };
}

function inside(section: Section, load: Load): boolean {
  return section.offset >= load.offset && section.offset + section.size <= load.offset + load.size;
}

function loadRange(reader: Reader, load: Load, base: bigint, sections: Section[]): WriteRange {
  const spans: SectionSpan[] = [];
  for (const section of sections) {
    if (section.name === undefined || !inside(section, load)) continue;
    const where = span(reader, base + (section.offset - load.offset), section.size);
    spans.push({ name: section.name, ...where });
  }
  return {
    ...span(reader, base, load.size),
    origin: `PT_LOAD segment ${load.index}`,
    sections: spans,
  };
}

export function elfRegions(bytes: Uint8Array, label: string): WriteRange[] {
  const { reader, layout } = openImage(bytes, label);
  const loads = readLoads(reader, layout);
  if (loads.length === 0) throw malformed(label, 'has no loadable data');
  const sections = readSections(reader, layout);

  const ranges = loads.map((load) => loadRange(reader, load, load.paddr, sections));
  if (loads.every((load) => load.paddr === 0n)) {
    for (const load of loads) ranges.push(loadRange(reader, load, load.vaddr, sections));
  }
  const loaded = [...ranges];
  for (const section of sections) {
    const where = span(reader, section.address, section.size);
    if (loaded.some((range) => range.start <= where.start && where.end <= range.end)) continue;
    const name = section.name;
    ranges.push({
      ...where,
      origin: `section ${name ?? `number ${section.index}`}`,
      sections: name === undefined ? [] : [{ name, ...where }],
      ...(loads.some((load) => inside(section, load)) ? { loadedElsewhere: true } : {}),
    });
  }
  return ranges;
}
