/** The family table is generated, and this keeps it honest against the official list. */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  allFamilies,
  describeFamily,
  FAMILY,
  familyHex,
  familyInfo,
  parseFamily,
} from '../../../../src/adapters/pico/families.js';
import { fixturePath } from './helpers.js';

interface Official {
  id: string;
  short_name: string;
  description: string;
}

const official = JSON.parse(
  readFileSync(fixturePath('uf2/uf2families.json'), 'utf8'),
) as Official[];

describe('the family table', () => {
  it('has every entry of the official list with the same id, name and description', () => {
    for (const entry of official) {
      expect(familyInfo(Number(entry.id) >>> 0)).toEqual({
        id: Number(entry.id) >>> 0,
        name: entry.short_name,
        description: entry.description,
      });
    }
  });

  it('adds only the CYW43 id from the Pico SDK', () => {
    const known = new Set(official.map((e) => Number(e.id) >>> 0));
    expect(allFamilies().filter((f) => !known.has(f.id))).toEqual([
      expect.objectContaining({ id: FAMILY.CYW43 }),
    ]);
  });

  it('holds the Raspberry Pi ids the task and the Pico SDK both name', () => {
    expect(FAMILY.RP2040).toBe(0xe48bff56);
    expect(FAMILY.ABSOLUTE).toBe(0xe48bff57);
    expect(FAMILY.DATA).toBe(0xe48bff58);
    expect(FAMILY.RP2350_ARM_S).toBe(0xe48bff59);
    expect(FAMILY.RP2350_RISCV).toBe(0xe48bff5a);
    expect(FAMILY.RP2350_ARM_NS).toBe(0xe48bff5b);
  });
});

describe('naming a family', () => {
  it('uses the description and the id together', () => {
    expect(describeFamily(FAMILY.RP2040)).toBe('Raspberry Pi RP2040 (0xe48bff56)');
  });

  it('still says something for an id no list knows', () => {
    expect(describeFamily(0x12345678)).toBe('unknown family 0x12345678');
  });

  it('pads a short id', () => {
    expect(familyHex(0x00ff6919)).toBe('0x00ff6919');
  });
});

describe('parseFamily', () => {
  it('accepts a short name in any case', () => {
    expect(parseFamily('nrf52840')).toBe(0xada52840);
  });

  it('accepts a hex id', () => {
    expect(parseFamily('0xADA52840')).toBe(0xada52840);
  });

  it('refuses anything else, including something shaped like an option', () => {
    expect(() => parseFamily('--force')).toThrow(/not a UF2 family/);
    expect(() => parseFamily('52840')).toThrow(/not a UF2 family/);
  });
});
