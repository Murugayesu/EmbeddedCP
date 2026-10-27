/**
 * Argument vectors for STM32_Programmer_CLI and the STM32CubeIDE headless build.
 *
 * One function per operation, each returning an argv array that goes to the
 * process runner unchanged. Every value that reaches an argv here has been
 * validated against a narrow pattern first, because the CLI takes `key=value`
 * tokens: a serial number of `X freq=1` would otherwise become two parameters.
 *
 * Only these operations exist. The CLI can also lock readout protection to
 * level 2, write option bytes and OTP, regress RDP (a full erase), and run
 * arbitrary memory writes; none of those is reachable from here, by design.
 *
 * Flags were checked against `STM32_Programmer_CLI -?` from 2.22.0, recorded in
 * `fixtures/stm32cubeprogrammer/2.22.0/win32/help.stdout.txt`. Each was run
 * without a probe attached and reached the probe check ("No debug probe
 * detected"), so the CLI accepted the vector; none has run against a target.
 */

import { EmbeddedError } from '../../core/errors.js';

export type ConnectMode = 'normal' | 'underReset' | 'hotplug';
export type ResetKind = 'software' | 'hardware';

export interface ConnectOptions {
  /** ST-Link serial number, as STM32_Programmer_CLI -l prints it. */
  serial?: string;
  frequencyKHz?: number;
  mode?: ConnectMode;
}

/** Firmware formats the CLI accepts for an MCU download, per `-?`. */
export const FIRMWARE_EXTENSIONS = ['.elf', '.hex', '.bin', '.srec', '.s19'] as const;
export type FirmwareExtension = (typeof FIRMWARE_EXTENSIONS)[number];

/** Only raw binaries carry no load address of their own. */
export function needsAddress(ext: FirmwareExtension): boolean {
  return ext === '.bin';
}

const CONNECT_MODE: Record<ConnectMode, string> = {
  normal: 'NORMAL',
  underReset: 'UR',
  hotplug: 'HOTPLUG',
};

/** ST-Link serials are 24 hex digits on V2-1/V3; clones print other alphanumerics. */
const SERIAL = /^[0-9A-Za-z]{4,64}$/;
const ADDRESS = /^0x[0-9a-fA-F]{1,8}$/;
/** The CLI's documented range tops out at 24 MHz on STLINK-V3; 5 kHz is its floor. */
const MIN_FREQ_KHZ = 5;
const MAX_FREQ_KHZ = 24_000;
export const MAX_SECTORS = 256;
export const MAX_SECTOR_CODE = 4095;

export function assertSerial(serial: string): string {
  const trimmed = serial.trim();
  if (SERIAL.test(trimmed)) return trimmed;
  throw new EmbeddedError('INVALID_ARGUMENT', `\`${serial}\` is not an ST-Link serial number.`, {
    remediation: ['Use the serial exactly as stm32_list_probes reports it.'],
    details: { probe: serial },
  });
}

export function assertAddress(address: string): string {
  const trimmed = address.trim();
  if (ADDRESS.test(trimmed)) return trimmed;
  throw new EmbeddedError(
    'ADDRESS_INVALID',
    `\`${address}\` is not a hexadecimal address like 0x08000000.`,
    {
      remediation: [
        'Pass the load address in hex with a 0x prefix. Internal flash on most STM32 parts starts at 0x08000000.',
      ],
      details: { address },
    },
  );
}

function connectArgs(options: ConnectOptions): string[] {
  const args = ['-c', 'port=SWD'];
  if (options.serial !== undefined) args.push(`sn=${assertSerial(options.serial)}`);
  if (options.frequencyKHz !== undefined) {
    const f = options.frequencyKHz;
    if (!Number.isInteger(f) || f < MIN_FREQ_KHZ || f > MAX_FREQ_KHZ) {
      throw new EmbeddedError(
        'INVALID_ARGUMENT',
        `An SWD frequency of ${f} kHz is outside ${MIN_FREQ_KHZ}-${MAX_FREQ_KHZ} kHz.`,
        { remediation: ['Omit it for the probe default, or try 1000 on long or noisy wiring.'] },
      );
    }
    args.push(`freq=${f}`);
  }
  if (options.mode !== undefined) args.push(`mode=${CONNECT_MODE[options.mode]}`);
  return args;
}

/**
 * `st-link` rather than a bare `-l`: the bare form also walks DFU, J-Link and
 * every UART on the machine, none of which this adapter uses.
 */
export function listProbesArgv(): string[] {
  return ['-l', 'st-link'];
}

/**
 * Connects and reports the device; `-ob displ` adds the option bytes, read
 * only, for the readout-protection level. [R] the option-byte listing format.
 */
export function infoArgv(connect: ConnectOptions, options: { optionBytes: boolean }): string[] {
  const args = connectArgs(connect);
  if (options.optionBytes) args.push('-ob', 'displ');
  return args;
}

