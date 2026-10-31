/**
 * What is known about each STM32 family, keyed by device id.
 *
 * Sector numbers mean wildly different things across the range: sector 5 is
 * 128 KB on an F4, a 1 KB page on an F1 and a 128-byte page on an L0, and bank 2
 * numbering starts at 12, 128, 256 or 1024 depending on the part. A model cannot
 * be expected to know that, so erase requests are checked against this table,
 * which is generated from CubeProgrammer's own device database rather than typed
 * from memory (see `device-table.ts`).
 *
 * Several layouts can share one device id and one flash size, because dual-bank
 * mode is an option byte. Lookups therefore answer over every layout that fits
 * the reported size: a code is valid if any fits, and an address is given only
 * when all of them agree.
 */

import { EmbeddedError } from '../../core/errors.js';
import { DEVICE_TABLE_SOURCE, RAW_DEVICE_TABLE } from './device-table.js';

export { DEVICE_TABLE_SOURCE };

export type RdpScheme = 'aa' | 'f1' | 'tz' | 'c5' | 'wb0' | 'ps' | 'none';

export interface FlashRun {
  firstCode: number;
  address: number;
  count: number;
  size: number;
}

export interface FlashLayout {
  dualBank: boolean;
  sizeBytes: number;
  runs: FlashRun[];
}

export interface DeviceEntry {
  id: number;
  series: string;
  name: string;
  cpu: string;
  rdp: RdpScheme;
  hasEeprom: boolean;
  isMpu: boolean;
  /** Empty when the part has no internal flash: the N6 and the MPUs. */
  layouts: FlashLayout[];
}

const SCHEMES: ReadonlySet<string> = new Set(['aa', 'f1', 'tz', 'c5', 'wb0', 'ps']);

function parseRun(text: string): FlashRun | undefined {
  const m = /^(\d+)@([0-9A-F]+):(\d+)x([0-9A-F]+)$/.exec(text);
  if (!m?.[1] || !m[2] || !m[3] || !m[4]) return undefined;
  return {
    firstCode: Number(m[1]),
    address: Number.parseInt(m[2], 16),
    count: Number(m[3]),
    size: Number.parseInt(m[4], 16),
  };
}

function parseLayout(text: string): FlashLayout | undefined {
  const runs = text
    .slice(2)
    .split(',')
    .map(parseRun)
    .filter((r): r is FlashRun => r !== undefined);
  if (runs.length === 0) return undefined;
  return {
    dualBank: text.startsWith('D:'),
    sizeBytes: runs.reduce((sum, r) => sum + r.count * r.size, 0),
    runs,
  };
}

function parseRow(line: string): DeviceEntry | undefined {
  const [id, series, name, cpu, rdp, flags, layouts] = line.split('|');
  if (!id || !series || !name || !cpu || !rdp || !flags || !layouts) return undefined;
  return {
    id: Number.parseInt(id, 16),
    series,
    name,
    cpu,
    rdp: SCHEMES.has(rdp) ? (rdp as RdpScheme) : 'none',
    hasEeprom: flags.includes('e'),
    isMpu: flags.includes('m'),
    layouts:
      layouts === '-'
        ? []
        : layouts
            .split(';')
            .map(parseLayout)
            .filter((l): l is FlashLayout => l !== undefined),
  };
}

let byId: Map<number, DeviceEntry> | undefined;

function table(): Map<number, DeviceEntry> {
  if (byId) return byId;
  byId = new Map();
  for (const line of RAW_DEVICE_TABLE.split('\n')) {
    const row = parseRow(line.trim());
    if (row) byId.set(row.id, row);
  }
  return byId;
}

export function allDevices(): DeviceEntry[] {
  return [...table().values()];
}

/** Accepts the CLI's spellings: `0x413`, `0x0431`, and the DFU listing's `0431`. */
export function findDevice(id: string | number | undefined): DeviceEntry | undefined {
  if (id === undefined) return undefined;
  const numeric = typeof id === 'number' ? id : Number.parseInt(id.replace(/^0x/i, ''), 16);
  return Number.isNaN(numeric) ? undefined : table().get(numeric);
}

