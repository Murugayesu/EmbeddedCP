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
 * External loaders (`-el`) are refused too: a `.stldr` is code that runs on the
 * target with full access, so a free-form path would be arbitrary execution.
 *
 * Flags were checked against `STM32_Programmer_CLI -?` from 2.22.0, recorded in
 * `test/fixtures/stm32cubeprogrammer/2.22.0/win32/help.stdout.txt`, and against
 * the 2.20.0 inside STM32CubeIDE 1.19.0. Each was run without a probe attached
 * and reached the probe check ("No debug probe detected"), so the CLI accepted
 * the vector; none has run against a target.
 */

import { EmbeddedError } from '../../core/errors.js';
import { isValidPortName, toCliPath } from '../../core/os/ports.js';
import { assertFlashAddress } from './devices.js';

export type ConnectMode = 'normal' | 'underReset' | 'hotplug' | 'powerDown' | 'hwResetPulse';
export type ResetKind = 'software' | 'hardware';

/** The chip's ROM bootloader, reached without any debug probe. */
export type BootloaderLink =
  | { kind: 'usb'; port: string; serial?: string }
  | { kind: 'uart'; port: string; baudRate?: number };

export interface ConnectOptions {
  /** ST-Link serial number, as STM32_Programmer_CLI -l prints it. */
  serial?: string;
  frequencyKHz?: number;
  mode?: ConnectMode;
  /** Which core's access port to attach to on a dual-core part. */
  accessPort?: number;
  /** Set for USB DFU or UART; everything above is then meaningless and refused. */
  bootloader?: BootloaderLink;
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
  powerDown: 'POWERDOWN',
  hwResetPulse: 'HWRSTPULSE',
};

/** ST-Link serials are 24 hex digits on V2-1/V3; clones print other alphanumerics. */
const SERIAL = /^[0-9A-Za-z]{4,64}$/;
const ADDRESS = /^0x[0-9a-fA-F]{1,8}$/;
/** The CLI's documented range tops out at 24 MHz on STLINK-V3; 5 kHz is its floor. */
const MIN_FREQ_KHZ = 5;
const MAX_FREQ_KHZ = 24_000;
/**
 * Generous on purpose: an L0's 128-byte pages make 512 of them only 64 KB, and
 * the largest part in the device table has 2048 pages.
 */
export const MAX_SECTORS = 2048;
export const MAX_SECTOR_CODE = 4095;
export const MAX_ACCESS_PORT = 15;

const USB_PORT = /^usb[1-9]\d?$/i;
/** The rates ST's UART bootloader protocol (AN3155) auto-detects. [R] */
export const UART_BAUD_RATES = [1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200] as const;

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

/**
 * Reads a `port` argument as a bootloader link, or refuses it.
 *
 * `usb1` is CubeProgrammer's name for the first device in DFU mode; `sn=` picks
 * one when several are in that mode. The CLI's other port names (JTAG, JLINK,
 * SPI, I2C, CAN) are deliberately not accepted.
 */
export function bootloaderLink(
  port: string,
  options: { serial?: string | undefined; baudRate?: number | undefined } = {},
): BootloaderLink {
  if (USB_PORT.test(port)) {
    if (options.baudRate !== undefined) {
      throw new EmbeddedError('INVALID_ARGUMENT', '`baudRate` applies only to a UART port.', {
        remediation: ['Drop baudRate for USB DFU.'],
      });
    }
    const link: BootloaderLink = { kind: 'usb', port: port.toLowerCase() };
    if (options.serial !== undefined) link.serial = assertSerial(options.serial);
    return link;
  }
  if (isValidPortName(port)) {
    if (options.serial !== undefined) {
      throw new EmbeddedError(
        'INVALID_ARGUMENT',
        'A UART port needs no `probe`: the port name already says which device.',
        { remediation: ['Drop the probe argument.'] },
      );
    }
    const uart: BootloaderLink = { kind: 'uart', port: toCliPath(port) };
    if (options.baudRate !== undefined) {
      if (!UART_BAUD_RATES.some((b) => b === options.baudRate)) {
        throw new EmbeddedError(
          'INVALID_ARGUMENT',
          `A UART bootloader baud rate of ${options.baudRate} is not one the ROM bootloader detects.`,
          { remediation: [`Use one of ${UART_BAUD_RATES.join(', ')}; omit it for 115200.`] },
        );
      }
      uart.baudRate = options.baudRate;
    }
    return uart;
  }
  throw new EmbeddedError('INVALID_ARGUMENT', `\`${port}\` is not a port this server can use.`, {
    remediation: [
      'Omit `port` to use an ST-Link over SWD.',
      'Use usb1 for a chip in USB DFU mode (BOOT0 high), or COM5 or /dev/ttyUSB0 for the UART bootloader.',
    ],
    details: { port },
  });
}

