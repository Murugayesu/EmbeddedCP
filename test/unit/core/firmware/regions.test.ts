/**
 * What a firmware file would write, read from synthetic files built to the format
 * specifications. Nothing here runs a programmer or opens a port.
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isEmbeddedError } from '../../../../src/core/errors.js';
import {
  firmwareRegions,
  regionsFromBytes,
  sniffFirmware,
} from '../../../../src/core/firmware/regions.js';
import {
  buildElf,
  HEX_EOF,
  hexFile,
  hexRecord,
  linearBase,
  normalElf,
  normalHex,
  SHF_ALLOC,
  SHT_NOBITS,
  segmentBase,
  srecRecord,
} from './builders.js';

const spans = (bytes: Uint8Array, ext: string) =>
  regionsFromBytes(bytes, ext, 'test').ranges.map((r) => [r.start, r.end]);

function refusal(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    if (isEmbeddedError(err)) return err.code;
    throw err;
  }
  return 'no error';
}

describe('Intel HEX', () => {
  it('folds consecutive records into one range', () => {
    expect(spans(normalHex(), '.hex')).toEqual([[0x0800_0000, 0x0800_0020]]);
  });

  it('applies an extended linear address to every record after it', () => {
    const file = hexFile(
      hexRecord(0, 0x0000, [1, 2]),
      linearBase(0x1fff),
      hexRecord(0, 0xc000, [3, 4]),
      HEX_EOF,
    );
    expect(spans(file, '.hex')).toEqual([
      [0x0000, 0x0002],
      [0x1fff_c000, 0x1fff_c002],
    ]);
  });

  it('applies an extended segment address as a paragraph number', () => {
    const file = hexFile(segmentBase(0x1000), hexRecord(0, 0x0100, [1, 2, 3, 4]), HEX_EOF);
    expect(spans(file, '.hex')).toEqual([[0x1_0100, 0x1_0104]]);
  });

  it('refuses a record that wraps at 4 GiB rather than losing the bytes past the top', () => {
    const file = hexFile(linearBase(0xffff), hexRecord(0, 0xfffe, [1, 2, 3, 4]), HEX_EOF);
    expect(refusal(() => regionsFromBytes(file, '.hex', 'test'))).toBe('ARTIFACT_INVALID');
  });

  it('ignores a zero-length data record, and start-address records', () => {
    const file = hexFile(
      linearBase(0x1fff),
      hexRecord(0, 0xf800, []),
      linearBase(0x0800),
      hexRecord(0x05, 0, [0x1f, 0xff, 0xf8, 0x00]),
      hexRecord(0, 0, [1]),
      HEX_EOF,
    );
    expect(spans(file, '.hex')).toEqual([[0x0800_0000, 0x0800_0001]]);
  });

  it('says which lines each range came from', () => {
    const { ranges } = regionsFromBytes(normalHex(), '.hex', 'test');
    expect(ranges[0]?.origin).toBe('lines 2-3');
  });

  it.each([
    ['a bad checksum', ':020000040800F1\n:00000001FF\n'],
    ['a count that does not match the data', ':04000000AABBCC11\n:00000001FF\n'],
    ['an odd number of digits', ':0100000001F\n:00000001FF\n'],
    ['text that is not a record', 'hello\n:00000001FF\n'],
    ['an unknown record type', ':00000009F7\n:00000001FF\n'],
    ['an address record without two bytes', ':0100000400FB\n:00000001FF\n'],
    ['no end-of-file record', ':0100000001FE\n'],
    ['a record cut off part way', ':0100000001FE\n:10000000AABB'],
    ['nothing to write', ':00000001FF\n'],
  ])('refuses a file with %s', (_name, text) => {
    expect(refusal(() => regionsFromBytes(Buffer.from(text), '.hex', 'test'))).toBe(
      'ARTIFACT_INVALID',
    );
  });

  it('refuses a line too long to be a record, without running a pattern over it', () => {
    const file = Buffer.from(`:${'00'.repeat(100_000)}\n:00000001FF\n`);
    expect(refusal(() => regionsFromBytes(file, '.hex', 'test'))).toBe('ARTIFACT_INVALID');
  });
});

describe('Motorola S-record', () => {
  const end = srecRecord(7, 0x0800_0000, []);

  it('reads 16, 24 and 32-bit data records', () => {
    const file = Buffer.from(
      [
        srecRecord(0, 0, [0x68, 0x69]),
        srecRecord(1, 0x1000, [1, 2]),
        srecRecord(2, 0x12_3456, [1, 2]),
        srecRecord(3, 0x1fff_f800, [1, 2]),
        end,
      ].join('\n'),
    );
    expect(spans(file, '.srec')).toEqual([
      [0x1000, 0x1002],
      [0x12_3456, 0x12_3458],
      [0x1fff_f800, 0x1fff_f802],
    ]);
  });

  it('treats .s19 the same way', () => {
    const file = Buffer.from([srecRecord(3, 0x0800_0000, [1]), end].join('\n'));
    expect(spans(file, '.s19')).toEqual([[0x0800_0000, 0x0800_0001]]);
  });

  it.each([
    ['a bad checksum', 'S1051000010200\nS9030000FC\n'],
    ['a count that does not match', 'S1071000010208\nS9030000FC\n'],
    ['no termination record', 'S10510000102E7\n'],
    ['text that is not a record', 'hello\nS9030000FC\n'],
    ['the reserved record type', 'S4030000FC\nS9030000FC\n'],
  ])('refuses a file with %s', (_name, text) => {
    expect(refusal(() => regionsFromBytes(Buffer.from(text), '.srec', 'test'))).toBe(
      'ARTIFACT_INVALID',
    );
  });
});

describe('ELF', () => {
  it('reports PT_LOAD segments by physical address, so .data lands in flash not RAM', () => {
    expect(spans(normalElf(), '.elf').slice(0, 2)).toEqual([
      [0x0800_0000, 0x0800_0100],
      [0x0800_0100, 0x0800_0120],
    ]);
  });

  it('reports a section at its own address too, marked as loaded elsewhere', () => {
    expect(regionsFromBytes(normalElf(), '.elf', 'test').ranges[2]).toEqual({
      start: 0x2000_0000,
      end: 0x2000_0020,
      origin: 'section .data',
      sections: [{ name: '.data', start: 0x2000_0000, end: 0x2000_0020 }],
      loadedElsewhere: true,
    });
  });

  it('adds nothing for a section already inside what a segment writes', () => {
    const file = buildElf({
      segments: [{ paddr: 0x0800_0000, filesz: 0x100 }],
      sections: [{ name: '.text', addr: 0x0800_0000, size: 0x100 }],
    });
    expect(spans(file, '.elf')).toEqual([[0x0800_0000, 0x0800_0100]]);
  });

  it.each([
    ['ELF32 little endian', { wide: false, bigEndian: false }],
    ['ELF32 big endian', { wide: false, bigEndian: true }],
    ['ELF64 little endian', { wide: true, bigEndian: false }],
    ['ELF64 big endian', { wide: true, bigEndian: true }],
  ])('reads %s', (_name, shape) => {
    const file = buildElf({
      ...shape,
      segments: [{ paddr: 0x1000_1000, vaddr: 0x2000_0000, filesz: 8 }],
      sections: [{ name: '.uicr', addr: 0x2000_0000, size: 8 }],
    });
    const { ranges } = regionsFromBytes(file, '.elf', 'test');
    expect(ranges[0]).toEqual({
      start: 0x1000_1000,
      end: 0x1000_1008,
      origin: 'PT_LOAD segment 0',
      sections: [{ name: '.uicr', start: 0x1000_1000, end: 0x1000_1008 }],
    });
  });

  it('ignores a segment with nothing in the file, as .bss has', () => {
    const file = buildElf({
      segments: [
        { paddr: 0x0800_0000, filesz: 4 },
        { paddr: 0x1fff_f800, filesz: 0, memsz: 0x10 },
      ],
    });
    expect(spans(file, '.elf')).toEqual([[0x0800_0000, 0x0800_0004]]);
  });

  it('ignores segments that are not PT_LOAD', () => {
    const file = buildElf({
      segments: [
        { paddr: 0x0800_0000, filesz: 4 },
        { type: 4, paddr: 0x1fff_f800, filesz: 4 },
      ],
    });
    expect(spans(file, '.elf')).toEqual([[0x0800_0000, 0x0800_0004]]);
  });

  it('ignores a NOBITS section at any address', () => {
    const file = buildElf({
      segments: [{ paddr: 0x0800_0000, filesz: 4 }],
      sections: [{ name: '.bss', type: SHT_NOBITS, addr: 0x1fff_f800, size: 0x100 }],
    });
    expect(spans(file, '.elf')).toEqual([[0x0800_0000, 0x0800_0004]]);
  });

  it('adds virtual addresses when every physical address is zero, as OpenOCD then uses them', () => {
    const file = buildElf({
      segments: [
        { paddr: 0, vaddr: 0x0800_0000, filesz: 4 },
        { paddr: 0, vaddr: 0x1000_1000, filesz: 4 },
      ],
    });
    expect(spans(file, '.elf')).toContainEqual([0x1000_1000, 0x1000_1004]);
  });

  it('does not report a virtual address when physical addresses are present', () => {
    const file = buildElf({
      segments: [{ paddr: 0x0800_0100, vaddr: 0x1000_1000, filesz: 4 }],
    });
    expect(spans(file, '.elf')).toEqual([[0x0800_0100, 0x0800_0104]]);
  });

  it('reports an allocated section no segment covers, in case a tool reads sections', () => {
    const file = buildElf({
      segments: [{ paddr: 0x0800_0000, filesz: 8 }],
      sections: [
        { name: '.text', addr: 0x0800_0000, size: 8 },
        { name: '.opt', offsetInSegment: 4, addr: 0x1fff_c000, size: 8, flags: SHF_ALLOC },
      ],
    });
    expect(spans(file, '.elf')).toContainEqual([0x1fff_c000, 0x1fff_c008]);
  });

  it('does not treat a section that is not allocated as a write', () => {
    const file = buildElf({
      segments: [{ paddr: 0x0800_0000, filesz: 8 }],
      sections: [{ name: '.comment', flags: 0, addr: 0x1fff_c000, size: 4 }],
    });
    expect(spans(file, '.elf')).toEqual([[0x0800_0000, 0x0800_0008]]);
  });

  it('never repeats a section name that could carry anything into an error message', () => {
    const file = buildElf({
      segments: [{ paddr: 0x1000_1000, filesz: 8 }],
      sections: [{ name: '.uicr; rm -rf /', addr: 0x1000_1000, size: 8 }],
    });
    expect(regionsFromBytes(file, '.elf', 'test').ranges[0]?.sections).toEqual([]);
  });

  it('refuses ELF64 addresses above 4 GiB, whose low half a tool might truncate to', () => {
    const file = buildElf({
      wide: true,
      segments: [{ paddr: 0x1_1fff_f800n, filesz: 4 }],
    });
    expect(refusal(() => regionsFromBytes(file, '.elf', 'test'))).toBe('ARTIFACT_INVALID');
  });

  it('refuses a segment that runs past 4 GiB', () => {
    const file = buildElf({ segments: [{ paddr: 0xffff_fffe, filesz: 4 }] });
    expect(refusal(() => regionsFromBytes(file, '.elf', 'test'))).toBe('ARTIFACT_INVALID');
  });

  it('refuses an ELF with nothing to load', () => {
    const file = buildElf({ segments: [{ paddr: 0, filesz: 0 }] });
    expect(refusal(() => regionsFromBytes(file, '.elf', 'test'))).toBe('ARTIFACT_INVALID');
  });
});

describe('a malformed ELF', () => {
  const put32 = (file: Uint8Array, at: number, value: number) => {
    const copy = file.slice();
    new DataView(copy.buffer).setUint32(at, value, true);
    return copy;
  };
  const put16 = (file: Uint8Array, at: number, value: number) => {
    const copy = file.slice();
    new DataView(copy.buffer).setUint16(at, value, true);
    return copy;
  };
  const elf32 = normalElf();
  /** The first program header's p_filesz: 52 byte header, then 16 into the entry. */
  const P_FILESZ = 52 + 16;
  const P_OFFSET = 52 + 4;

  it.each([
    ['a phoff past the end', put32(elf32, 28, 0xffff_fff0)],
    ['a table that runs past the end', put16(elf32, 44, 0x7fff)],
    ['program headers too small to be real', put16(elf32, 42, 8)],
    ['program headers larger than the format defines', put16(elf32, 42, 33)],
    ['the extended segment count', put16(elf32, 44, 0xffff)],
    ['a p_filesz past the end', put32(elf32, P_FILESZ, 0x7fff_ffff)],
    ['a p_offset past the end', put32(elf32, P_OFFSET, 0xffff_ff00)],
    ['a shoff past the end', put32(elf32, 32, 0xffff_fff0)],
    ['section headers too small to be real', put16(elf32, 46, 8)],
    ['section headers larger than the format defines', put16(elf32, 46, 41)],
  ])('refuses %s', (_name, file) => {
    expect(refusal(() => regionsFromBytes(file, '.elf', 'test'))).toBe('ARTIFACT_INVALID');
  });

  it('refuses an unknown class, byte order or version', () => {
    for (const [at, value] of [
      [4, 9],
      [5, 9],
      [6, 9],
    ] as const) {
      const file = elf32.slice();
      file[at] = value;
      expect(refusal(() => regionsFromBytes(file, '.elf', 'test'))).toBe('ARTIFACT_INVALID');
    }
  });

  it('refuses every truncation of a real layout, and never reads past the end', () => {
    for (const wide of [false, true]) {
      const whole = buildElf({
        wide,
        segments: [{ paddr: 0x0800_0000, filesz: 0x40 }],
        sections: [{ name: '.text', addr: 0x0800_0000, size: 0x40 }],
      });
      for (let length = 0; length < whole.length; length++) {
        const cut = whole.slice(0, length);
        expect(refusal(() => regionsFromBytes(cut, '.elf', 'test'))).toBe('ARTIFACT_INVALID');
      }
    }
  });

  it('answers with a structured error or a result for any corruption, never a crash', () => {
    let state = 0x2f6e2b1;
    const next = () => {
      state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
      return state;
    };
    for (const whole of [normalElf(), buildElf({ wide: true, segments: normalSegments() })]) {
      for (let round = 0; round < 3000; round++) {
        const file = whole.slice();
        for (let n = 0; n < 8; n++) file[next() % file.length] = next() & 0xff;
        try {
          regionsFromBytes(file, '.elf', 'test');
        } catch (err) {
          expect(isEmbeddedError(err)).toBe(true);
        }
      }
    }
  });

  function normalSegments() {
    return [{ paddr: 0x0800_0000, filesz: 0x40 }];
  }
});

