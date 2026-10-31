/**
 * What differs between Espressif chips, as far as flashing is concerned.
 *
 * esptool would reject most wrong combinations itself, but only after resetting
 * the board, and with a message that assumes the reader knows the chip family.
 * Refusing here also makes a dry run tell the truth about what a real run does.
 *
 * Offsets, frequencies, sizes and watchdog support were compared with the chip
 * classes of esptool 4.12.0 and 5.6.0 by importing them, which needs no board.
 * Where the two differ (4.12 also lists 16m and 12m for the H21 and H4) this keeps
 * what both accept. [R] The USB column comes from Espressif's datasheets; esptool
 * detects USB at runtime, and no reset mode here has been run against a board.
 *
 * `idf` is only the fallback for when `idf.py --list-targets` cannot run: which
 * chips are stable or preview changes with each ESP-IDF release, and the
 * installed copy is the authority (see `IdfRuntime.listTargets`).
 *
 * A chip missing from this table is not an error. Newer esptool releases add
 * chips, so an unknown name is passed through for esptool to judge.
 */

import { EmbeddedError } from '../../core/errors.js';
import type { AfterReset, BeforeReset, FlashSettings } from './argv.js';

export type IdfSupport = 'stable' | 'preview' | 'none';

export interface ChipProfile {
  /** The name esptool and idf.py use, e.g. `esp32s3`. */
  name: string;
  /** esptool's `CHIP_NAME`, e.g. `ESP32-S3`. */
  label: string;
  /** Status in ESP-IDF 5.5.5, used only when the installed copy cannot be asked. */
  idf: IdfSupport;
  /** Where the second-stage bootloader goes. Getting this wrong stops the chip booting. */
  bootloaderOffset: number;
  /** Has the built-in USB-Serial/JTAG peripheral, the only thing `usb-reset` works through. */
  usbJtagSerial: boolean;
  /** Overrides `watchdog_reset`; elsewhere esptool falls back to a classic reset. */
  watchdogReset: boolean;
  flashFreqs: readonly string[];
}

const DEFAULT_FREQS = ['80m', '40m', '26m', '20m'] as const;

const chip = (
  name: string,
  label: string,
  idf: IdfSupport,
  bootloaderOffset: number,
  extra: Partial<ChipProfile> = {},
): ChipProfile => ({
  name,
  label,
  idf,
  bootloaderOffset,
  usbJtagSerial: true,
  watchdogReset: true,
  flashFreqs: DEFAULT_FREQS,
  ...extra,
});

export const CHIPS: readonly ChipProfile[] = [
  chip('esp8266', 'ESP8266', 'none', 0x0, { usbJtagSerial: false, watchdogReset: false }),
  chip('esp32', 'ESP32', 'stable', 0x1000, { usbJtagSerial: false, watchdogReset: false }),
  chip('esp32s2', 'ESP32-S2', 'stable', 0x1000, { usbJtagSerial: false }),
  chip('esp32s3', 'ESP32-S3', 'stable', 0x0),
  chip('esp32c2', 'ESP32-C2', 'stable', 0x0, {
    usbJtagSerial: false,
    flashFreqs: ['60m', '30m', '20m', '15m'],
  }),
  chip('esp32c3', 'ESP32-C3', 'stable', 0x0),
  chip('esp32c5', 'ESP32-C5', 'stable', 0x2000, { flashFreqs: ['80m', '40m', '20m'] }),
  chip('esp32c6', 'ESP32-C6', 'stable', 0x0, { flashFreqs: ['80m', '40m', '20m'] }),
  chip('esp32c61', 'ESP32-C61', 'stable', 0x0, { flashFreqs: ['80m', '40m', '20m'] }),
  chip('esp32h2', 'ESP32-H2', 'stable', 0x0, { flashFreqs: ['48m', '24m', '16m', '12m'] }),
  chip('esp32h21', 'ESP32-H21', 'preview', 0x0, { flashFreqs: ['48m', '24m'] }),
  chip('esp32h4', 'ESP32-H4', 'preview', 0x2000, { flashFreqs: ['48m', '24m'] }),
  chip('esp32p4', 'ESP32-P4', 'stable', 0x2000),
];

/** `idf.py set-target` also accepts the host, which is not a chip. */
export const LINUX_TARGET = 'linux';

const COMMON_SIZES = ['1MB', '2MB', '4MB', '8MB', '16MB', '32MB', '64MB', '128MB'];
const ESP8266_SIZES = ['256KB', '512KB', '1MB', '2MB', '2MB-c1', '4MB', '4MB-c1', '8MB', '16MB'];

export function chipProfile(name: string | undefined): ChipProfile | undefined {
  return CHIPS.find((c) => c.name === name);
}

export function targetsWith(support: IdfSupport): string[] {
  return CHIPS.filter((c) => c.idf === support).map((c) => c.name);
}

