/**
 * The device table, and what it stops. Every family the adapter claims must be in
 * it, because a gap there is a sector check that silently does nothing.
 */

import { describe, expect, it } from 'vitest';
import {
  allDevices,
  candidateLayouts,
  checkSectors,
  eraseUnit,
  familyNotes,
  findDevice,
  flashBase,
  inExternalMemory,
  inInternalFlash,
} from '../../../../src/adapters/stm32/devices.js';

const SERIES = [
  'STM32F0',
  'STM32F1',
  'STM32F2',
  'STM32F3',
  'STM32F4',
  'STM32F7',
  'STM32G0',
  'STM32G4',
  'STM32H5',
  'STM32H7',
  'STM32L0',
  'STM32L1',
  'STM32L4',
  'STM32L5',
  'STM32U0',
  'STM32U3',
  'STM32U5',
  'STM32WB',
  'STM32WL',
  'STM32WBA',
  'STM32C0',
  'STM32N6',
];

function device(id: number) {
  const found = findDevice(id);
  if (!found) throw new Error(`0x${id.toString(16)} is not in the table`);
  return found;
}

describe('the generated table', () => {
  it.each(SERIES)('covers %s', (series) => {
    expect(allDevices().some((d) => d.series === series)).toBe(true);
  });

  it('has every device id from the 97 database files (0x485 has two), and a flash layout for every MCU that has flash', () => {
    const all = allDevices();
    expect(all).toHaveLength(96);
    const flashless = all.filter((d) => d.layouts.length === 0).map((d) => d.series);
    expect(new Set(flashless)).toEqual(new Set(['STM32N6', 'STM32MP']));
  });

  it('finds a device from each spelling the CLI uses', () => {
    expect(findDevice('0x413')?.series).toBe('STM32F4');
    expect(findDevice('0x0431')?.series).toBe('STM32F4');
    expect(findDevice('0431')?.series).toBe('STM32F4');
    expect(findDevice('nonsense')).toBeUndefined();
    expect(findDevice(undefined)).toBeUndefined();
  });

  it('sums sizes from the sectors, past the typo in the database for 0x433', () => {
    expect(device(0x433).layouts[0]?.sizeBytes).toBe(512 * 1024);
  });
});

describe('sector numbering differs by family', () => {
  it('reads sector 5 of an F4 as 128 KB at 0x08020000', () => {
    const check = checkSectors(device(0x413), 1024 * 1024, [5]);
    expect(check.located).toEqual([{ code: 5, address: 0x0802_0000, sizeBytes: 0x20000 }]);
  });

  it('reads page 5 of an F103 Blue Pill as 1 KB at 0x08001400', () => {
    const check = checkSectors(device(0x410), 128 * 1024, [5]);
    expect(check.located).toEqual([{ code: 5, address: 0x0800_1400, sizeBytes: 0x400 }]);
  });

  it('reads page 5 of an L0 as 128 bytes', () => {
    expect(checkSectors(device(0x417), 64 * 1024, [5]).located[0]?.sizeBytes).toBe(128);
  });

  it('refuses a code past the end of the part, naming what is valid', () => {
    const check = checkSectors(device(0x423), 256 * 1024, [6]);
    expect(check.invalid).toEqual([6]);
    expect(check.validRanges).toEqual(['0-5']);
  });

  it('knows bank 2 numbering jumps on an L4', () => {
    const check = checkSectors(device(0x415), 1024 * 1024, [255, 256, 700]);
    expect(check.invalid).toEqual([700]);
    expect(check.located.map((s) => s.code)).toContain(256);
  });

  it('will not give an address that depends on the dual-bank option byte', () => {
    const check = checkSectors(device(0x469), 512 * 1024, [100]);
    expect(check.located).toEqual([]);
    expect(check.ambiguous).toEqual([100]);
  });

  it('falls back to every layout when the reported size matches none', () => {
    const d = device(0x413);
    expect(candidateLayouts(d, 768 * 1024)).toEqual(d.layouts);
  });

  it('calls F4 and H7 units sectors, and F1 and L0 units pages', () => {
    expect(eraseUnit(device(0x413))).toBe('sector');
    expect(eraseUnit(device(0x450))).toBe('sector');
    expect(eraseUnit(device(0x410))).toBe('page');
    expect(eraseUnit(device(0x417))).toBe('page');
  });
});

describe('where firmware can go', () => {
  it('knows the parts whose flash is not at 0x08000000', () => {
    expect(flashBase(device(0x01e))).toBe(0x1004_0000);
    expect(flashBase(device(0x413))).toBe(0x0800_0000);
  });

  it.each([
    ['F4 option bytes', 0x1fff_c000],
    ['F1 option bytes', 0x1fff_f800],
    ['L4 option bytes', 0x1fff_7800],
    ['F4 flash controller', 0x4002_3c14],
    ['U5 OTP', 0x0bfa_0000],
    ['SRAM', 0x2000_0000],
    ['flash size register', 0x1fff_7a22],
  ])('keeps %s out of the writable range', (_name, address) => {
    expect(inInternalFlash(address)).toBe(false);
  });

  it('accepts real flash on every layout in the table', () => {
    for (const d of allDevices()) {
      for (const layout of d.layouts) {
        for (const run of layout.runs) expect(inInternalFlash(run.address)).toBe(true);
      }
    }
  });

  it('tells external memory apart from a bad address', () => {
    expect(inExternalMemory(0x9000_0000)).toBe(true);
    expect(inExternalMemory(0x7000_0000)).toBe(true);
    expect(inExternalMemory(0x0800_0000)).toBe(false);
  });
});

describe('family notes', () => {
  it('says the N6 needs an external loader', () => {
    expect(familyNotes(device(0x486)).join(' ')).toContain('external loader');
  });

  it('names the access port of the second core on dual-core parts', () => {
    expect(familyNotes(device(0x450)).join(' ')).toContain('3 the Cortex-M4');
    expect(familyNotes(device(0x497)).join(' ')).toContain('1 the Cortex-M0+');
  });

  it('warns that the top of a WB holds the wireless stack', () => {
    expect(familyNotes(device(0x495)).join(' ')).toContain('wireless stack');
  });
});
