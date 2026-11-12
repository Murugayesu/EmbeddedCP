/**
 * Checking caller-chosen binaries before they go near a chip.
 *
 * This is how firmware from PlatformIO, the Arduino IDE or a release download
 * reaches esp_flash: there is no flasher_args.json to trust, so everything
 * flasher_args.json would have guaranteed is checked here instead, before the
 * board is reset.
 */

import path from 'node:path';
import { EmbeddedError } from '../../core/errors.js';
import { resolveInsideRoots } from '../arduino/index.js';
import type { FlashImage } from './argv.js';
import { hex } from './argv.js';
import { chipProfile } from './chips.js';
import type { IdfFs } from './files.js';
import { parseHexOffset } from './flasher-args.js';

/**
 * Flash erases in 4 KiB sectors on every chip esptool supports, so a write at an
 * unaligned offset would also erase the bytes before it.
 */
const SECTOR = 0x1000;
/** The largest flash size esptool has a name for. */
const MAX_FLASH_BYTES = 128 * 1024 * 1024;
/** Containers esptool would write verbatim, leaving a chip that cannot boot. */
const NOT_A_FLASH_IMAGE = /\.(elf|map|uf2)$/i;

export type SizedImage = FlashImage & { bytes: number };

export interface ImageCheckOptions {
  files: IdfFs;
  roots: readonly string[];
  chip?: string | undefined;
}

export interface CheckedImages {
  images: SizedImage[];
  /** Worth showing a person before they confirm; none of these stop the write. */
  notes: string[];
}

export async function checkImages(
  raw: Array<{ offset: string; path: string }>,
  options: ImageCheckOptions,
): Promise<CheckedImages> {
  const images: SizedImage[] = [];
  for (const entry of raw) {
    const offset = parseHexOffset(entry.offset);
    if (offset === undefined || offset % SECTOR !== 0 || offset >= MAX_FLASH_BYTES) {
      throw new EmbeddedError(
        'ADDRESS_INVALID',
        `\`${entry.offset}\` is not a usable flash offset.`,
        {
          hint: 'Offsets are hex with a 0x prefix and a multiple of 0x1000: flash erases in 4 KiB sectors, so an unaligned write also erases the bytes before it.',
          remediation: [
            'Use a value such as 0x0, 0x1000, 0x8000 or 0x10000, as your build tool printed it.',
          ],
          details: { offset: entry.offset },
        },
      );
    }
    const file = await resolveInsideRoots(entry.path, options.roots, { label: 'image' });
    if (NOT_A_FLASH_IMAGE.test(file)) {
      throw new EmbeddedError('ARTIFACT_INVALID', `${file} is not a raw flash image.`, {
        remediation: ['Pass the .bin the build produced beside it, not the ELF or UF2.'],
        details: { file },
      });
    }
    const stat = await options.files.stat(file);
    if (!stat?.isFile || stat.size === 0) {
      throw new EmbeddedError('ARTIFACT_INVALID', `${file} is not a non-empty file.`, {
        remediation: ['Pass the path of a .bin produced by a build.'],
        details: { file },
      });
    }
    images.push({ offset, file, bytes: stat.size });
  }
  assertNoOverlap(images);
  return { images, notes: bootloaderNotes(images, options.chip) };
}

/**
 * The checks above, for images a project's `flasher_args.json` lists. That file is
 * written by the build, but nothing proves a build wrote it: a hand-written one could
 * put an ELF or a UF2 at any offset, decimal and unaligned included, with no
 * confirmation. So a project flash meets the same layout rules as raw images.
 */
export function assertImageLayout(images: SizedImage[]): void {
  for (const image of images) {
    if (image.offset % SECTOR !== 0 || image.offset >= MAX_FLASH_BYTES) {
      throw new EmbeddedError(
        'ADDRESS_INVALID',
        `The build lists ${path.basename(image.file)} at ${hex(image.offset)}, which is not a ` +
          'usable flash offset.',
        {
          hint: 'Offsets must be a multiple of 0x1000 inside the flash: flash erases in 4 KiB sectors.',
          remediation: ['Rebuild with esp_build to regenerate flasher_args.json.'],
          details: { file: image.file, offset: image.offset },
        },
      );
    }
    if (NOT_A_FLASH_IMAGE.test(image.file) || image.bytes === 0) {
      throw new EmbeddedError(
        'ARTIFACT_INVALID',
        `The build lists ${image.file}, which is not a raw flash image.`,
        {
          remediation: ['Rebuild with esp_build to regenerate flasher_args.json.'],
          details: { file: image.file },
        },
      );
    }
  }
  assertNoOverlap(images);
}

function assertNoOverlap(images: SizedImage[]): void {
  const sorted = [...images].sort((a, b) => a.offset - b.offset);
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1];
    const cur = sorted[i];
    if (prev && cur && prev.offset + prev.bytes > cur.offset) {
      throw new EmbeddedError(
        'ADDRESS_INVALID',
        `The image at ${hex(prev.offset)} overlaps the one at ${hex(cur.offset)}.`,
        {
          remediation: ['Check the offsets; each image must end before the next one starts.'],
          details: { first: prev.file, second: cur.file },
        },
      );
    }
  }
}

/**
 * The ROM looks for the bootloader at one fixed offset per chip, and it differs
 * across the family (0x0, 0x1000, 0x2000). Reported rather than refused: the
 * name is only a hint, and a custom layout can be deliberate.
 */
function bootloaderNotes(images: SizedImage[], chip: string | undefined): string[] {
  const named = images.filter((i) => /bootloader/i.test(path.basename(i.file)));
  if (named.length === 0) return [];
  const profile = chipProfile(chip);
  if (!profile) {
    return ['Pass `chip` so the bootloader offset can be checked: it differs between chips.'];
  }
  return named
    .filter((i) => i.offset !== profile.bootloaderOffset)
    .map(
      (i) =>
        `${path.basename(i.file)} is at ${hex(i.offset)}, but the ${profile.label} ROM loads its bootloader from ${hex(profile.bootloaderOffset)}; it will not boot from there.`,
    );
}