describe('a file that is not what its name says', () => {
  it.each([
    ['an ELF named .bin', normalElf(), '.bin'],
    ['an ELF named .hex', normalElf(), '.hex'],
    ['a HEX named .bin', normalHex(), '.bin'],
    ['a HEX named .elf', normalHex(), '.elf'],
    ['an S-record named .hex', Buffer.from('S1051000010200\n'), '.hex'],
  ])('refuses %s, because OpenOCD goes by the content', (_name, bytes, ext) => {
    expect(refusal(() => regionsFromBytes(bytes, ext, 'test'))).toBe('ARTIFACT_INVALID');
  });

  it('recognises the three formats, and leaves a raw image alone', () => {
    expect(sniffFirmware(normalElf())).toBe('elf');
    expect(sniffFirmware(normalHex())).toBe('ihex');
    expect(sniffFirmware(Buffer.from('S00600004844521B'))).toBe('srec');
    expect(sniffFirmware(Uint8Array.of(0x00, 0x50, 0x00, 0x20, 0xc1, 0x01, 0x00, 0x08))).toBe(
      undefined,
    );
  });
});

describe('reading a file from disk', () => {
  let root: string;

  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'embedded-mcp-firmware-'));
  });

  afterAll(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('takes a .bin as its address and its whole length', async () => {
    const file = path.join(root, 'a.bin');
    await fs.writeFile(file, Buffer.alloc(0x400));
    const { ranges } = await firmwareRegions(file, '.bin', '0x08000000');
    expect(ranges).toEqual([
      { start: 0x0800_0000, end: 0x0800_0400, origin: 'the whole file', sections: [] },
    ]);
  });

  it('refuses a .bin with no address rather than assuming one', async () => {
    const file = path.join(root, 'b.bin');
    await fs.writeFile(file, Buffer.alloc(4));
    await expect(firmwareRegions(file, '.bin')).rejects.toMatchObject({ code: 'ADDRESS_INVALID' });
  });

  it('checks the head of a .bin, so an ELF cannot hide under that name', async () => {
    const file = path.join(root, 'c.bin');
    await fs.writeFile(file, normalElf());
    await expect(firmwareRegions(file, '.bin', '0x08000000')).rejects.toMatchObject({
      code: 'ARTIFACT_INVALID',
    });
  });

  it('refuses an extension it has no parser for, rather than passing it through', async () => {
    const file = path.join(root, 'd.uf2');
    await fs.writeFile(file, Buffer.alloc(512));
    await expect(firmwareRegions(file, '.uf2')).rejects.toMatchObject({
      code: 'ARTIFACT_INVALID',
    });
  });

  it('goes by the extension whatever its case', async () => {
    const file = path.join(root, 'e.HEX');
    await fs.writeFile(file, normalHex());
    expect((await firmwareRegions(file, '.HEX')).kind).toBe('ihex');
  });
});