function bootloaderArgs(link: BootloaderLink): string[] {
  if (link.kind === 'usb') {
    return ['-c', `port=${link.port}`, ...(link.serial ? [`sn=${assertSerial(link.serial)}`] : [])];
  }
  // Parity is left at the CLI's default, EVEN, which the ROM bootloader requires.
  return ['-c', `port=${link.port}`, ...(link.baudRate ? [`br=${link.baudRate}`] : [])];
}

function connectArgs(options: ConnectOptions): string[] {
  if (options.bootloader) {
    const swdOnly = [
      options.serial !== undefined && 'probe',
      options.frequencyKHz !== undefined && 'frequencyKHz',
      options.mode !== undefined && 'connectMode',
      options.accessPort !== undefined && 'accessPort',
    ].filter((name): name is string => typeof name === 'string');
    if (swdOnly.length > 0) {
      throw new EmbeddedError(
        'INVALID_ARGUMENT',
        `${swdOnly.join(', ')} applies only to an ST-Link over SWD, not to a bootloader port.`,
        { remediation: [`Drop ${swdOnly.join(', ')}, or omit \`port\` to use an ST-Link.`] },
      );
    }
    return bootloaderArgs(options.bootloader);
  }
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
  if (options.accessPort !== undefined) {
    const ap = options.accessPort;
    if (!Number.isInteger(ap) || ap < 0 || ap > MAX_ACCESS_PORT) {
      throw new EmbeddedError(
        'INVALID_ARGUMENT',
        `An access port of ${ap} is outside 0-${MAX_ACCESS_PORT}.`,
        {
          remediation: [
            'Omit it for the main core. STM32H745/747: 3 is the Cortex-M4. STM32WL5x: 1 is the Cortex-M0+.',
          ],
        },
      );
    }
    args.push(`ap=${ap}`);
  }
  if (options.mode !== undefined) args.push(`mode=${CONNECT_MODE[options.mode]}`);
  return args;
}

/**
 * `st-link-only` rather than `st-link`: the CLI's help says the plain form
 * connects to the target and that this one enumerates "without connecting and
 * intrus[ion]". A listing runs before every operation, dry runs included, and
 * must not disturb a running chip. [R] The no-probe output of both is identical
 * (captured); the populated output of this form has not been seen.
 */
export function listProbesArgv(): string[] {
  return ['-l', 'st-link-only'];
}

/** DFU devices only: a bare `-l` would also walk J-Link and every UART. */
export function listDfuArgv(): string[] {
  return ['-l', 'usb'];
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
  args.push(
    ...(request.connect.bootloader ? startArgs(request.reset, address) : resetArgs(request.reset)),
  );
  return args;
}

/**
 * A ROM bootloader has no debug reset, so "start the new firmware" is a jump.
 * `.elf` and `.hex` carry their own address but do not tell it to this layer;
 * the stm32duino upload script, used across the Blue Pill and Black Pill world,
 * starts every format at flash base over serial and DFU alike. [R]
 */
const DEFAULT_START_ADDRESS = '0x08000000';

function startArgs(reset: ResetKind | 'none', address: string | undefined): string[] {
  if (reset === 'none') return [];
  if (reset === 'hardware') {
    throw new EmbeddedError(
      'INVALID_ARGUMENT',
      'A hardware reset needs an ST-Link wired to NRST, which a bootloader port does not have.',
      { remediation: ['Use reset: "software" to jump to the firmware, or "none".'] },
    );
  }
  return ['-g', address ?? DEFAULT_START_ADDRESS];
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
    return assertFlashAddress(assertAddress(address));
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
  const start = connect.bootloader ? startArgs(kind, undefined) : resetArgs(kind);
  return [...connectArgs(connect), ...start];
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
  return text.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');
}
