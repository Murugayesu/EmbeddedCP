/**
 * Files built to make the guard and a programmer disagree about an address. Every file
 * is synthetic and no programmer runs; what OpenOCD, GNU BFD and probe-rs would do with
 * these comes from reading their sources. [R]
 */

import { describe, expect, it } from 'vitest';
import { isEmbeddedError } from '../../../../src/core/errors.js';
import { findProtectedWrites } from '../../../../src/core/firmware/guard.js';
import type { FlashTarget } from '../../../../src/core/firmware/protected.js';
import { protectedRegions, targetFromNames } from '../../../../src/core/firmware/protected.js';
import { regionsFromBytes, sniffFirmware } from '../../../../src/core/firmware/regions.js';
import {
  buildElf,
  HEX_EOF,
  hexFile,
  hexRecord,
  linearBase,
  normalElf,
  SHF_ALLOC,
  SHT_NOBITS,
  segmentBase,
  srecRecord,
} from './builders.js';

const NORDIC = targetFromNames(['nRF52840_xxAA']);
/** What `stm32_flash` passes: it does not know the chip until something connects. */
const ANY_STM32: FlashTarget = { families: ['stm32'] };
const F407 = targetFromNames(['STM32F407VGTx']);
const WB05 = targetFromNames(['STM32WB05KZVx']);

const spans = (bytes: Uint8Array, ext: string) =>
  regionsFromBytes(bytes, ext, 'test').ranges.map((r) => [r.start, r.end]);

const hitsIn = (bytes: Uint8Array, ext: string, target: FlashTarget) =>
  findProtectedWrites(regionsFromBytes(bytes, ext, 'test').ranges, protectedRegions(target));

function refusal(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    if (isEmbeddedError(err)) return err.code;
    throw err;
  }
  return 'no error';
}

const refused = (bytes: Uint8Array, ext: string) =>
  refusal(() => regionsFromBytes(bytes, ext, 'test'));

/** CPU milliseconds this thread spent in `work`, or wall milliseconds where Node cannot say. */
function elapsedOnThisThread(work: () => void): number {
  const perThread = (process as { threadCpuUsage?: (since?: NodeJS.CpuUsage) => NodeJS.CpuUsage })
    .threadCpuUsage;
  if (perThread === undefined) {
    const started = performance.now();
    work();
    return performance.now() - started;
  }
  const started = perThread();
  work();
  const spent = perThread(started);
  return (spent.user + spent.system) / 1000;
}

describe('a name and content that the readers would take differently', () => {
  const text = (s: string) => new TextEncoder().encode(s);
  /** The shortest valid S0 record, then an S3 record writing nRF52 UICR at 0x10001208. */
  const UICR_SREC = 'S001FE\nS30910001208FFFFFF00D6\nS70500000000FA\n';

  it('refuses a .bin holding S-records that OpenOCD would take as S-records', () => {
    expect(refused(text(UICR_SREC), '.bin')).toBe('ARTIFACT_INVALID');
  });

  it('refuses a .bin starting with S or a colon, even short of a full record', () => {
    expect(refused(text('S9x-not-quite-a-record'), '.bin')).toBe('ARTIFACT_INVALID');
    expect(refused(text(':not a record either'), '.bin')).toBe('ARTIFACT_INVALID');
  });

  it('refuses a .hex that OpenOCD would write as raw bytes, such as one with a blank first line', () => {
    expect(refused(text('\n:00000001FF\n'), '.hex')).toBe('ARTIFACT_INVALID');
    expect(refused(text('﻿:00000001FF\n'), '.hex')).toBe('ARTIFACT_INVALID');
  });

  it('classifies the first bytes exactly as OpenOCD does', () => {
    expect(sniffFirmware(text(UICR_SREC))).toBe('srec');
    expect(sniffFirmware(text(':020000040800F2\n'))).toBe('ihex');
    // Record type 06 is not one OpenOCD recognises, so it reads such a file as raw bytes.
    expect(sniffFirmware(text(':0000000600FA\n'))).toBeUndefined();
    // S9 is outside OpenOCD's S0 to S8, and fewer than nine bytes is no image at all.
    expect(sniffFirmware(text('S9030000FC\n'))).toBeUndefined();
    expect(sniffFirmware(text('S0030000'))).toBeUndefined();
  });

  it('still accepts a raw image that starts like one', () => {
    const vectors = new Uint8Array([0x00, 0x10, 0x00, 0x20, 0xc1, 0x01, 0x00, 0x08, 0, 0]);
    expect(refused(vectors, '.bin')).toBe('no error');
  });
});