/**
 * The layouts that could be in use. Falls back to all of them when the reported
 * size matches none, because a binned part can report less flash than any layout
 * the database describes; a check too lenient there beats refusing a real sector.
 */
export function candidateLayouts(device: DeviceEntry, flashSizeBytes?: number): FlashLayout[] {
  if (flashSizeBytes === undefined) return device.layouts;
  const fitting = device.layouts.filter((l) => l.sizeBytes === flashSizeBytes);
  return fitting.length > 0 ? fitting : device.layouts;
}

export interface SectorLocation {
  code: number;
  address: number;
  sizeBytes: number;
}

function locate(layout: FlashLayout, code: number): SectorLocation | undefined {
  for (const run of layout.runs) {
    if (code >= run.firstCode && code < run.firstCode + run.count) {
      const index = code - run.firstCode;
      return { code, address: run.address + index * run.size, sizeBytes: run.size };
    }
  }
  return undefined;
}

export interface SectorCheck {
  /** Codes that exist in no candidate layout. */
  invalid: number[];
  /** Codes whose address is the same in every layout that has them. */
  located: SectorLocation[];
  /** Codes that exist, but sit at different addresses in different bank modes. */
  ambiguous: number[];
  /** What the part does have, for the error message. */
  validRanges: string[];
}

export function checkSectors(
  device: DeviceEntry,
  flashSizeBytes: number | undefined,
  sectors: readonly number[],
): SectorCheck {
  const layouts = candidateLayouts(device, flashSizeBytes);
  const out: SectorCheck = { invalid: [], located: [], ambiguous: [], validRanges: [] };
  for (const code of sectors) {
    const hits = layouts
      .map((l) => locate(l, code))
      .filter((h): h is SectorLocation => h !== undefined);
    const first = hits[0];
    if (!first) out.invalid.push(code);
    else if (hits.every((h) => h.address === first.address && h.sizeBytes === first.sizeBytes)) {
      out.located.push(first);
    } else out.ambiguous.push(code);
  }
  out.validRanges = [...new Set(layouts.map(describeCodes))];
  return out;
}

function describeCodes(layout: FlashLayout): string {
  const ranges = mergedRanges(layout.runs);
  const text = ranges.map(([a, b]) => (a === b ? `${a}` : `${a}-${b}`)).join(', ');
  return layout.dualBank ? `${text} (dual-bank mode)` : text;
}

function mergedRanges(runs: readonly FlashRun[]): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const run of runs) {
    const last = out[out.length - 1];
    const end = run.firstCode + run.count - 1;
    if (last && last[1] + 1 === run.firstCode) last[1] = end;
    else out.push([run.firstCode, end]);
  }
  return out;
}

/** The families whose reference manuals call the erase unit a sector, not a page. */
const SECTOR_SERIES = /^STM32(F2|F4|F7|H5|H7|C5|V8)/;

export function eraseUnit(device: DeviceEntry): 'sector' | 'page' {
  return SECTOR_SERIES.test(device.series) ? 'sector' : 'page';
}

export function flashBase(device: DeviceEntry): number | undefined {
  return device.layouts[0]?.runs[0]?.address;
}

/**
 * Where a raw image may go, over every family in the table.
 *
 * `-d file.bin <address>` will write to whatever address it is given, and option
 * bytes, OTP and the flash controller's registers are all addressable. An
 * unchecked address would therefore be a way to reach option-byte writes, which
 * this server refuses outright. Secure-alias views of the same flash stay in.
 */
const PROGRAMMABLE_RANGES: ReadonlyArray<readonly [number, number]> = (() => {
  const windows = new Map<number, [number, number]>();
  for (const device of allDevices()) {
    for (const layout of device.layouts) {
      for (const run of layout.runs) {
        const end = run.address + run.count * run.size;
        const key = Math.floor(run.address / 0x0100_0000);
        const seen = windows.get(key);
        windows.set(key, [
          Math.min(seen?.[0] ?? run.address, run.address),
          Math.max(seen?.[1] ?? end, end),
        ]);
      }
    }
  }
  return [...windows.values()];
})();

