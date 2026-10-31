/**
 * The chip table against esptool's own chip classes, and the esptool failure
 * text each chip family can produce.
 *
 * `chip-classes.json` is dumped by importing `esptool.targets`, so the table is
 * held to what esptool says rather than to a second copy of the same numbers.
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  assertFlashSettings,
  assertResetModes,
  CHIPS,
  chipFromDescription,
  chipProfile,
  targetsWith,
} from '../../../../src/adapters/espidf/chips.js';
import {
  classifyEsptoolFailure,
  parseWriteSummary,
} from '../../../../src/adapters/espidf/parse-esptool.js';
import { targetFor } from '../../../../src/adapters/espidf/tools/chip-info.js';
import { esptoolFixture, idfFixture } from './helpers.js';

interface ChipClass {
  label: string;
  boot: number;
  freqs: string[];
  sizes: string[];
  watchdog: boolean;
}

const classes = (version: string): Record<string, ChipClass> =>
  JSON.parse(
    readFileSync(
      new URL(`../../../fixtures/esptool/${version}/chip-classes.json`, import.meta.url),
      'utf8',
    ),
  ) as Record<string, ChipClass>;

describe('the chip table', () => {
  it.each(['4.12.0', '5.6.0'])('agrees with esptool %s on every chip', (version) => {
    const real = classes(version);
    for (const chip of CHIPS) {
      const known = real[chip.name];
      expect(known, chip.name).toBeDefined();
      expect(known?.label).toBe(chip.label);
      expect(known?.boot).toBe(chip.bootloaderOffset);
      expect(known?.watchdog).toBe(chip.watchdogReset);
      // 4.12 lists two extra frequencies on the H21 and H4 that 5.6 dropped;
      // everything the table allows has to work on both.
      for (const freq of chip.flashFreqs) expect(known?.freqs).toContain(freq);
    }
  });

  it('allows exactly the frequencies the newest esptool does', () => {
    const real = classes('5.6.0');
    for (const chip of CHIPS) {
      expect([...chip.flashFreqs].sort()).toEqual([...(real[chip.name]?.freqs ?? [])].sort());
    }
  });

  it('covers the whole family the project promises', () => {
    const names = CHIPS.map((c) => c.name);
    for (const name of [
      'esp8266',
      'esp32',
      'esp32s2',
      'esp32s3',
      'esp32c2',
      'esp32c3',
      'esp32c5',
      'esp32c6',
      'esp32c61',
      'esp32h2',
      'esp32h21',
      'esp32h4',
      'esp32p4',
    ]) {
      expect(names).toContain(name);
    }
  });

  it('matches `idf.py --list-targets` from 5.5.5 for its fallback', () => {
    const listed = idfFixture('idf-list-targets.stdout.txt').trim().split(/\r?\n/);
    expect(targetsWith('stable').sort()).toEqual([...listed].sort());
    const preview = idfFixture('idf-list-targets-preview.stdout.txt').trim().split(/\r?\n/);
    const chips = preview.filter((t) => !listed.includes(t) && t !== 'linux');
    expect(targetsWith('preview').sort()).toEqual(chips.sort());
  });

  it('keeps the ESP8266 out of the ESP-IDF targets', () => {
    expect(chipProfile('esp8266')?.idf).toBe('none');
    expect(targetsWith('stable')).not.toContain('esp8266');
    expect(targetsWith('preview')).not.toContain('esp8266');
  });
});

describe('naming a chip from what esptool printed', () => {
  it.each([
    ['ESP32', 'esp32'],
    ['ESP32-D0WD-V3', 'esp32'],
    ['ESP32-D0WDQ6', 'esp32'],
    ['ESP32-D2WDQ5', 'esp32'],
    ['ESP32-S0WD', 'esp32'],
    ['ESP32-U4WDH', 'esp32'],
    ['ESP32-PICO-D4', 'esp32'],
    ['ESP32-PICO-V3-02', 'esp32'],
    ['ESP32-S2', 'esp32s2'],
    ['ESP32-S3 (QFN56)', 'esp32s3'],
    ['ESP32-C2', 'esp32c2'],
    ['ESP8684H', 'esp32c2'],
    ['ESP32-C3 (QFN32)', 'esp32c3'],
    ['ESP32-C3 AZ (QFN32)', 'esp32c3'],
    ['ESP8685 (QFN28)', 'esp32c3'],
    ['ESP8686 (QFN24)', 'esp32c3'],
    ['ESP32-C5', 'esp32c5'],
    ['ESP32-C6', 'esp32c6'],
    ['ESP32-C61', 'esp32c61'],
    ['ESP32-H2', 'esp32h2'],
    ['ESP32-H21', 'esp32h21'],
    ['ESP32-H4', 'esp32h4'],
    ['ESP32-P4', 'esp32p4'],
    ['ESP8266', 'esp8266'],
    ['ESP8266EX', 'esp8266'],
    ['ESP8285N08', 'esp8266'],
  ])('%s is %s', (description, name) => {
    expect(chipFromDescription(description)).toBe(name);
  });

  it('leaves a chip newer than the table unnamed rather than guessing', () => {
    expect(chipFromDescription('ESP32-S31')).toBeUndefined();
    expect(chipFromDescription('ESP32-E22')).toBeUndefined();
    expect(chipFromDescription('Unknown ESP32-C3')).toBeUndefined();
    expect(chipFromDescription(undefined)).toBeUndefined();
  });

  it('does not invent esp32d0 when --chip hid the family line', () => {
    expect(targetFor({ chip: 'ESP32-D0WD-V3' })).toBe('esp32');
    expect(targetFor({ family: 'ESP32-S3', chip: 'ESP32-S3 (QFN56)' })).toBe('esp32s3');
  });
});

describe('reset modes per chip', () => {
  it.each(['esp8266', 'esp32', 'esp32s2', 'esp32c2'])('refuses usb-reset on %s', (chip) => {
    expect(() => assertResetModes(chip, { before: 'usb-reset' })).toThrow(/USB-Serial\/JTAG/);
  });

  it.each(['esp32s3', 'esp32c3', 'esp32c5', 'esp32c6', 'esp32h2', 'esp32p4'])(
    'allows usb-reset on %s',
    (chip) => {
      expect(() => assertResetModes(chip, { before: 'usb-reset' })).not.toThrow();
    },
  );

  it('keeps soft-reset to the ESP8266, the only chip esptool does it on', () => {
    expect(() => assertResetModes('esp8266', { after: 'soft-reset' })).not.toThrow();
    expect(() => assertResetModes('esp32', { after: 'soft-reset' })).toThrow(/only supports/);
  });

  it('refuses a watchdog reset where esptool would quietly do something else', () => {
    expect(() => assertResetModes('esp32', { after: 'watchdog-reset' })).toThrow(/no watchdog/);
    expect(() => assertResetModes('esp8266', { after: 'watchdog-reset' })).toThrow(/no watchdog/);
    expect(() => assertResetModes('esp32s3', { after: 'watchdog-reset' })).not.toThrow();
  });

  it('leaves an unknown or undetected chip to esptool', () => {
    expect(() => assertResetModes(undefined, { before: 'usb-reset' })).not.toThrow();
    expect(() => assertResetModes('esp32s31', { before: 'usb-reset' })).not.toThrow();
  });
});

describe('flash settings per chip', () => {
  it('refuses a frequency the chip does not have, naming the ones it does', () => {
    expect(() => assertFlashSettings('esp32c6', { flashFreq: '26m' })).toThrow(/26m/);
    expect(() => assertFlashSettings('esp32h2', { flashFreq: '80m' })).toThrow(/ESP32-H2/);
    expect(() => assertFlashSettings('esp32c2', { flashFreq: '60m' })).not.toThrow();
    expect(() => assertFlashSettings('esp32', { flashFreq: 'keep' })).not.toThrow();
  });

  it('keeps the small and -c1 sizes to the ESP8266', () => {
    expect(() => assertFlashSettings('esp8266', { flashSize: '512KB' })).not.toThrow();
    expect(() => assertFlashSettings('esp8266', { flashSize: '4MB-c1' })).not.toThrow();
    expect(() => assertFlashSettings('esp32', { flashSize: '512KB' })).toThrow(/512KB/);
    expect(() => assertFlashSettings('esp8266', { flashSize: '32MB' })).toThrow(/32MB/);
    expect(() => assertFlashSettings('esp32p4', { flashSize: 'detect' })).not.toThrow();
  });

  it.each(['4.12.0', '5.6.0'])('accepts every size esptool %s lists for the chip', (version) => {
    const real = classes(version);
    for (const chip of CHIPS) {
      for (const size of real[chip.name]?.sizes ?? []) {
        expect(() => assertFlashSettings(chip.name, { flashSize: size })).not.toThrow();
      }
    }
  });
});

describe('reading esptool', () => {
  const ctx = { port: 'COM7', operation: 'flash', exitCode: 2, display: 'esptool' } as const;

  it('says the esptool is too old for a chip, in both versions', () => {
    const v4 = classifyEsptoolFailure(esptoolFixture('4.12.0', 'unknown-chip.stderr.txt'), ctx);
    expect(v4.code).toBe('VERSION_MISMATCH');
    expect(v4.message).toContain('esp32zz');
    const v5 = classifyEsptoolFailure(
      readFileSync(
        new URL('../../../fixtures/esptool/5.6.0/win32/unknown-chip.stderr.txt', import.meta.url),
        'utf8',
      ),
      ctx,
    );
    expect(v5.code).toBe('VERSION_MISMATCH');
    expect(v5.message).toContain('esp32zz');
  });

  it('points a denied port on Linux at the group, not at another program', () => {
    const error = classifyEsptoolFailure(
      "Could not open /dev/ttyUSB0, the port is busy or doesn't exist.\n(could not open port /dev/ttyUSB0: [Errno 13] Permission denied: '/dev/ttyUSB0')",
      { ...ctx, port: '/dev/ttyUSB0' },
    );
    expect(error.code).toBe('PERMISSION_DENIED');
    expect(error.remediation?.join(' ')).toContain('dialout');
  });

  it('still calls a Windows access denial a busy port', () => {
    const error = classifyEsptoolFailure(
      "Could not open COM7, the port is busy or doesn't exist.\n(could not open port 'COM7': PermissionError(13, 'Access is denied.', None, 5))",
      ctx,
    );
    expect(error.code).toBe('PORT_BUSY_EXTERNAL');
  });

  it('never suggests --force for a silicon revision the image rejects', () => {
    const error = classifyEsptoolFailure(
      'A fatal error occurred: bootloader.bin requires chip revision in range v0.1 - v0.99 (this chip is revision v1.0). Use --force to flash anyway.',
      ctx,
    );
    expect(error.code).toBe('BOARD_MISMATCH');
    expect(error.message).toContain('this chip is revision v1.0');
    expect(JSON.stringify(error.remediation)).not.toContain('--force');
  });

  it('recognises an image built for another chip', () => {
    const error = classifyEsptoolFailure(
      'A fatal error occurred: hello.bin is not an ESP32-S3 image. Use --force to flash anyway.',
      ctx,
    );
    expect(error.code).toBe('BOARD_MISMATCH');
    expect(error.message).toContain('ESP32-S3');
  });

  it('gives a native-USB board the steps that fit it', () => {
    const output =
      'A fatal error occurred: Failed to connect to ESP32-S3: No serial data received.';
    const native = classifyEsptoolFailure(output, { ...ctx, nativeUsb: true });
    expect(native.code).toBe('TARGET_NOT_FOUND');
    expect(native.remediation?.join(' ')).toContain('no-reset');
    expect(native.remediation?.join(' ')).toContain('different port');
    const bridge = classifyEsptoolFailure(output, ctx);
    expect(bridge.remediation?.join(' ')).toContain('capacitor');
    expect(bridge.remediation?.join(' ')).not.toContain('no-reset');
  });

  it('treats the port dropping mid-write as a link failure', () => {
    const error = classifyEsptoolFailure(
      "serial.serialutil.SerialException: ClearCommError failed (PermissionError(13, 'The device does not recognize the command.', None, 22))",
      ctx,
    );
    expect(error.code).toBe('FLASH_FAILED');
  });

  it('counts a watchdog reset as a reset', () => {
    expect(parseWriteSummary('Hard resetting with a watchdog...').hardReset).toBe(true);
    expect(parseWriteSummary('Hard resetting via RTS pin...').hardReset).toBe(true);
    expect(parseWriteSummary('Staying in bootloader.').hardReset).toBe(false);
  });
});
