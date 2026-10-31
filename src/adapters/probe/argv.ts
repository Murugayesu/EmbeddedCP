/**
 * Argument vectors for probe-rs, and the validators every value passes through.
 *
 * Only `list`, `info`, `download` and `reset` exist here. probe-rs can also erase
 * a whole chip, unlock a protected one with `--allow-erase-all`, read and write
 * memory, and run a debugger or GDB server; none of those is reachable from this
 * file, and neither is `--chip-description-path` or `--preset`, which would let a
 * file on disk change what the flags mean.
 *
 * [R] All of it. The subcommands and flags were read from the probe-rs sources
 * (`probe-rs-tools/src/bin/probe-rs/cmd/*.rs`, `util/common_options.rs` and
 * `probe-rs-rpc/src/format.rs`, master branch, October 2026). probe-rs has never
 * been run here, and these flags have changed between releases: `--binary-format`
 * was `--format` before 0.27. There is no JSON mode for any of these subcommands,
 * so output is parsed as text.
 */

import { EmbeddedError } from '../../core/errors.js';
import { NORDIC_REGIONS } from '../../core/firmware/protected.js';
import { inExternalMemory, inInternalFlash } from '../stm32/devices.js';

export const FIRMWARE_FORMATS = ['.elf', '.hex', '.bin'] as const;
export type FirmwareFormat = (typeof FIRMWARE_FORMATS)[number];
export type Protocol = 'swd' | 'jtag';
export type ResetMethod = 'core' | 'pin';

const CHIP = /^[A-Za-z0-9_.-]+$/;
/** `VID:PID`, `VID:PID-INTERFACE` and `VID:PID:SERIAL`, per `DebugProbeSelector`. */
const SELECTOR = /^[0-9a-fA-F]{4}:[0-9a-fA-F]{4}(?:-\d{1,3})?(?::[A-Za-z0-9._:-]{1,64})?$/;
/**
 * probe-rs prints Espressif USB-JTAG probes with a MAC as the serial
 * (`aa:bb:cc:dd:ee:ff`), so colons are legal. A selector starts with exactly four
 * hex digits and a colon, a MAC with two, so the two cannot be mistaken for each
 * other; only a serial that itself began `abcd:ef01` would be read as a selector.
 */
const SERIAL = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const SELECTOR_SERIAL = /^[0-9a-fA-F]{4}:[0-9a-fA-F]{4}(?:-\d{1,3})?:(.+)$/;

/** The serial part of a `VID:PID[-IF]:SERIAL` selector; a MAC serial keeps its own colons. */
export function selectorSerial(selector: string): string | undefined {
  return SELECTOR_SERIAL.exec(selector)?.[1];
}
const ADDRESS = /^0x[0-9a-fA-F]{1,8}$/;
const MAX_SPEED_KHZ = 100_000;

export function assertChip(chip: string): string {
  // The pattern alone would allow a name such as `--chip-erase`.
  if (CHIP.test(chip) && !chip.startsWith('-')) return chip;
  throw new EmbeddedError('INVALID_ARGUMENT', `\`${chip}\` is not a chip name.`, {
    remediation: [
      'Use a name like STM32F407VGTx, nRF52840_xxAA or RP2040: letters, digits, dot, dash and underscore.',
      '`probe-rs chip list` in a terminal prints every name it knows.',
    ],
    details: { chip },
  });
}

export function isSelector(value: string): boolean {
  return SELECTOR.test(value);
}

export function assertSelector(value: string): string {
  if (isSelector(value)) return value;
  throw new EmbeddedError('INVALID_ARGUMENT', `\`${value}\` is not a probe selector.`, {
    remediation: ['Use VID:PID or VID:PID:SERIAL exactly as probe_list reports it.'],
    details: { probe: value },
  });
}

export function assertSerial(value: string): string {
  if (SERIAL.test(value)) return value;
  throw new EmbeddedError('INVALID_ARGUMENT', `\`${value}\` is not a probe serial number.`, {
    remediation: ['Use the serial exactly as probe_list reports it.'],
    details: { probe: value },
  });
}

export function assertSpeed(speedKHz: number): number {
  if (Number.isInteger(speedKHz) && speedKHz >= 1 && speedKHz <= MAX_SPEED_KHZ) return speedKHz;
  throw new EmbeddedError(
    'INVALID_ARGUMENT',
    `A probe speed of ${speedKHz} kHz is outside 1-${MAX_SPEED_KHZ} kHz.`,
    { remediation: ['Omit it for the default, or try 1000 on long or noisy wiring.'] },
  );
}

function refuseAddress(address: string, why: string): never {
  throw new EmbeddedError('ADDRESS_INVALID', `${address} is not a firmware address: ${why}`, {
    hint: 'A raw image goes wherever it is told, so this is checked before anything runs.',
    remediation: ['Prefer the .elf or .hex the build produced, which carry their own addresses.'],
    details: { address },
  });
}

