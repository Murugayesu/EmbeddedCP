/**
 * The refusal: a firmware file that would write protected memory does not get flashed.
 *
 * Flash tools call this before anything runs, dry runs included, so a preview shows the
 * same refusal the real run would hit. There is no override. A bootloader's UICR entry
 * or a section in ST system memory can look legitimate, but a flash tool driven by a
 * model is the wrong place to decide that, so the error says exactly what was hit and
 * how to strip it, and a person who means it can use the vendor's own tool.
 */

import { EmbeddedError } from '../errors.js';
import type { FlashTarget, ProtectedRegion } from './protected.js';
import { describeRegion, protectedRegions } from './protected.js';
import { hex32 } from './ranges.js';
import type { FirmwareKind, WriteRange } from './regions.js';
import { firmwareRegions } from './regions.js';

export interface ProtectedHit {
  region: ProtectedRegion;
  range: WriteRange;
  /** The part of the range inside the region. */
  start: number;
  end: number;
  /** Named ELF sections that reach the region. */
  sections: string[];
}

/** Enough to act on; a file with hundreds of hits needs one fix, not a long error. */
const MAX_REPORTED_HITS = 8;

function overlaps(a: { start: number; end: number }, b: { start: number; end: number }): boolean {
  return a.start < b.end && b.start < a.end;
}

function hitOf(range: WriteRange, region: ProtectedRegion): ProtectedHit {
  return {
    region,
    range,
    start: Math.max(range.start, region.start),
    end: Math.min(range.end, region.end),
    sections: range.sections.filter((s) => overlaps(s, region)).map((s) => s.name),
  };
}

/**
 * `stm32_flash` names no chip, so every STM32 firmware meets the WB0/WL3 OTP row, and
 * F4 or G4 CCM data and L4 SRAM2 run at those addresses with their bytes in flash.
 * Holding that against them would refuse firmware that is linked correctly. A real
 * write there is still refused; what this lets by is a section-reading tool on a WB0.
 */
function excused(range: WriteRange, region: ProtectedRegion): boolean {
  return range.loadedElsewhere === true && region.chipUnconfirmed === true;
}

export function findProtectedWrites(
  ranges: readonly WriteRange[],
  regions: readonly ProtectedRegion[],
): ProtectedHit[] {
  const hits: ProtectedHit[] = [];
  for (const range of ranges) {
    const found = regions.filter((region) => overlaps(range, region) && !excused(range, region));
    const named = found.filter((region) => region.catchAll !== true);
    for (const region of named.length > 0 ? named : found) hits.push(hitOf(range, region));
  }
  return hits;
}

function quoted(name: string): string {
  return /^[A-Za-z0-9_.-]+$/.test(name) ? name : `"${name}"`;
}

function stripSteps(hit: ProtectedHit, kind: FirmwareKind, file: string): string[] {
  const shown = quoted(file);
  if (kind === 'bin') {
    return ['Use a lower address or a smaller image: a raw image covers every byte from there on.'];
  }
  if (kind === 'elf') {
    const named = hit.sections[0];
    return [
      named === undefined
        ? 'No section name is available for it, so remove that output section from the linker script and rebuild.'
        : `Strip it: arm-none-eabi-objcopy --remove-section ${named} ${shown}, or drop it from the linker script and rebuild.`,
    ];
  }
  return [
    `Delete those records from ${shown}, or strip the section from the .elf with arm-none-eabi-objcopy --remove-section <name> and generate this file again.`,
  ];
}

function refusal(hits: ProtectedHit[], kind: FirmwareKind, file: string): EmbeddedError {
  const first = hits[0];
  if (!first) return new EmbeddedError('INTERNAL', 'A refusal was raised with nothing hit.');
  const where = first.sections.length > 0 ? `section ${first.sections.join(', ')} in ` : '';
  const others = hits.length > 1 ? ` ${hits.length - 1} other write(s) were refused too.` : '';
  return new EmbeddedError(
    'NEVER_ALLOWED',
    `${file} would write ${hex32(first.start)}-${hex32(first.end - 1)}, inside ` +
      `${describeRegion(first.region)}, from ${where}${first.range.origin}.${others}`,
    {
      hint: 'This server refuses known option-byte, OTP, UICR and FICR ranges because one wrong value can lock a chip for good, and there is no override. The STM32WB0/WL3 readout-protection location remains unverified; do not rely on this guard as complete coverage for those chips.',
      remediation: [
        ...stripSteps(first, kind, file),
        'If it is meant to be there, as a bootloader UICR entry may be, flash it yourself with the vendor tool.',
      ],
      details: {
        file,
        hits: hits.slice(0, MAX_REPORTED_HITS).map((hit) => ({
          region: hit.region.name,
          regionStart: hex32(hit.region.start),
          regionEnd: hex32(hit.region.end - 1),
          start: hex32(hit.start),
          end: hex32(hit.end - 1),
          origin: hit.range.origin,
          sections: hit.sections,
        })),
        totalHits: hits.length,
      },
    },
  );
}

export interface FirmwareCheck {
  file: string;
  extension: string;
  /** Only for a `.bin`, which has no addresses of its own. */
  address?: string | undefined;
  target: FlashTarget;
}

/** Throws unless every byte of the file lands outside protected memory. */
export async function assertFirmwareAllowed(check: FirmwareCheck): Promise<void> {
  const { kind, ranges } = await firmwareRegions(check.file, check.extension, check.address);
  const hits = findProtectedWrites(ranges, protectedRegions(check.target));
  if (hits.length === 0) return;
  throw refusal(hits, kind, check.file.split(/[\\/]/).pop() ?? check.file);
}