/**
 * The chip name behind esptool's description of a part.
 *
 * Classic ESP32 parts and the ESP868x parts are not spelled like their family:
 * `ESP32-D0WD-V3` is an esp32 and `ESP8685 (QFN28)` is an esp32c3. Matching
 * `ESP32-<letter><digit>` alone would turn the first into `esp32d0`.
 */
export function chipFromDescription(description: string | undefined): string | undefined {
  const text = (description ?? '').trim().toUpperCase();
  if (text.length === 0) return undefined;
  if (/^ESP8266|^ESP8285/.test(text)) return 'esp8266';
  if (/^ESP8684/.test(text)) return 'esp32c2';
  if (/^ESP868[56]/.test(text)) return 'esp32c3';
  const family = CHIPS.filter((c) => c.name !== 'esp32' && c.name !== 'esp8266')
    .sort((a, b) => b.label.length - a.label.length)
    .find((c) => text === c.label || new RegExp(`^${c.label}\\b`).test(text));
  if (family) return family.name;
  // What is left of the ESP32- names is the classic family's parts: D0WD, D2WD,
  // S0WD, U4WDH, PICO-D4, PICO-V3. A chip newer than this table stays unknown.
  return /^ESP32(?:-(?:D|S0|U4|PICO)|$|\s)/.test(text) ? 'esp32' : undefined;
}

export const ESP8266_NOT_IDF_REMEDIATION = [
  'Build ESP8266 firmware with arduino_compile (ESP8266 core) or pio_build (PlatformIO, framework arduino or esp8266-rtos-sdk).',
  'Then write the .bin with esp_flash: pass `images` with its offset (0x0 for an Arduino or PlatformIO build), chip: "esp8266" and confirm: true.',
  'esp_chip_info and esp_erase_flash work on an ESP8266 as they are, because they only need esptool.',
];

export function esp8266NotIdfError(what: string): EmbeddedError {
  return new EmbeddedError(
    'UNSUPPORTED_PROJECT',
    `${what}: ESP-IDF does not support the ESP8266.`,
    {
      hint: 'The ESP8266 has its own SDK (ESP8266_RTOS_SDK) and Arduino core; esptool flashes it, ESP-IDF cannot build for it.',
      remediation: ESP8266_NOT_IDF_REMEDIATION,
    },
  );
}

export interface ResetChoice {
  before?: BeforeReset;
  after?: AfterReset;
}

/**
 * Refuses reset modes the chip cannot do. Skipped for an unknown or omitted
 * chip: with `auto`, esptool is the only one who can know.
 */
export function assertResetModes(chipName: string | undefined, reset: ResetChoice): void {
  const profile = chipProfile(chipName);
  if (!profile) return;
  const refuse = (message: string, step: string) =>
    new EmbeddedError('INVALID_ARGUMENT', message, {
      remediation: [step],
      details: { chip: profile.name, ...reset },
    });
  if (reset.before === 'usb-reset' && !profile.usbJtagSerial) {
    throw refuse(
      `\`before: usb-reset\` needs a USB-Serial/JTAG peripheral, and the ${profile.label} has none.`,
      'Use default-reset, or no-reset if the chip is already held in download mode.',
    );
  }
  if (reset.after === 'soft-reset' && profile.name !== 'esp8266') {
    throw refuse(
      'esptool only supports `after: soft-reset` on the ESP8266.',
      'Use hard-reset, or watchdog-reset on a native-USB chip.',
    );
  }
  if (reset.after === 'watchdog-reset' && !profile.watchdogReset) {
    throw refuse(
      `The ${profile.label} has no watchdog reset; esptool would fall back to a classic reset.`,
      'Use hard-reset.',
    );
  }
}

/** Refuses flash settings esptool would reject for this chip. `keep` means leave the header alone. */
export function assertFlashSettings(chipName: string | undefined, settings: FlashSettings): void {
  const profile = chipProfile(chipName);
  if (!profile) return;
  const { flashFreq, flashSize } = settings;
  if (flashFreq && flashFreq !== 'keep' && !profile.flashFreqs.includes(flashFreq)) {
    throw new EmbeddedError(
      'INVALID_ARGUMENT',
      `The ${profile.label} does not support a ${flashFreq} flash frequency.`,
      {
        remediation: [`Use one of: keep, ${profile.flashFreqs.join(', ')}.`],
        details: { chip: profile.name, flashFreq },
      },
    );
  }
  const sizes = profile.name === 'esp8266' ? ESP8266_SIZES : COMMON_SIZES;
  if (flashSize && flashSize !== 'keep' && flashSize !== 'detect' && !sizes.includes(flashSize)) {
    throw new EmbeddedError(
      'INVALID_ARGUMENT',
      `\`${flashSize}\` is not a flash size for the ${profile.label}.`,
      {
        remediation: [`Use one of: keep, detect, ${sizes.join(', ')}.`],
        details: { chip: profile.name, flashSize },
      },
    );
  }
}