describe('ELF headers whose size the readers disagree on', () => {
  /**
   * Declares 64-byte program headers. A reader that steps by e_phentsize sees a load of
   * 16 harmless bytes at 0 and a PT_PHDR; OpenOCD steps by sizeof(Elf32_Phdr), 32, and
   * finds a second PT_LOAD that writes nRF52 UICR, where APPROTECT lives.
   */
  function steppedElf(phentsize: number): Uint8Array {
    const bytes = new Uint8Array(196);
    const view = new DataView(bytes.buffer);
    bytes.set([0x7f, 0x45, 0x4c, 0x46, 1, 1, 1]);
    view.setUint16(16, 2, true);
    view.setUint16(18, 40, true);
    view.setUint32(20, 1, true);
    view.setUint32(28, 52, true);
    view.setUint16(40, 52, true);
    view.setUint16(42, phentsize, true);
    view.setUint16(44, 2, true);
    view.setUint16(46, 40, true);
    const load = (at: number, paddr: number, filesz: number) => {
      view.setUint32(at, 1, true);
      view.setUint32(at + 4, 180, true);
      view.setUint32(at + 8, paddr, true);
      view.setUint32(at + 12, paddr, true);
      view.setUint32(at + 16, filesz, true);
      view.setUint32(at + 20, filesz, true);
    };
    load(52, 0, 16);
    load(52 + 32, 0x1000_1208, 4);
    view.setUint32(52 + 64, 6, true);
    return bytes;
  }

  it('refuses headers declared larger than the format, which hid a UICR write', () => {
    expect(refused(steppedElf(64), '.elf')).toBe('ARTIFACT_INVALID');
  });

  it('still reads the same file with standard headers, and sees the UICR write in it', () => {
    expect(refused(steppedElf(32), '.elf')).toBe('no error');
    expect(hitsIn(steppedElf(32), '.elf', NORDIC).length).toBeGreaterThan(0);
  });
});

describe('Intel HEX whose addresses depend on the reader', () => {
  it('refuses the APPROTECT file: a carry past 64 KiB that OpenOCD follows', () => {
    const file = hexFile(
      linearBase(0x0fff),
      hexRecord(0, 0xffff, [0xff]),
      hexRecord(0, 0x1208, [0x00]),
      HEX_EOF,
    );
    expect(refused(file, '.hex')).toBe('ARTIFACT_INVALID');
  });

  it('refuses a data record that crosses 64 KiB, in linear and in segment mode', () => {
    const data = Array(16).fill(0);
    expect(refused(hexFile(linearBase(0x0fff), hexRecord(0, 0xfff8, data), HEX_EOF), '.hex')).toBe(
      'ARTIFACT_INVALID',
    );
    expect(refused(hexFile(segmentBase(0xf000), hexRecord(0, 0xfff8, data), HEX_EOF), '.hex')).toBe(
      'ARTIFACT_INVALID',
    );
  });

  it('refuses the carry in segment mode too', () => {
    const file = hexFile(
      segmentBase(0xf000),
      hexRecord(0, 0xffff, [0]),
      hexRecord(0, 0x0000, [0]),
      HEX_EOF,
    );
    expect(refused(file, '.hex')).toBe('ARTIFACT_INVALID');
  });

  it('is not talked out of the carry by a zero-length record in between', () => {
    const file = hexFile(
      linearBase(0x0fff),
      hexRecord(0, 0xffff, [0xff]),
      hexRecord(0, 0x0000, []),
      hexRecord(0, 0x1208, [0x00]),
      HEX_EOF,
    );
    expect(refused(file, '.hex')).toBe('ARTIFACT_INVALID');
  });

  it('refuses an offset that only a sum of both address records puts in UICR', () => {
    // GNU BFD adds the two bases, so this is 0x10001208 there and 0x1208 where the last wins.
    const file = hexFile(
      linearBase(0x1000),
      segmentBase(0x0000),
      hexRecord(0, 0x1208, [0x00]),
      HEX_EOF,
    );
    expect(refused(file, '.hex')).toBe('ARTIFACT_INVALID');
  });

  it.each([
    ['segment after linear', [linearBase(0x0800), segmentBase(0x1000)]],
    ['linear after segment', [segmentBase(0x1000), linearBase(0x0800)]],
    ['a zero linear after a segment', [segmentBase(0x1000), linearBase(0x0000)]],
  ])('refuses data under both address kinds: %s', (_name, bases) => {
    expect(refused(hexFile(...bases, hexRecord(0, 0, [1]), HEX_EOF), '.hex')).toBe(
      'ARTIFACT_INVALID',
    );
  });

  it('refuses a segment off a 64 KiB boundary, whose low bits OpenOCD drops', () => {
    expect(refused(hexFile(segmentBase(0x1001), hexRecord(0, 0, [1]), HEX_EOF), '.hex')).toBe(
      'ARTIFACT_INVALID',
    );
  });

  it.each([
    ['data', [linearBase(0x1000), hexRecord(0, 0x1208, [0])]],
    ['an address record', [linearBase(0x1000)]],
    ['a second end record', [HEX_EOF]],
  ])('refuses %s after the end record, where tools disagree on what carries over', (_n, rest) => {
    expect(refused(hexFile(hexRecord(0, 0, [1]), HEX_EOF, ...rest), '.hex')).toBe(
      'ARTIFACT_INVALID',
    );
  });

  it('refuses an address record hidden behind a lone carriage return', () => {
    // OpenOCD splits on line feeds and reads one record per line, so it never sees the
    // second record on the first line, and the data goes to 0x10001208.
    const text = `${linearBase(0x1000)}\r${linearBase(0x0800)}\n${hexRecord(0, 0x1208, [0])}\n${HEX_EOF}\n`;
    expect(refused(Buffer.from(text, 'latin1'), '.hex')).toBe('ARTIFACT_INVALID');
  });
});

