/**
 * Synthetic firmware files for the guard tests. None of this is real build output:
 * each builder writes the format from its specification, so a test can place a
 * segment or a record exactly where the guarantee under test needs it.
 */

export function hexRecord(type: number, offset: number, data: readonly number[]): string {
  const bytes = [data.length, offset >> 8, offset & 0xff, type, ...data];
  const sum = bytes.reduce((acc, b) => (acc + b) & 0xff, 0);
  const all = [...bytes, (0x100 - sum) & 0xff];
  return `:${all
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
    .toUpperCase()}`;
}

export const HEX_EOF = ':00000001FF';

export function linearBase(upper: number): string {
  return hexRecord(0x04, 0, [upper >> 8, upper & 0xff]);
}

export function segmentBase(segment: number): string {
  return hexRecord(0x02, 0, [segment >> 8, segment & 0xff]);
}

export function hexFile(...lines: string[]): Uint8Array {
  return Buffer.from(`${lines.join('\n')}\n`, 'latin1');
}

/** Two ordinary records at the start of STM32 flash, then the end. */
export function normalHex(): Uint8Array {
  return hexFile(
    linearBase(0x0800),
    hexRecord(0, 0x0000, Array(16).fill(0xaa)),
    hexRecord(0, 0x0010, Array(16).fill(0xbb)),
    hexRecord(0x05, 0, [0x08, 0x00, 0x00, 0x01]),
    HEX_EOF,
  );
}

export function srecRecord(type: number, address: number, data: readonly number[]): string {
  const width = { 0: 2, 1: 2, 2: 3, 3: 4, 5: 2, 7: 4, 8: 3, 9: 2 }[type] ?? 2;
  const addressBytes: number[] = [];
  for (let i = width - 1; i >= 0; i--) addressBytes.push(Math.floor(address / 256 ** i) & 0xff);
  const bytes = [width + data.length + 1, ...addressBytes, ...data];
  const sum = bytes.reduce((acc, b) => (acc + b) & 0xff, 0);
  const all = [...bytes, ~sum & 0xff];
  return `S${type}${all
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
    .toUpperCase()}`;
}

export interface SegmentSpec {
  type?: number;
  paddr: number | bigint;
  vaddr?: number | bigint;
  /** Bytes of file content. */
  filesz: number;
  memsz?: number;
}

export interface SectionSpec {
  name: string;
  /** Which segment's file content it sits in, at this offset into it. */
  segment?: number;
  offsetInSegment?: number;
  type?: number;
  flags?: number;
  addr: number;
  size: number;
}

export interface ElfSpec {
  wide?: boolean;
  bigEndian?: boolean;
  segments: SegmentSpec[];
  sections?: SectionSpec[];
}

export const PT_LOAD = 1;
export const SHT_PROGBITS = 1;
export const SHT_NOBITS = 8;
export const SHF_ALLOC = 2;

class Writer {
  constructor(
    private readonly view: DataView,
    private readonly little: boolean,
    private readonly wide: boolean,
  ) {}
  u16(at: number, value: number) {
    this.view.setUint16(at, value, this.little);
  }
  u32(at: number, value: number) {
    this.view.setUint32(at, value, this.little);
  }
  word(at: number, value: number | bigint) {
    if (this.wide) this.view.setBigUint64(at, BigInt(value), this.little);
    else this.view.setUint32(at, Number(value), this.little);
  }
}