export interface FlashRequest {
  connect: ConnectOptions;
  file: string;
  ext: FirmwareExtension;
  address?: string;
  verify: boolean;
  reset: ResetKind | 'none';
}

export function flashArgv(request: FlashRequest): string[] {
  // `-q` only drops the progress bars, which are block characters by the
  // hundred and say nothing a model can use.
  const args = [...connectArgs(request.connect), '-q', '-d', request.file];
  const address = loadAddress(request.ext, request.address);
  if (address !== undefined) args.push(address);
  if (request.verify) args.push('-v');
  args.push(...resetArgs(request.reset));
  return args;
}

/**
 * The address argument for a file of this format: required for `.bin`,
 * refused for the formats that carry their own, since a second address the
 * CLI might apply as an offset is a way to write somewhere unintended.
 */
export function loadAddress(
  ext: FirmwareExtension,
  address: string | undefined,
): string | undefined {
  if (needsAddress(ext)) {
    if (address === undefined) throw missingAddress();
    return assertAddress(address);
  }
  if (address === undefined) return undefined;
  throw new EmbeddedError(
    'ADDRESS_INVALID',
    `A ${ext} file carries its own load address, so \`address\` must be omitted.`,
    {
      remediation: [
        'Drop the address argument; only .bin files need one.',
        'If the image really must load elsewhere, relink it for that address.',
      ],
      details: { address },
    },
  );
}

function missingAddress(): EmbeddedError {
  return new EmbeddedError(
    'ADDRESS_INVALID',
    'A .bin file has no load address, so `address` is required.',
    {
      hint: 'Guessing would write the image wherever the guess pointed.',
      remediation: [
        'Pass address: "0x08000000" for an application at the start of internal flash.',
        'Prefer flashing the .elf the build produced, which carries its own addresses.',
      ],
    },
  );
}

function resetArgs(reset: ResetKind | 'none'): string[] {
  if (reset === 'software') return ['-rst'];
  if (reset === 'hardware') return ['-hardRst'];
  return [];
}

export type EraseTarget = { kind: 'all' } | { kind: 'sectors'; sectors: number[] };

export function eraseArgv(connect: ConnectOptions, target: EraseTarget): string[] {
  const args = [...connectArgs(connect), '-q', '-e'];
  if (target.kind === 'all') return [...args, 'all'];
  // [R] Sector codes as separate arguments, per the `-e` help ("0, 1, 2 to
  // erase sectors 0, 1 and 2"); the bracketed range form is not used.
  return [...args, ...target.sectors.map(String)];
}

/** Validates and normalises sector codes: unique, ascending, bounded. */
export function normalizeSectors(sectors: readonly number[]): number[] {
  if (sectors.length === 0) {
    throw new EmbeddedError('INVALID_ARGUMENT', 'No sectors were given to erase.', {
      remediation: ['List the sector (or page) numbers to erase, e.g. [0, 1].'],
    });
  }
  const bad = sectors.filter((s) => !Number.isInteger(s) || s < 0 || s > MAX_SECTOR_CODE);
  if (bad.length > 0) {
    throw new EmbeddedError(
      'INVALID_ARGUMENT',
      `Sector numbers must be whole numbers from 0 to ${MAX_SECTOR_CODE}; got ${bad.join(', ')}.`,
      { details: { sectors } },
    );
  }
  const unique = [...new Set(sectors)].sort((a, b) => a - b);
  if (unique.length > MAX_SECTORS) {
    throw new EmbeddedError(
      'INVALID_ARGUMENT',
      `${unique.length} sectors is more than one call may erase (${MAX_SECTORS}).`,
      {
        remediation: ['Erase in several smaller calls, or erase the whole chip if that is meant.'],
      },
    );
  }
  return unique;
}

export function resetArgv(connect: ConnectOptions, kind: ResetKind): string[] {
  return [...connectArgs(connect), ...resetArgs(kind)];
}

export interface HeadlessBuildRequest {
  workspace: string;
  /** Set on the first build into a fresh workspace only; a re-import fails. */
  importProject?: string;
  projectName: string;
  configuration: string;
  clean: boolean;
}

/**
 * Verified against STM32CubeIDE 1.19.0 on Windows: `-build` takes
 * `project_regex/config_regex`, so both names are escaped to match only
 * themselves; and `-import` of a project the workspace already holds exits 1
 * without building, which is why it is passed only once per workspace.
 */
export function headlessBuildArgv(request: HeadlessBuildRequest): string[] {
  const args = [
    '--launcher.suppressErrors',
    '-nosplash',
    '-application',
    'org.eclipse.cdt.managedbuilder.core.headlessbuild',
    '-data',
    request.workspace,
  ];
  if (request.importProject !== undefined) args.push('-import', request.importProject);
  const selector = `${escapeRegex(request.projectName)}/${escapeRegex(request.configuration)}`;
  args.push(request.clean ? '-cleanBuild' : '-build', selector);
  return args;
}

export function escapeRegex(text: string): string {
  return text.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
}
