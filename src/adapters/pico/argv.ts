/**
 * picotool argument vectors.
 *
 * [R] Written from `picotool help` as printed in the project's README and from
 * `main.cpp`; no picotool has been executed by this project. Its parser is
 * positional, so each vector follows the order in the synopsis exactly:
 * `load [...] [-v] [-x] <filename> [-t <type>] [-o <offset>] [device-selection]`.
 *
 * Nothing here passes free-form text. A file is always an absolute path that passed
 * the project-root check, so it cannot read as a flag, and the two strings a caller
 * may supply are held to a pattern that cannot start with `-`.
 *
 * Deliberately not exposed: `otp`, `seal`, `encrypt`, `partition`, `erase`, `config`
 * and `save`. OTP writes on an RP2350 are irreversible.
 */

import { EmbeddedError } from '../../core/errors.js';

export type FirmwareFormat = 'uf2' | 'elf' | 'bin';
export type RebootMode = 'application' | 'bootsel';

export const FIRMWARE_FORMATS: readonly FirmwareFormat[] = ['uf2', 'elf', 'bin'];

/** A USB serial number. The Pico boot ROM reports 16 hex digits; others vary. */
export function assertSerial(value: string): string {
  if (/^[A-Za-z0-9]{1,64}$/.test(value)) return value;
  throw new EmbeddedError('INVALID_ARGUMENT', `\`${value}\` is not a USB serial number.`, {
    remediation: ['Pass the serial number exactly as pico_list reports it: letters and digits.'],
    details: { serial: value },
  });
}

/**
 * Where a raw image may land on an RP2040 or RP2350: the flash window (XIP, up to the
 * RP2350's 64 MB) and SRAM (520 KB on the RP2350). A `.bin` is written wherever its
 * address says, so anything else, such as the ROM, peripherals or the OTP/bootloader
 * regions, is refused before picotool is asked.
 */
const LOAD_REGIONS: ReadonlyArray<readonly [start: number, end: number]> = [
  [0x1000_0000, 0x1400_0000],
  [0x2000_0000, 0x2008_2000],
];

export function assertAddress(value: string): string {
  if (!/^0x[0-9a-f]{1,8}$/i.test(value)) {
    throw new EmbeddedError('ADDRESS_INVALID', `\`${value}\` is not a load address.`, {
      remediation: ['Pass a hex address such as 0x10000000.'],
      details: { address: value },
    });
  }
  const address = Number.parseInt(value, 16);
  if (!LOAD_REGIONS.some(([start, end]) => address >= start && address < end)) {
    throw new EmbeddedError(
      'ADDRESS_INVALID',
      `${value} is not in the flash or RAM of an RP chip.`,
      {
        hint: 'A raw image goes wherever it is told; the boot ROM, peripherals and the bootloader are not places to load one.',
        remediation: [
          'Use an address in flash (0x10000000 upward) or SRAM (0x20000000 upward), or flash the .uf2 or .elf, which carry their own.',
        ],
        details: { address: value },
      },
    );
  }
  return value;
}

function assertFile(file: string): string {
  if (!file.startsWith('-')) return file;
  throw new EmbeddedError('INVALID_ARGUMENT', `\`${file}\` would be read as an option.`, {
    remediation: ['Pass the full path to the file.'],
    details: { file },
  });
}

function selection(options: { serial?: string | undefined; force?: boolean }): string[] {
  const out: string[] = [];
  if (options.serial !== undefined) out.push('--ser', assertSerial(options.serial));
  if (options.force) out.push('-f');
  return out;
}

export function versionArgv(): string[] {
  return ['version'];
}

/**
 * `-f` is never used for information: it reboots a running board, and a question
 * must not cost the user their running program.
 */
export function infoArgv(options: {
  serial?: string | undefined;
  detail: 'device' | 'all';
}): string[] {
  return ['info', options.detail === 'all' ? '-a' : '-d', ...selection(options)];
}

export interface LoadRequest {
  file: string;
  format: FirmwareFormat;
  verify: boolean;
  /** For a `.bin`; picotool otherwise assumes 0x10000000. */
  address?: string;
  serial?: string;
  /** Reset a running board into BOOTSEL first. Needs stdio_usb in its firmware. */
  force?: boolean;
}

export function loadArgv(request: LoadRequest): string[] {
  const args = ['load'];
  if (request.verify) args.push('-v');
  args.push('-x', assertFile(request.file), '-t', request.format);
  if (request.address !== undefined) {
    if (request.format !== 'bin') {
      throw new EmbeddedError('ADDRESS_INVALID', 'A load address only applies to a .bin file.', {
        hint: 'A .uf2 or .elf says where it goes.',
        remediation: ['Remove `address`.'],
        details: { format: request.format },
      });
    }
    args.push('-o', assertAddress(request.address));
  }
  args.push(...selection(request));
  return args;
}

/**
 * `-f` is what lets picotool reset a running board, and with no `--ser` it takes
 * whichever one it finds. So it is passed only alongside a named serial: without one
 * this command can reach only a board already in BOOTSEL, and never a running one.
 * With a serial it is safe in both states, because picotool drops it by itself on
 * finding a board in BOOTSEL (`settings.force = false` in `main`).
 */
export function rebootArgv(options: { mode: RebootMode; serial?: string | undefined }): string[] {
  return [
    'reboot',
    options.mode === 'bootsel' ? '-u' : '-a',
    ...selection({ serial: options.serial, force: options.serial !== undefined }),
  ];
}