describe('Intel HEX that real toolchains write', () => {
  it('keeps a record ending on a boundary, with the address record that follows it', () => {
    const file = hexFile(
      linearBase(0x0800),
      hexRecord(0, 0xfff0, Array(16).fill(0)),
      linearBase(0x0801),
      hexRecord(0, 0x0000, Array(16).fill(0)),
      HEX_EOF,
    );
    expect(spans(file, '.hex')).toEqual([[0x0800_fff0, 0x0801_0010]]);
  });

  it('keeps a record ending on a boundary as the last one in the file', () => {
    const file = hexFile(linearBase(0x0800), hexRecord(0, 0xfff0, Array(16).fill(0)), HEX_EOF);
    expect(spans(file, '.hex')).toEqual([[0x0800_fff0, 0x0801_0000]]);
  });

  it("keeps objcopy's way out of segment mode: zero the segment, then go linear", () => {
    const file = hexFile(
      segmentBase(0x1000),
      hexRecord(0, 0xfff0, Array(16).fill(0)),
      segmentBase(0x0000),
      linearBase(0x0800),
      hexRecord(0, 0x0000, [1]),
      HEX_EOF,
    );
    expect(spans(file, '.hex')).toEqual([
      [0x1_fff0, 0x2_0000],
      [0x0800_0000, 0x0800_0001],
    ]);
  });

  it('reads CRLF line endings and blank lines after the end record', () => {
    const lines = [linearBase(0x0800), hexRecord(0, 0, [1]), HEX_EOF, '', ''];
    expect(spans(Buffer.from(lines.join('\r\n'), 'latin1'), '.hex')).toEqual([
      [0x0800_0000, 0x0800_0001],
    ]);
  });
});