/**
 * A `.bin` is written wherever its address says. Option bytes, UICR and peripheral
 * registers are memory-mapped, so an unchecked address would reach exactly what
 * this server refuses to touch: STM32 option bytes and Nordic APPROTECT.
 */
export function assertBinAddress(address: string, chip: string): string {
  const trimmed = address.trim();
  if (!ADDRESS.test(trimmed)) {
    throw new EmbeddedError(
      'ADDRESS_INVALID',
      `\`${address}\` is not a hexadecimal address like 0x08000000.`,
      { remediation: ['Pass the load address in hex with a 0x prefix.'], details: { address } },
    );
  }
  const value = Number.parseInt(trimmed, 16);
  if (/^stm32/i.test(chip)) {
    if (inExternalMemory(value) || !inInternalFlash(value)) {
      refuseAddress(trimmed, 'it is outside the internal flash of any STM32.');
    }
    return trimmed;
  }
  if (/^nrf/i.test(chip) && NORDIC_REGIONS.some((r) => value >= r.start && value < r.end)) {
    refuseAddress(trimmed, 'it is in the nRF FICR/UICR, which holds APPROTECT.');
  }
  // Peripheral registers, then the Cortex-M system space; memory-mapped external
  // flash at 0x60000000-0x9FFFFFFF stays allowed for parts that boot from it.
  if ((value >= 0x4000_0000 && value < 0x6000_0000) || value >= 0xe000_0000) {
    refuseAddress(trimmed, 'it is in the peripheral or system address space.');
  }
  return trimmed;
}

/** Only raw binaries carry no load address of their own. */
export function resolveAddress(
  format: FirmwareFormat,
  address: string | undefined,
  chip: string,
): string | undefined {
  if (format === '.bin') {
    if (address !== undefined) return assertBinAddress(address, chip);
    throw new EmbeddedError(
      'ADDRESS_INVALID',
      'A .bin file has no load address, so `address` is required.',
      {
        hint: 'Guessing would write the image wherever the guess pointed.',
        remediation: ['Pass `address`, or flash the .elf the build produced.'],
      },
    );
  }
  if (address === undefined) return undefined;
  throw new EmbeddedError(
    'ADDRESS_INVALID',
    `A ${format} file carries its own load address, so \`address\` must be omitted.`,
    { remediation: ['Drop the address argument; only .bin files need one.'], details: { address } },
  );
}

export interface AttachOptions {
  chip?: string;
  /** `VID:PID:SERIAL`, always given once known so a new probe cannot become the target. */
  selector?: string;
  protocol?: Protocol;
  speedKHz?: number;
  connectUnderReset?: boolean;
}

function attachArgs(options: AttachOptions): string[] {
  const args: string[] = [];
  if (options.chip !== undefined) args.push('--chip', assertChip(options.chip));
  if (options.selector !== undefined) args.push('--probe', assertSelector(options.selector));
  if (options.protocol !== undefined) args.push('--protocol', options.protocol);
  if (options.speedKHz !== undefined) args.push('--speed', String(assertSpeed(options.speedKHz)));
  if (options.connectUnderReset === true) args.push('--connect-under-reset');
  // Without it, several attached probes make probe-rs stop and ask on a terminal
  // nobody is watching, and the call hangs until it times out.
  args.push('--non-interactive');
  return args;
}

export function listArgv(): string[] {
  return ['list'];
}

export function infoArgv(options: AttachOptions): string[] {
  return ['info', ...attachArgs(options)];
}

export interface DownloadRequest extends AttachOptions {
  chip: string;
  file: string;
  format: FirmwareFormat;
  address?: string;
  verify: boolean;
}

const BINARY_FORMAT: Record<FirmwareFormat, string> = {
  '.elf': 'elf',
  '.hex': 'hex',
  '.bin': 'bin',
};

/**
 * `--chip-erase` is never passed: probe-rs erases only the sectors the image
 * touches by default, so a bootloader or stored data elsewhere in flash survives.
 * `--` ends the flags, so a file name cannot be read as one.
 */
export function downloadArgv(request: DownloadRequest): string[] {
  const args = ['download', ...attachArgs(request), '--disable-progressbars'];
  args.push('--binary-format', BINARY_FORMAT[request.format]);
  if (request.address !== undefined) args.push('--base-address', request.address);
  if (request.verify) args.push('--verify');
  args.push('--', request.file);
  return args;
}

/**
 * `--method` is left out unless asked for, because it is recent: probe-rs 0.32's
 * `reset` rejects it (its source has no such option, [R] read from the v0.32.0 tag,
 * and `reset --chip esp32c3 --protocol jtag` without it exited 0 on a real board).
 * `probe_reset` retries without it for `core`, which is what 0.32 does anyway. Run separately after `download`, whose own `--start` flag is newer still.
 */
export function resetArgv(options: AttachOptions & { method?: ResetMethod }): string[] {
  const { method, ...attach } = options;
  return ['reset', ...attachArgs(attach), ...(method ? ['--method', method] : [])];
}