/** ELF header, program headers, segment contents, then the section table if any. */
export function buildElf(spec: ElfSpec): Uint8Array {
  const wide = spec.wide ?? false;
  const ehsize = wide ? 64 : 52;
  const phent = wide ? 56 : 32;
  const shent = wide ? 64 : 40;
  const phoff = ehsize;
  const dataAt = phoff + spec.segments.length * phent;

  let cursor = dataAt;
  const segmentOffsets = spec.segments.map((segment) => {
    const at = cursor;
    cursor += segment.filesz;
    return at;
  });

  const sections = spec.sections ?? [];
  const names = ['', ...sections.map((s) => s.name), '.shstrtab'];
  const nameOffsets: number[] = [];
  let table = '';
  for (const name of names) {
    nameOffsets.push(table.length);
    table += `${name}\0`;
  }
  const strtabAt = cursor;
  const shoff = sections.length > 0 ? strtabAt + table.length : 0;
  const shnum = sections.length > 0 ? sections.length + 2 : 0;
  const total = sections.length > 0 ? shoff + shnum * shent : cursor;

  const bytes = new Uint8Array(total);
  const view = new DataView(bytes.buffer);
  const out = new Writer(view, !spec.bigEndian, wide);

  bytes.set([0x7f, 0x45, 0x4c, 0x46, wide ? 2 : 1, spec.bigEndian ? 2 : 1, 1]);
  out.u16(16, 2);
  out.u16(18, wide ? 0xf3 : 40);
  out.u32(20, 1);
  out.word(wide ? 32 : 28, phoff);
  out.word(wide ? 40 : 32, shoff);
  out.u16(wide ? 52 : 40, ehsize);
  out.u16(wide ? 54 : 42, phent);
  out.u16(wide ? 56 : 44, spec.segments.length);
  out.u16(wide ? 58 : 46, shent);
  out.u16(wide ? 60 : 48, shnum);
  out.u16(wide ? 62 : 50, sections.length > 0 ? shnum - 1 : 0);

  spec.segments.forEach((segment, index) => {
    const at = phoff + index * phent;
    const offset = segmentOffsets[index] ?? 0;
    const paddr = segment.paddr;
    const vaddr = segment.vaddr ?? paddr;
    const memsz = segment.memsz ?? segment.filesz;
    out.u32(at, segment.type ?? PT_LOAD);
    if (wide) {
      out.word(at + 8, offset);
      out.word(at + 16, vaddr);
      out.word(at + 24, paddr);
      out.word(at + 32, segment.filesz);
      out.word(at + 40, memsz);
    } else {
      out.word(at + 4, offset);
      out.word(at + 8, vaddr);
      out.word(at + 12, paddr);
      out.word(at + 16, segment.filesz);
      out.word(at + 20, memsz);
    }
  });

  if (sections.length > 0) {
    bytes.set(Buffer.from(table, 'latin1'), strtabAt);
    const header = (index: number) => shoff + index * shent;
    const field = (at: number, name: number, type: number, flags: number) => {
      out.u32(at, name);
      out.u32(at + 4, type);
      out.word(at + 8, flags);
    };
    sections.forEach((section, i) => {
      const at = header(i + 1);
      const inSegment = segmentOffsets[section.segment ?? 0] ?? dataAt;
      const offset = inSegment + (section.offsetInSegment ?? 0);
      field(at, nameOffsets[i + 1] ?? 0, section.type ?? SHT_PROGBITS, section.flags ?? SHF_ALLOC);
      out.word(at + (wide ? 16 : 12), section.addr);
      out.word(at + (wide ? 24 : 16), offset);
      out.word(at + (wide ? 32 : 20), section.size);
    });
    const at = header(shnum - 1);
    field(at, nameOffsets[names.length - 1] ?? 0, 3, 0);
    out.word(at + (wide ? 24 : 16), strtabAt);
    out.word(at + (wide ? 32 : 20), table.length);
  }
  return bytes;
}

/** What a real Cortex-M link gives: `.text` and `.data` in flash, `.data` running in RAM. */
export function normalElf(flash = 0x0800_0000): Uint8Array {
  return buildElf({
    segments: [
      { paddr: flash, filesz: 0x100 },
      { paddr: flash + 0x100, vaddr: 0x2000_0000, filesz: 0x20, memsz: 0x80 },
    ],
    sections: [
      { name: '.text', segment: 0, addr: flash, size: 0x100 },
      { name: '.data', segment: 1, addr: 0x2000_0000, size: 0x20, flags: SHF_ALLOC | 1 },
    ],
  });
}