export function inInternalFlash(address: number, device?: DeviceEntry): boolean {
  if (device && device.layouts.length > 0) {
    return device.layouts.some((layout) =>
      layout.runs.some(
        (run) => address >= run.address && address < run.address + run.count * run.size,
      ),
    );
  }
  return PROGRAMMABLE_RANGES.some(([start, end]) => address >= start && address < end);
}

/** XSPI, OSPI, QSPI and FMC windows, none of which a plain `-d` can program. */
export function inExternalMemory(address: number): boolean {
  return address >= 0x6000_0000 && address < 0xa000_0000;
}

/**
 * Refuses a load address outside internal flash.
 *
 * The CLI writes wherever it is pointed, and option bytes, OTP and the flash
 * controller's registers are all memory-mapped, so this check is what keeps
 * `.bin` from being a side door to option-byte writes. External memory is
 * reported separately, because it is a real target this server will not reach:
 * it needs an external loader.
 */
export function assertFlashAddress(address: string): string {
  const value = Number.parseInt(address, 16);
  if (inExternalMemory(value)) {
    throw new EmbeddedError(
      'NEVER_ALLOWED',
      `${address} is in external memory, which needs an external loader (-el).`,
      {
        hint: 'A loader is code that runs on the target, so this server refuses to take one as an argument.',
        remediation: [
          'Program external flash from the STM32CubeProgrammer window, or from STM32_Programmer_CLI yourself, with the loader for your board.',
        ],
        details: { address },
      },
    );
  }
  if (!inInternalFlash(value)) {
    throw new EmbeddedError(
      'ADDRESS_INVALID',
      `${address} is not in the internal flash of any STM32.`,
      {
        hint: 'Option bytes, OTP and peripheral registers are memory-mapped too, and this server does not write them.',
        remediation: [
          'Internal flash starts at 0x08000000 on most STM32 parts, and at 0x10040000 on STM32WB0 and STM32WL3.',
        ],
        details: { address },
      },
    );
  }
  return address;
}

/**
 * Facts a person needs that a generic flash or erase cannot convey.
 *
 * Access-port numbers come from ST's OpenOCD target scripts (stm32h7x.cfg,
 * stm32wlx.cfg), read here but not exercised against a chip. [R]
 */
export function familyNotes(device: DeviceEntry): string[] {
  const notes: string[] = [];
  if (device.isMpu) {
    notes.push(
      `${device.name} is a microprocessor. This server's STM32 tools target MCUs: flashing an MPU goes through a partition layout (.tsv), which is not offered.`,
    );
  } else if (device.layouts.length === 0) {
    notes.push(
      `${device.name} has no internal flash: firmware lives in external memory and needs an external loader, which this server refuses. Use STM32CubeProgrammer directly.`,
    );
  }
  if (device.id === 0x485) {
    notes.push(
      'STM32H7R/S has only 64 KB of boot flash; an application in external memory needs an external loader, which this server refuses.',
    );
  }
  if (device.id === 0x450) {
    notes.push(
      'STM32H745/747/755/757 are dual core and share this device id. Access port 0 is the Cortex-M7 (the default) and 3 the Cortex-M4; both cores see the same flash, so one image per core can be flashed from port 0.',
    );
  }
  if (device.id === 0x497) {
    notes.push(
      'STM32WL5x is dual core (STM32WLEx, with the same device id, is not). Access port 0 is the Cortex-M4 (the default) and 1 the Cortex-M0+, which is reachable only once it has been started.',
    );
  }
  if (device.series === 'STM32WB') {
    notes.push(
      'The top of flash holds the wireless stack and FUS, protected by the SFSA option byte. Application writes and erases must stay below it; upgrading the stack is not offered here.',
    );
  }
  return notes;
}
