/**
 * The protected-memory table, and the refusal built from it. Every file is synthetic;
 * the STM32 addresses are ones STM32CubeProgrammer's database gives for that family.
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertBinAddress } from '../../../../src/adapters/probe/argv.js';
import { allDevices } from '../../../../src/adapters/stm32/devices.js';
import { EmbeddedError } from '../../../../src/core/errors.js';
import { assertFirmwareAllowed, findProtectedWrites } from '../../../../src/core/firmware/guard.js';
import type { FlashTarget } from '../../../../src/core/firmware/protected.js';
import {
  NORDIC_REGIONS,
  protectedRegions,
  targetFromNames,
} from '../../../../src/core/firmware/protected.js';
import { regionsFromBytes } from '../../../../src/core/firmware/regions.js';
import {
  buildElf,
  HEX_EOF,
  hexFile,
  hexRecord,
  linearBase,
  normalElf,
  normalHex,
  SHT_NOBITS,
} from './builders.js';

const STM32: FlashTarget = { families: ['stm32'] };
const NORDIC = targetFromNames(['nRF52840_xxAA']);
const OTHER = targetFromNames(['RP2040']);

function hitsAt(address: number, target: FlashTarget) {
  const ranges = [{ start: address, end: address + 1, origin: 'test', sections: [] }];
  return findProtectedWrites(ranges, protectedRegions(target));
}

describe('the STM32 table covers what the ST database lists', () => {
  it.each([
    ['F0/F1/F3 option bytes', 0x1fff_f800],
    ['G4/L4 bank 2 option bytes', 0x1fff_f808],
    ['F2/F4 option bytes', 0x1fff_c000],
    ['dual-bank F4 option bytes', 0x1ffe_c008],
    ['F7 option bytes', 0x1fff_0000],
    ['L0/L1 option bytes', 0x1ff8_0000],
    ['L4+ option bytes', 0x1ff0_0000],
    ['L4+ bank 2 option bytes', 0x1ff0_1008],
    ['C0/G0/G4/L4/WB/WL option bytes', 0x1fff_7800],
    ['WB (0x495) option bytes', 0x1fff_8000],
    ['F2/F4 OTP', 0x1fff_7800],
    ['C0/G0/G4/L4/WB/WL OTP', 0x1fff_7000],
    ['U0 OTP', 0x1fff_6800],
    ['F7 OTP at 0x1FF07800', 0x1ff0_7800],
    ['F7 OTP at 0x1FF0F000', 0x1ff0_f000],
    ['H5/H7 OTP', 0x08ff_f000],
    ['C5 OTP', 0x08ff_e000],
    ['V8 OTP', 0x08ff_8000],
    ['L5/U3/U5/WBA OTP', 0x0bfa_0000],
    ['WBA OTP at 0x0BF8D000', 0x0bf8_d000],
    ['WBA OTP at 0x0BF90000', 0x0bf9_0000],
    ['WB0/WL3 OTP', 0x1000_1800],
    ['H7 option bytes, which are flash registers', 0x5200_201c],
    ['U5 option bytes, which are flash registers', 0x4002_2040],
    ['V8 option bytes, which are flash registers', 0x4802_2050],
  ])('refuses %s with no chip known', (_name, address) => {
    expect(hitsAt(address, STM32).length).toBeGreaterThan(0);
  });

  it('refuses the whole system area, past what any family table names', () => {
    for (const address of [0x1ff0_0000, 0x1fff_0000, 0x1fff_ffff, 0x1ffa_0000]) {
      expect(hitsAt(address, STM32).length).toBeGreaterThan(0);
    }
    expect(hitsAt(0x2000_0000, STM32)).toEqual([]);
    expect(hitsAt(0x1fef_ffff, STM32)).toEqual([]);
  });

  it('prefers the name of the exact memory over the catch-all', () => {
    expect(hitsAt(0x1fff_f800, STM32).map((h) => h.region.name)).toEqual([
      'STM32F0/F1/F3/G4/L4/WB0/WL3 option bytes',
    ]);
  });

  it('never overlaps the internal flash of any device in the database', () => {
    for (const device of allDevices()) {
      for (const layout of device.layouts) {
        for (const run of layout.runs) {
          const ranges = [
            {
              start: run.address,
              end: run.address + run.count * run.size,
              origin: device.name,
              sections: [],
            },
          ];
          expect(findProtectedWrites(ranges, protectedRegions(STM32))).toEqual([]);
        }
      }
    }
  });

  it('exempts a known STM32 from WB0 OTP, where other parts have CCM RAM', () => {
    expect(hitsAt(0x1000_1800, targetFromNames(['STM32F407VGTx']))).toEqual([]);
    expect(hitsAt(0x1000_1800, targetFromNames(['STM32WB05KZVx'])).length).toBe(1);
    expect(hitsAt(0x1000_1800, targetFromNames(['STM32WL33CC'])).length).toBe(1);
  });
});

describe('the Nordic table', () => {
  it.each([
    ['nRF52 FICR', 0x1000_0000],
    ['nRF52 UICR', 0x1000_1000],
    ['nRF52 APPROTECT', 0x1000_1208],
    ['the end of the conservative UICR range', 0x1000_1fff],
    ['nRF53 application core FICR', 0x00ff_0000],
    ['nRF53 application core UICR', 0x00ff_8000],
    ['nRF53 network core UICR', 0x01ff_8000],
    ['nRF54L FICR', 0x00ff_c000],
    ['nRF54L UICR', 0x00ff_d000],
  ])('refuses %s', (_name, address) => {
    expect(hitsAt(address, NORDIC).length).toBeGreaterThan(0);
  });

  it('leaves application flash and RAM alone', () => {
    for (const address of [0x0000_0000, 0x0007_f000, 0x0010_0000, 0x2000_0000, 0x1000_2000]) {
      expect(hitsAt(address, NORDIC)).toEqual([]);
    }
  });

  it('matches the ranges probe_flash checks a .bin against, boundary by boundary', () => {
    for (const region of NORDIC_REGIONS) {
      const hex = (n: number) => `0x${n.toString(16)}`;
      expect(() => assertBinAddress(hex(region.start), 'nRF52840_xxAA')).toThrow(EmbeddedError);
      expect(() => assertBinAddress(hex(region.end - 1), 'nRF52840_xxAA')).toThrow(EmbeddedError);
      expect(assertBinAddress(hex(region.start - 1), 'nRF52840_xxAA')).toBe(hex(region.start - 1));
      expect(assertBinAddress(hex(region.end), 'nRF52840_xxAA')).toBe(hex(region.end));
    }
  });
});

describe('chips outside those families', () => {
  it('keeps the RP2040 flash, which sits where nRF52 has UICR', () => {
    expect(hitsAt(0x1000_1000, OTHER)).toEqual([]);
  });

  it('still refuses peripheral and system space, as a .bin is refused', () => {
    expect(hitsAt(0x4000_0000, OTHER).length).toBe(1);
    expect(hitsAt(0xe000_ed00, OTHER).length).toBe(1);
  });
});

describe('which target a name means', () => {
  it('reads the family from any name, in any case', () => {
    expect(targetFromNames(['stm32f407vgtx']).families).toEqual(['stm32']);
    expect(targetFromNames(['NRF5340_XXAA']).families).toEqual(['nordic']);
    expect(targetFromNames(['RP2350']).families).toEqual(['other']);
  });

  it('believes an OpenOCD config over an unrelated chip name', () => {
    const target = targetFromNames(['custom-board', 'nrf52']);
    expect(hitsAt(0x1000_1208, target).length).toBe(1);
  });

  it('applies both tables when the names disagree', () => {
    const target = targetFromNames(['STM32F407VGTx', 'nrf52']);
    expect(hitsAt(0x1000_1208, target).length).toBe(1);
    expect(hitsAt(0x1fff_c000, target).length).toBe(1);
  });
});

describe('finding what a file would hit', () => {
  const hitsIn = (bytes: Uint8Array, ext: string, target = STM32) =>
    findProtectedWrites(regionsFromBytes(bytes, ext, 'x').ranges, protectedRegions(target));

  it('finds one option-byte record among normal records', () => {
    const file = hexFile(
      linearBase(0x0800),
      hexRecord(0, 0x0000, Array(16).fill(0xaa)),
      linearBase(0x1fff),
      hexRecord(0, 0xc000, [0xaa, 0x00, 0x55, 0xff]),
      linearBase(0x0800),
      hexRecord(0, 0x0010, Array(16).fill(0xbb)),
      HEX_EOF,
    );
    const hits = hitsIn(file, '.hex');
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ start: 0x1fff_c000, end: 0x1fff_c004 });
    expect(hits[0]?.range.origin).toBe('line 4');
  });

  it('finds a write that reaches the region only through an extended linear address', () => {
    const records = [hexRecord(0, 0xf800, [0xa5, 0x5a])];
    expect(hitsIn(hexFile(...records, HEX_EOF), '.hex')).toEqual([]);
    expect(hitsIn(hexFile(linearBase(0x1fff), ...records, HEX_EOF), '.hex')).toHaveLength(1);
  });

  it('finds an overlap from a range that starts below the region and ends inside it', () => {
    const file = buildElf({ segments: [{ paddr: 0x0fff_ff00, filesz: 0x1100 }] });
    const hits = hitsIn(file, '.elf', NORDIC);
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ start: 0x1000_0000, end: 0x1000_1000 });
  });

  it('finds a range that swallows a region whole', () => {
    const file = buildElf({ segments: [{ paddr: 0x0fff_0000, filesz: 0x20000 }] });
    expect(hitsIn(file, '.elf', NORDIC)).toHaveLength(1);
  });

  it('lets a range end exactly where a region begins', () => {
    const file = buildElf({ segments: [{ paddr: 0x0fff_ff00, filesz: 0x100 }] });
    expect(hitsIn(file, '.elf', NORDIC)).toEqual([]);
  });

  it('finds an ELF with a UICR PT_LOAD, and names the section', () => {
    const file = buildElf({
      segments: [
        { paddr: 0x0000_0000, filesz: 0x100 },
        { paddr: 0x1000_1014, filesz: 8 },
      ],
      sections: [
        { name: '.text', segment: 0, addr: 0, size: 0x100 },
        { name: '.uicr_bootloader', segment: 1, addr: 0x1000_1014, size: 8 },
      ],
    });
    const hits = hitsIn(file, '.elf', NORDIC);
    expect(hits).toHaveLength(1);
    expect(hits[0]?.sections).toEqual(['.uicr_bootloader']);
  });

  it('finds the same thing in ELF64', () => {
    const file = buildElf({ wide: true, segments: [{ paddr: 0x1000_1208, filesz: 4 }] });
    expect(hitsIn(file, '.elf', NORDIC)).toHaveLength(1);
  });

  it('ignores a zero-filesz segment and a NOBITS section inside a region', () => {
    const file = buildElf({
      segments: [
        { paddr: 0x0800_0000, filesz: 8 },
        { paddr: 0x1fff_f800, filesz: 0, memsz: 0x10 },
      ],
      sections: [{ name: '.noinit', type: SHT_NOBITS, addr: 0x1fff_f800, size: 0x10 }],
    });
    expect(hitsIn(file, '.elf')).toEqual([]);
  });

  it('finds nothing in ordinary images', () => {
    expect(hitsIn(normalElf(), '.elf')).toEqual([]);
    expect(hitsIn(normalHex(), '.hex')).toEqual([]);
  });

  it('allows initialised CCM RAM, whose virtual address means nothing on that chip', () => {
    const file = buildElf({
      segments: [{ paddr: 0x0800_0100, vaddr: 0x1000_1800, filesz: 0x100 }],
    });
    expect(hitsIn(file, '.elf')).toEqual([]);
  });
});

describe('the refusal itself', () => {
  let root: string;

  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'embedded-mcp-guard-'));
  });

  afterAll(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  async function refused(name: string, bytes: Uint8Array, target = NORDIC, address?: string) {
    const file = path.join(root, name);
    await fs.writeFile(file, bytes);
    const error = await assertFirmwareAllowed({
      file,
      extension: path.extname(name),
      address,
      target,
    }).catch((err: unknown) => err);
    if (!(error instanceof EmbeddedError)) throw new Error(`not refused: ${String(error)}`);
    return error;
  }

  const uicrElf = buildElf({
    segments: [{ paddr: 0x1000_1014, filesz: 8 }],
    sections: [{ name: '.uicr', addr: 0x1000_1014, size: 8 }],
  });

  it('is NEVER_ALLOWED, and says the range, the section and the region', async () => {
    const error = await refused('app.elf', uicrElf);
    expect(error.code).toBe('NEVER_ALLOWED');
    expect(error.message).toContain('0x10001014-0x1000101B');
    expect(error.message).toContain('section .uicr');
    expect(error.message).toContain('nRF51/nRF52 FICR and UICR (0x10000000-0x10001FFF)');
  });

  it('tells a person the objcopy command for that section and file', async () => {
    const error = await refused('my app.elf', uicrElf);
    expect(error.remediation?.[0]).toContain(
      'arm-none-eabi-objcopy --remove-section .uicr "my app.elf"',
    );
  });

  it('offers no override, and points at the vendor tool instead', async () => {
    const error = await refused('app.elf', uicrElf);
    expect(error.hint).toContain('no override');
    expect(error.remediation?.join(' ')).toContain('vendor tool');
  });

  it('carries the hits as data, capped so one bad file cannot fill a response', async () => {
    const records: string[] = [linearBase(0x1000)];
    for (let i = 0; i < 40; i += 2) records.push(hexRecord(0, 0x1000 + i * 2, [1]));
    const error = await refused('many.hex', hexFile(...records, HEX_EOF));
    const details = error.details as { hits: unknown[]; totalHits: number };
    expect(details.hits.length).toBeLessThanOrEqual(8);
    expect(details.totalHits).toBe(20);
    expect(error.message).toContain('19 other write(s)');
  });

  it('names the lines of a HEX file', async () => {
    const error = await refused(
      'a.hex',
      hexFile(linearBase(0x1000), hexRecord(0, 0x1208, [0]), HEX_EOF),
    );
    expect(error.message).toContain('from line 2');
    expect(error.remediation?.[0]).toContain('Delete those records');
  });

  it('refuses a .bin whose base is fine but whose length reaches the region', async () => {
    const error = await refused('a.bin', Buffer.alloc(0x2000), NORDIC, '0x0fffff00');
    expect(error.code).toBe('NEVER_ALLOWED');
    expect(error.remediation?.[0]).toContain('raw image');
  });

  it('says so plainly when a stripped ELF has no section to name', async () => {
    const stripped = buildElf({ segments: [{ paddr: 0x1000_1014, filesz: 8 }] });
    const error = await refused('stripped.elf', stripped);
    expect(error.message).toContain('PT_LOAD segment 0');
    expect(error.remediation?.[0]).toContain('linker script');
  });

  it('allows an ordinary image', async () => {
    const file = path.join(root, 'ok.elf');
    await fs.writeFile(file, normalElf(0));
    await expect(
      assertFirmwareAllowed({ file, extension: '.elf', target: NORDIC }),
    ).resolves.toBeUndefined();
  });
});