describe('S-records, whose addresses are absolute on every record', () => {
  const end = srecRecord(7, 0, []);

  it('has no carry to abuse: the record after a 64 KiB crossing goes where it says', () => {
    const file = Buffer.from(
      [srecRecord(3, 0x0fff_ffff, [1]), srecRecord(3, 0x0000_1208, [0]), end].join('\n'),
    );
    expect(spans(file, '.srec')).toEqual([
      [0x0fff_ffff, 0x1000_0000],
      [0x1208, 0x1209],
    ]);
  });

  it('sees a record that runs from below UICR into it', () => {
    const file = Buffer.from([srecRecord(3, 0x0fff_fffe, [1, 2, 3, 4]), end].join('\n'));
    expect(hitsIn(file, '.srec', NORDIC)).toHaveLength(1);
  });

  it.each([
    ['S1 past 64 KiB', srecRecord(1, 0xffff, [1, 2])],
    ['S2 past 16 MiB', srecRecord(2, 0xff_ffff, [1, 2])],
    ['S3 past 4 GiB', srecRecord(3, 0xffff_ffff, [1, 2])],
  ])('refuses a record that overflows its address width: %s', (_name, record) => {
    expect(refused(Buffer.from([record, end].join('\n')), '.srec')).toBe('ARTIFACT_INVALID');
  });

  it('keeps a record ending exactly at the top of its address width', () => {
    const file = Buffer.from([srecRecord(1, 0xfffe, [1, 2]), end].join('\n'));
    expect(spans(file, '.srec')).toEqual([[0xfffe, 0x1_0000]]);
  });

  it('refuses anything after the termination record', () => {
    const file = Buffer.from(
      [srecRecord(3, 0, [1]), end, srecRecord(3, 0x1000_1208, [0])].join('\n'),
    );
    expect(refused(file, '.srec')).toBe('ARTIFACT_INVALID');
  });

  it('refuses a record hidden behind a lone carriage return', () => {
    const text = `${srecRecord(3, 0x0800_0000, [1])}\r${srecRecord(3, 0x0800_0001, [1])}\n${end}\n`;
    expect(refused(Buffer.from(text, 'latin1'), '.srec')).toBe('ARTIFACT_INVALID');
  });
});

describe('ELF address arithmetic', () => {
  it('refuses a 32-bit section whose address plus size wraps past zero', () => {
    const file = buildElf({
      segments: [{ paddr: 0x0800_0000, filesz: 0x40 }],
      sections: [{ name: '.wrap', addr: 0xffff_fff0, size: 0x20 }],
    });
    expect(refused(file, '.elf')).toBe('ARTIFACT_INVALID');
  });

  it('refuses a 32-bit segment whose address plus size wraps past zero', () => {
    const file = buildElf({ segments: [{ paddr: 0xffff_fff0, filesz: 0x20 }] });
    expect(refused(file, '.elf')).toBe('ARTIFACT_INVALID');
  });

  it('finds the protected one of two overlapping segments', () => {
    const file = buildElf({
      segments: [
        { paddr: 0x0fff_0000, filesz: 0x100 },
        { paddr: 0x0fff_ff00, filesz: 0x200 },
      ],
    });
    expect(hitsIn(file, '.elf', NORDIC)).toHaveLength(1);
  });
});

describe('an allocated section in protected memory, with its bytes inside a segment', () => {
  const optionBytes = (flags: number = SHF_ALLOC, type?: number) =>
    buildElf({
      segments: [{ paddr: 0x0800_0000, filesz: 0x100 }],
      sections: [
        { name: '.text', addr: 0x0800_0000, size: 0xf0 },
        {
          name: '.opt',
          offsetInSegment: 0xf0,
          addr: 0x1fff_c000,
          size: 0x10,
          flags,
          ...(type === undefined ? {} : { type }),
        },
      ],
    });

  it('finds STM32 option bytes, in case a tool writes sections', () => {
    const hits = hitsIn(optionBytes(), '.elf', ANY_STM32);
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ start: 0x1fff_c000, end: 0x1fff_c010, sections: ['.opt'] });
  });

  it('finds Nordic UICR the same way', () => {
    const file = buildElf({
      segments: [{ paddr: 0, filesz: 0x100 }],
      sections: [{ name: '.uicr', addr: 0x1000_1208, size: 4 }],
    });
    expect(hitsIn(file, '.elf', NORDIC)).toHaveLength(1);
  });

  it('leaves out a NOBITS section and one that is not allocated', () => {
    expect(hitsIn(optionBytes(SHF_ALLOC, SHT_NOBITS), '.elf', ANY_STM32)).toEqual([]);
    expect(hitsIn(optionBytes(0), '.elf', ANY_STM32)).toEqual([]);
  });

  /** A CubeIDE F4 link: flash, then RAM and CCM data with their copies in flash. */
  const ccmLink = (ccm: number) =>
    buildElf({
      segments: [
        { paddr: 0x0800_0000, filesz: 0x100 },
        { paddr: 0x0800_0100, vaddr: 0x2000_0000, filesz: 0x20, memsz: 0x80 },
        { paddr: 0x0800_0120, vaddr: ccm, filesz: 0x40 },
      ],
      sections: [
        { name: '.isr_vector', addr: 0x0800_0000, size: 0x40 },
        { name: '.text', offsetInSegment: 0x40, addr: 0x0800_0040, size: 0xc0 },
        { name: '.data', segment: 1, addr: 0x2000_0000, size: 0x20 },
        { name: '.bss', type: SHT_NOBITS, addr: 0x2000_0020, size: 0x60 },
        { name: '.ccmram', segment: 2, addr: ccm, size: 0x40 },
      ],
    });

  it('passes ordinary firmware, with .data running in RAM', () => {
    expect(hitsIn(normalElf(), '.elf', ANY_STM32)).toEqual([]);
    expect(hitsIn(normalElf(0), '.elf', NORDIC)).toEqual([]);
    expect(hitsIn(normalElf(0x1000_0000), '.elf', targetFromNames(['RP2040']))).toEqual([]);
  });

  it('passes F4 CCM data at the address WB0 and WL3 use for OTP, chip known or not', () => {
    expect(hitsIn(ccmLink(0x1000_1800), '.elf', F407)).toEqual([]);
    expect(hitsIn(ccmLink(0x1000_1800), '.elf', ANY_STM32)).toEqual([]);
  });

  it('still refuses that section on a chip named as one where it is OTP', () => {
    expect(hitsIn(ccmLink(0x1000_1800), '.elf', WB05)).toHaveLength(1);
  });

  it('still refuses a segment that really loads there when the chip is unknown', () => {
    const file = buildElf({ segments: [{ paddr: 0x1000_1800, filesz: 4 }] });
    expect(hitsIn(file, '.elf', ANY_STM32)).toHaveLength(1);
  });

  it('still refuses a section there whose bytes no segment places anywhere', () => {
    const file = buildElf({
      segments: [{ paddr: 0x0800_0000, filesz: 8 }],
      sections: [{ name: '.otp', offsetInSegment: 4, addr: 0x1000_1800, size: 8 }],
    });
    expect(hitsIn(file, '.elf', ANY_STM32)).toHaveLength(1);
  });
});

