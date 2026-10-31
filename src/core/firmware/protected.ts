/**
 * Memory a firmware file must never write, for every flash tool that takes one.
 *
 * These addresses hold what can lock a chip for good: STM32 option bytes (including
 * read-out protection) and OTP, and Nordic UICR (including APPROTECT).
 *
 * The STM32 rows come from the `MirrorOptionBytes`, `Option Bytes` and `OTP` entries
 * of STM32CubeProgrammer 2.22.0's `Data_Base` XML, the same files behind
 * `src/adapters/stm32/device-table.ts`, read across every device file there.
 * Three findings from that data shaped the table:
 *
 * - Everything is refused on every STM32 whatever the chip name says, because which
 *   chip is attached is unknown to `stm32_flash` before it connects, and none of
 *   these addresses is memory on another family. The one exception is `onlyOn` below.
 * - 0x1FFF0000-0x1FFFFFFF alone would miss real option bytes. L0 and L1 keep theirs at
 *   0x1FF80000, L4+ at 0x1FF00000, dual-bank F4 at 0x1FFEC008, and F7 keeps OTP at
 *   0x1FF07800 and 0x1FF0F000, so the catch-all starts at 0x1FF00000.
 * - On C5, H5, H7, L5, U0, U3, U5, V8 and WBA the option bytes exist only as flash
 *   controller registers, which the peripheral row below covers.
 *
 * STM32WB0 and WL3 have a gap. The database gives their read-out protection the
 * placeholder address 0xF9F9F9F9, and its 0x10040000 entry is a device-id read at the
 * base of flash, so neither is a row here, and that protection word is not covered.
 *
 * The Nordic rows are from product specifications, not from anything run. [R]
 * `src/adapters/probe/argv.ts` checks `.bin` addresses against the same rows.
 */

import { hex32 } from './ranges.js';

export type ChipFamily = 'stm32' | 'nordic' | 'other';

export interface ProtectedRegion {
  name: string;
  start: number;
  /** One past the last byte. */
  end: number;
  /** Refused only if nothing more specific in the table covers the write. */
  catchAll?: boolean;
  /**
   * Set where the address is ordinary memory on other chips of the family, so a known
   * chip of another kind is exempt. With no chip name, the row applies.
   */
  onlyOn?: RegExp;
  /** Set by `protectedRegions` on an `onlyOn` row kept only because no chip was named. */
  chipUnconfirmed?: boolean;
}

/** What is known about a target before anything has connected to it. */
export interface FlashTarget {
  families: readonly ChipFamily[];
  chip?: string;
}

const STM32_REGIONS: readonly ProtectedRegion[] = [
  { name: 'STM32V8 OTP', start: 0x08ff_8000, end: 0x08ff_9000 },
  { name: 'STM32C5 OTP', start: 0x08ff_e000, end: 0x08ff_f200 },
  { name: 'STM32H5/H7 OTP', start: 0x08ff_f000, end: 0x08ff_f800 },
  { name: 'STM32WBA OTP', start: 0x0bf8_d000, end: 0x0bf8_d200 },
  { name: 'STM32WBA OTP', start: 0x0bf9_0000, end: 0x0bf9_0200 },
  { name: 'STM32L5/U3/U5/WBA OTP', start: 0x0bfa_0000, end: 0x0bfa_0200 },
  {
    name: 'STM32WB0/WL3 OTP',
    start: 0x1000_1800,
    end: 0x1000_1c00,
    // CCM RAM on F3, F4 and G4, and SRAM2 on L4, sit at this address.
    onlyOn: /^stm32(wb0|wl3)/i,
  },
  { name: 'STM32L4+ option bytes', start: 0x1ff0_0000, end: 0x1ff0_1024 },
  { name: 'STM32F7 OTP', start: 0x1ff0_7800, end: 0x1ff0_7a00 },
  { name: 'STM32F7 OTP', start: 0x1ff0_f000, end: 0x1ff0_f480 },
  { name: 'STM32L0/L1 option bytes', start: 0x1ff8_0000, end: 0x1ff8_0088 },
  { name: 'STM32F4 bank 2 option bytes', start: 0x1ffe_c008, end: 0x1ffe_c01c },
  { name: 'STM32F7 option bytes', start: 0x1fff_0000, end: 0x1fff_002c },
  { name: 'STM32U0 OTP', start: 0x1fff_6800, end: 0x1fff_6c00 },
  { name: 'STM32C0/G0/G4/L4/WB/WL OTP', start: 0x1fff_7000, end: 0x1fff_7400 },
  {
    name: 'STM32C0/G0/G4/L4/WB/WL option bytes, or F2/F4 OTP',
    start: 0x1fff_7800,
    end: 0x1fff_7a10,
  },
  { name: 'STM32WB option bytes', start: 0x1fff_8000, end: 0x1fff_8080 },
  { name: 'STM32F2/F4 option bytes', start: 0x1fff_c000, end: 0x1fff_c010 },
  { name: 'STM32F0/F1/F3/G4/L4/WB0/WL3 option bytes', start: 0x1fff_f800, end: 0x1fff_f830 },
  {
    name: 'the STM32 system area (option bytes, OTP and ST system memory)',
    start: 0x1ff0_0000,
    end: 0x2000_0000,
    catchAll: true,
  },
];

/** [R] From Nordic's product specifications; `.bin` addresses use the same ranges. */
export const NORDIC_REGIONS: readonly ProtectedRegion[] = [
  { name: 'nRF51/nRF52 FICR and UICR', start: 0x1000_0000, end: 0x1000_2000 },
  { name: 'nRF53/nRF54L/nRF91 FICR and UICR', start: 0x00ff_0000, end: 0x0100_0000 },
  { name: 'nRF53 network core FICR and UICR', start: 0x01ff_0000, end: 0x0200_0000 },
];

/**
 * Cortex-M peripheral and system space. Flash controllers live here, so a file that
 * loads into it can reach option bytes through their registers.
 */
const MAPPED_REGIONS: readonly ProtectedRegion[] = [
  { name: 'peripheral registers', start: 0x4000_0000, end: 0x6000_0000 },
  { name: 'the system address space', start: 0xe000_0000, end: 0x1_0000_0000 },
];

function familyOf(name: string): ChipFamily {
  if (/^stm32/i.test(name)) return 'stm32';
  if (/^nrf/i.test(name)) return 'nordic';
  return 'other';
}

/**
 * Every name counts, because a config name decides what OpenOCD talks to whatever
 * the chip argument says: `chip: x, openocdTarget: nrf52` is a Nordic target.
 */
export function targetFromNames(names: ReadonlyArray<string | undefined>): FlashTarget {
  const known = names.filter((name): name is string => name !== undefined);
  const families = [...new Set(known.map(familyOf))];
  const chip = known.find((name) => familyOf(name) === 'stm32');
  return { families, ...(chip === undefined ? {} : { chip }) };
}

export function protectedRegions(target: FlashTarget): ProtectedRegion[] {
  const regions: ProtectedRegion[] = [];
  if (target.families.includes('stm32')) {
    for (const region of STM32_REGIONS) {
      const chip = target.chip;
      if (!region.onlyOn || (chip !== undefined && region.onlyOn.test(chip))) regions.push(region);
      else if (chip === undefined) regions.push({ ...region, chipUnconfirmed: true });
    }
  }
  if (target.families.includes('nordic')) regions.push(...NORDIC_REGIONS);
  regions.push(...MAPPED_REGIONS);
  return regions;
}

export function describeRegion(region: ProtectedRegion): string {
  return `${region.name} (${hex32(region.start)}-${hex32(region.end - 1)})`;
}
