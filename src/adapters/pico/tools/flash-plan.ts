/**
 * Deciding what a flash will do, before anything touches a device.
 *
 * The result of a pico_flash call has to say which of two very different things
 * happened, so the choice is made here, in one place, and carries its reason. The
 * drive is preferred for a `.uf2`: it needs no tool and no driver, and it is the
 * only path that handles multi-chip files, because the boot ROM picks the right
 * image itself.
 */

import fs from 'node:fs/promises';
import { EmbeddedError } from '../../../core/errors.js';
import type { FirmwareFormat } from '../argv.js';
import { FIRMWARE_FORMATS } from '../argv.js';
import type { ElfSummary } from '../elf.js';
import { assertRpElf, inspectElf } from '../elf.js';
import type { Uf2Report } from '../uf2.js';
import { assertUf2Valid, inspectUf2 } from '../uf2.js';
import type { SuspendedSession } from './common.js';

export type FlashMethod = 'volume' | 'picotool';

export interface FlashArgs {
  file: string;
  method?: 'auto' | FlashMethod | undefined;
  volume?: string | undefined;
  family?: string | undefined;
  serial?: string | undefined;
  force?: boolean | undefined;
  address?: string | undefined;
  verify?: boolean | undefined;
  dryRun?: boolean | undefined;
}

export interface FlashData {
  executed: boolean;
  method: FlashMethod;
  /** Why this path was taken, in words. */
  because: string;
  file: string;
  format: FirmwareFormat;
  bytes: number;
  /** Families in the file, named. Absent for `.elf` and `.bin`. */
  fileFamilies?: string[];
  /** The families the target will take. */
  matchedFamilies?: string[];
  target: {
    volume?: string;
    chip?: string;
    board?: string;
    serial?: string;
  };
  /** The file written on the drive, for the volume path. */
  destination?: string;
  /** The exact command, for the picotool path. */
  args?: string[];
  display?: string;
  notes: string[];
  durationMs?: number;
  bytesWritten?: number;
  /** `interrupted`: the drive went away after a full image, which is normal. */
  copyEnded?: 'clean' | 'interrupted';
  /** True only with evidence that the board left its bootloader. */
  confirmed?: boolean;
  evidence?: string;
  /** Serial port the board came back on, if one appeared. */
  newPort?: string;
  warnings?: string[];
  output?: string;
  suspendedSessions?: SuspendedSession[];
}

export interface Firmware {
  file: string;
  format: FirmwareFormat;
  bytes: number;
  uf2?: Uf2Report;
  elf?: ElfSummary;
}

/** Everything that can be refused without looking at a device is refused here. */
export async function loadFirmware(file: string, extension: string): Promise<Firmware> {
  const ext = extension.toLowerCase().replace(/^\./, '');
  const format = FIRMWARE_FORMATS.find((f) => f === ext);
  if (!format) {
    throw new EmbeddedError(
      'ARTIFACT_INVALID',
      `\`${file}\` is not a firmware file pico_flash takes.`,
      {
        remediation: ['Pass a .uf2, or with picotool installed a .elf or .bin.'],
        details: { file },
      },
    );
  }
  const stat = await fs.stat(file);
  if (!stat.isFile() || stat.size === 0) {
    throw new EmbeddedError('ARTIFACT_INVALID', `\`${file}\` is empty or not a file.`, {
      remediation: ['Rebuild the project; an interrupted link can leave an empty output.'],
      details: { file, size: stat.size },
    });
  }
  const firmware: Firmware = { file, format, bytes: stat.size };
  if (format === 'uf2') {
    firmware.uf2 = await inspectUf2(file);
    assertUf2Valid(firmware.uf2);
  }
  if (format === 'elf') firmware.elf = assertRpElf(file, await inspectElf(file));
  return firmware;
}

export interface MethodChoice {
  method: FlashMethod;
  because: string;
}

export function chooseMethod(
  args: FlashArgs,
  format: FirmwareFormat,
  state: { volumes: number; picotool: boolean },
): MethodChoice {
  if (args.method === 'picotool' && args.volume !== undefined) {
    throw new EmbeddedError('INVALID_ARGUMENT', '`volume` does not apply to the picotool path.', {
      remediation: ['Remove `volume`, or remove `method` to copy to that drive.'],
    });
  }
  const wantsVolume = args.method === 'volume' || args.volume !== undefined;
  if (wantsVolume && args.force) {
    throw new EmbeddedError('INVALID_ARGUMENT', '`force` only applies to the picotool path.', {
      hint: 'Copying to a drive needs a board already in its bootloader.',
      remediation: ['Remove `force`, or reset the board first with pico_reboot.'],
    });
  }
  if (wantsVolume) {
    if (format !== 'uf2') {
      throw new EmbeddedError('ARTIFACT_INVALID', `A .${format} cannot be copied to a UF2 drive.`, {
        hint: 'A bootloader acts only on UF2 blocks, and would ignore this silently.',
        remediation: ['Use the .uf2 from the same build, or flash through picotool.'],
        details: { format },
      });
    }
    return { method: 'volume', because: 'a UF2 drive was requested' };
  }
  if (args.method === 'picotool') return { method: 'picotool', because: 'picotool was requested' };
  if (args.force) return { method: 'picotool', because: '`force` needs picotool' };
  if (format !== 'uf2') {
    return { method: 'picotool', because: `only picotool can load a .${format}` };
  }
  if (state.volumes > 0) {
    return { method: 'volume', because: 'a UF2 drive is attached, which needs no tool or driver' };
  }
  if (state.picotool) {
    return { method: 'picotool', because: 'no UF2 drive is attached, but picotool is installed' };
  }
  return { method: 'volume', because: 'picotool is not installed, so a drive is the only path' };
}