describe('the cost of reading an ELF is bounded', () => {
  const segments = (count: number) =>
    Array.from({ length: count }, (_, i) => ({ paddr: 0x0800_0000 + i * 0x100, filesz: 0x100 }));
  /** Named headers; `buildElf` adds a null header and the string table. */
  const sections = (count: number) =>
    Array.from({ length: count }, (_, i) => ({ name: `.s${i}`, addr: 0x0800_0000, size: 0x100 }));

  it('refuses more program headers than a firmware has, rather than truncating', () => {
    expect(spans(buildElf({ segments: segments(256) }), '.elf')).toHaveLength(256);
    expect(refused(buildElf({ segments: segments(257) }), '.elf')).toBe('ARTIFACT_INVALID');
  });

  it('refuses more section headers than a firmware has, rather than truncating', () => {
    const one = segments(1);
    expect(refused(buildElf({ segments: one, sections: sections(4094) }), '.elf')).toBe('no error');
    expect(refused(buildElf({ segments: one, sections: sections(4095) }), '.elf')).toBe(
      'ARTIFACT_INVALID',
    );
  });

  it('refuses the extended section count, which would step around that limit', () => {
    const file = normalElf().slice();
    new DataView(file.buffer).setUint16(48, 0, true);
    expect(refused(file, '.elf')).toBe('ARTIFACT_INVALID');
  });

  it('reads the largest file the limits allow without stalling the event loop', () => {
    const file = buildElf({
      segments: segments(256).map((s) => ({ ...s, paddr: 0, vaddr: s.paddr })),
      sections: sections(4094),
    });
    // Every segment spans the whole file, so every section sits inside every segment,
    // and all-zero physical addresses make each segment count twice.
    const view = new DataView(file.buffer);
    for (let i = 0; i < 256; i++) {
      const header = 52 + i * 32;
      view.setUint32(header + 4, 0, true);
      view.setUint32(header + 16, file.length, true);
    }
    // This thread's CPU time, where Node can measure it: the read is synchronous, so that
    // is its cost and not the machine's load. Wall time failed on a busy Windows laptop,
    // and the whole process's CPU time failed too: vitest runs files in worker threads,
    // and V8's own collector and compiler threads count there, over 2.5 s for a read of
    // about half a second. Node 22 may lack the per-thread call, so it keeps wall time.
    const spentMs = elapsedOnThisThread(() => {
      expect(refused(file, '.elf')).toBe('no error');
    });
    // macOS Intel CI measured 2.07 s on Node 24. Keep a bounded CPU-time
    // check while allowing runner and architecture variation at this limit.
    expect(spentMs).toBeLessThan(2500);
  });
});
