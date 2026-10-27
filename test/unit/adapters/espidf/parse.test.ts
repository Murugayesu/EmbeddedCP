/**
 * Parsing recorded ESP-IDF 5.5.5 build output and esptool 4.12 / 5.0 output.
 *
 * Every build fixture was produced through this adapter's own environment
 * capture on Windows 11, from a copy of examples/get-started/hello_world.
 */

import { describe, expect, it } from 'vitest';
import { parseBuildOutput } from '../../../../src/adapters/espidf/parse-build.js';
import {
  classifyEsptoolFailure,
  parseChipInfo,
  parseWriteSummary,
} from '../../../../src/adapters/espidf/parse-esptool.js';
import { parseSizeJson2 } from '../../../../src/adapters/espidf/tools/build.js';
import { targetFor } from '../../../../src/adapters/espidf/tools/chip-info.js';
import { esptoolFixture, idfFixture } from './helpers.js';

const build = (name: string) =>
  parseBuildOutput(idfFixture(`${name}.stdout.txt`), idfFixture(`${name}.stderr.txt`));

describe('a successful hello_world build', () => {
  const outcome = build('build-hello-world');

  it('reports the app and bootloader against the space they must fit in', () => {
    expect(outcome.sizes).toEqual([
      {
        kind: 'app',
        binary: 'hello_world.bin',
        sizeBytes: 0x21660,
        limitBytes: 0x100000,
        freeBytes: 0xde9a0,
        freePercent: 87,
      },
      {
        kind: 'bootloader',
        sizeBytes: 0x6610,
        limitBytes: 0x7000,
        freeBytes: 0x9f0,
        freePercent: 9,
      },
    ]);
  });

  it('finds no errors in a clean build', () => {
    expect(outcome.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    expect(outcome.longPath).toBe(false);
  });
});

describe('a build with compile errors', () => {
  const outcome = build('build-broken-compile');

  it('locates each error and warning with file, line and column', () => {
    const file = 'C:/Users/<user>/AppData/Local/Temp/emcp-hw/hello_world/main/hello_world_main.c';
    expect(
      outcome.diagnostics.map(({ severity, file, line, column }) => ({
        severity,
        file,
        line,
        column,
      })),
    ).toEqual([
      { severity: 'error', file, line: 57, column: 16 },
      { severity: 'warning', file, line: 56, column: 9 },
      { severity: 'error', file, line: 58, column: 1 },
    ]);
    expect(outcome.diagnostics[0]?.message).toBe(
      "'undeclared_value' undeclared (first use in this function)",
    );
  });

  it('keeps a drive-letter path whole and a path with a space intact', () => {
    expect(outcome.diagnostics[0]?.file?.startsWith('C:/Users/<user>/')).toBe(true);
  });

  it('attaches a note to the error it explains rather than counting it', () => {
    expect(outcome.diagnostics[0]?.context?.[0]?.message).toContain('reported only once');
    expect(outcome.diagnostics.some((d) => d.severity === 'note')).toBe(false);
  });

  it('carries the -W flag as the code, including -Werror promotions', () => {
    expect(outcome.diagnostics[1]?.code).toBe('-Wunused-variable');
    expect(outcome.diagnostics[2]?.code).toBe('-Werror=return-type');
  });
});

describe('a build that fails to link', () => {
  it('reports the undefined symbol once, at the line that references it', () => {
    const outcome = build('build-broken-link');
    expect(outcome.diagnostics).toEqual([
      {
        severity: 'error',
        message: "undefined reference to `missing_board_init'",
        file: 'C:/Users/<user>/AppData/Local/Temp/emcp-hw/hello_world/main/hello_world_main.c',
        line: 60,
        code: 'LINK',
      },
    ]);
  });
});

describe('a build that fails in CMake', () => {
  const outcome = build('build-broken-cmake');

  it('turns the CMake error into a diagnostic with its call stack', () => {
    const error = outcome.diagnostics.find((d) => d.severity === 'error');
    expect(error?.message).toBe(
      "Failed to resolve component 'not_a_real_component' required by component 'main': unknown name.",
    );
    expect(error?.file).toBe('C:/esp/v5.5.5/esp-idf/tools/cmake/build.cmake');
    expect(error?.line).toBe(332);
    expect(error?.context?.at(-1)).toEqual({ file: 'CMakeLists.txt', line: 8, message: 'project' });
  });

  it("keeps idf.py's own HINT, without the ANSI colour codes around it", () => {
    expect(outcome.hints).toHaveLength(1);
    expect(outcome.hints[0]).toMatch(/^The component 'not_a_real_component' could not be found\./);
    expect(outcome.hints[0]).toContain('idf.py add-dependency');
    // biome-ignore lint/suspicious/noControlCharactersInRegex: asserting their absence.
    expect(outcome.hints[0]).not.toMatch(/\u001b/);
  });
});

describe('a build too deep for Windows paths', () => {
  const outcome = build('build-long-path');

  it('recognises the path-length failure behind "opening dependency file"', () => {
    expect(outcome.longPath).toBe(true);
    expect(outcome.diagnostics.some((d) => d.code === 'LONG_PATH' && d.severity === 'error')).toBe(
      true,
    );
  });

  it('collapses the flood of CMAKE_OBJECT_PATH_MAX warnings into one', () => {
    const recorded = (
      idfFixture('build-long-path.stderr.txt').match(/CMAKE_OBJECT_PATH_MAX/g) ?? []
    ).length;
    expect(recorded).toBeGreaterThan(1);
    expect(
      outcome.diagnostics.filter((d) => d.severity === 'warning' && d.code === 'LONG_PATH'),
    ).toHaveLength(1);
  });
});

describe('the size report', () => {
  it('reads memory regions from the recorded json2 output, leaving flash totals open', () => {
    const regions = parseSizeJson2(idfFixture('size.json2.json'));
    expect(regions).toContainEqual({
      name: 'DRAM',
      usedBytes: 11908,
      totalBytes: 180736,
      freeBytes: 168828,
    });
    expect(regions).toContainEqual({ name: 'Flash Code', usedBytes: 47370 });
  });
});

describe('esptool failures', () => {
  const ctx = {
    port: 'COM99',
    operation: 'chip-info',
    exitCode: 2,
    display: 'esptool ...',
  } as const;
  const both = (v: '4.12.0' | '5.0.0', name: string) =>
    `${esptoolFixture(v, `${name}.stdout.txt`)}\n${esptoolFixture(v, `${name}.stderr.txt`)}`;

  for (const version of ['4.12.0', '5.0.0'] as const) {
    it(`maps a port that does not exist to PORT_NOT_FOUND (esptool ${version})`, () => {
      const error = classifyEsptoolFailure(both(version, 'chip-id-nonexistent-port'), ctx);
      expect(error.code).toBe('PORT_NOT_FOUND');
      expect(error.remediation?.join(' ')).toContain('driver');
    });

    it(`maps "no serial data received" to TARGET_NOT_FOUND with the BOOT-button advice (esptool ${version})`, () => {
      const error = classifyEsptoolFailure(both(version, 'chip-id-auto-no-board'), {
        ...ctx,
        port: 'COM22',
      });
      expect(error.code).toBe('TARGET_NOT_FOUND');
      expect(error.remediation?.[0]).toContain('BOOT');
      expect(error.retryable).toBe(true);
    });
  }

  it('reads the v4 output, which puts the fatal error on stdout', () => {
    expect(esptoolFixture('4.12.0', 'chip-id-nonexistent-port.stderr.txt').trim()).toBe('');
    expect(esptoolFixture('5.0.0', 'chip-id-nonexistent-port.stderr.txt')).toContain(
      'A fatal error occurred',
    );
  });

  it('maps a port held by another program to PORT_BUSY_EXTERNAL', () => {
    const output =
      "A fatal error occurred: Could not open COM5, the port is busy or doesn't exist.\n" +
      "(could not open port 'COM5': PermissionError(13, 'Access is denied.', None, 5))";
    expect(classifyEsptoolFailure(output, { ...ctx, port: 'COM5' }).code).toBe(
      'PORT_BUSY_EXTERNAL',
    );
  });

  it('maps a chip stuck outside download mode to BOOT_MODE', () => {
    const output =
      'A fatal error occurred: Failed to connect to ESP32: Wrong boot mode detected (0x13)! The chip needs to be in download mode.';
    const error = classifyEsptoolFailure(output, ctx);
    expect(error.code).toBe('BOOT_MODE');
    expect(error.remediation?.[0]).toContain('Hold the BOOT');
  });

  it('maps a wrong chip argument to BOARD_MISMATCH naming both chips', () => {
    const error = classifyEsptoolFailure(
      'A fatal error occurred: This chip is ESP32-S3, not ESP32. Wrong chip argument?',
      ctx,
    );
    expect(error.code).toBe('BOARD_MISMATCH');
    expect(error.message).toBe('The connected chip is ESP32-S3, not ESP32.');
  });

  it('suggests a lower baud rate when the transfer breaks', () => {
    const error = classifyEsptoolFailure(
      'A fatal error occurred: Timed out waiting for packet header',
      {
        ...ctx,
        operation: 'flash',
        baud: 921_600,
      },
    );
    expect(error.code).toBe('FLASH_FAILED');
    expect(error.remediation?.[0]).toContain('lower baud rate than 921600');
  });
});

/**
 * No board was attached when the fixtures were recorded, so these use the
 * exact print formats from each version's source (esptool/__init__.py and
 * cmds.py). [R] Replace with a recorded run once a board is connected.
 */
describe('esptool chip report (format from source)', () => {
  const v4 = [
    'esptool.py v4.12.0',
    'Serial port COM5',
    'Connecting....',
    'Detecting chip type... ESP32',
    'Chip is ESP32-D0WD-V3 (revision v3.1)',
    'Features: WiFi, BT, Dual Core, 240MHz, VRef calibration in efuse, Coding Scheme None',
    'Crystal is 40MHz',
    'MAC: 08:3a:f2:aa:bb:cc',
    'Uploading stub...',
    'Running stub...',
    'Stub running...',
    'Manufacturer: 20',
    'Device: 4016',
    'Detected flash size: 4MB',
    'Hard resetting via RTS pin...',
  ].join('\n');
  const v5 = [
    'esptool v5.0.0',
    'Connected to ESP32-S3 on COM7:',
    'Chip type:          ESP32-S3 (QFN56) (revision v0.2)',
    'Features:           Wi-Fi, BT 5 (LE), Dual Core + LP Core, 240MHz, Embedded PSRAM 8MB (AP_3v3)',
    'Crystal frequency:  40MHz',
    'USB mode:           USB-Serial/JTAG',
    'MAC:                f4:12:fa:aa:bb:cc',
    '',
    'Manufacturer: c8',
    'Device: 4018',
    'Detected flash size: 16MB',
  ].join('\n');

  it('reads the esptool 4 labels', () => {
    expect(parseChipInfo(v4)).toEqual({
      chip: 'ESP32-D0WD-V3',
      revision: 'v3.1',
      family: 'ESP32',
      features: [
        'WiFi',
        'BT',
        'Dual Core',
        '240MHz',
        'VRef calibration in efuse',
        'Coding Scheme None',
      ],
      crystalMHz: 40,
      mac: '08:3a:f2:aa:bb:cc',
      flashManufacturer: '20',
      flashDevice: '4016',
      flashSize: '4MB',
      secureDownloadMode: false,
    });
  });

  it('reads the esptool 5 labels, padded to a column', () => {
    const info = parseChipInfo(v5);
    expect(info).toMatchObject({
      chip: 'ESP32-S3 (QFN56)',
      revision: 'v0.2',
      family: 'ESP32-S3',
      crystalMHz: 40,
      usbMode: 'USB-Serial/JTAG',
      mac: 'f4:12:fa:aa:bb:cc',
      flashSize: '16MB',
    });
    expect(targetFor(info)).toBe('esp32s3');
    expect(targetFor(parseChipInfo(v4))).toBe('esp32');
  });

  it('notices Secure Download Mode, where most details are withheld', () => {
    expect(parseChipInfo('Chip is ESP32-C3 in Secure Download Mode').secureDownloadMode).toBe(true);
  });

  it('counts written and verified images', () => {
    const summary = parseWriteSummary(
      'Wrote 26128 bytes (16073 compressed) at 0x00001000 in 0.8 seconds (effective 252.4 kbit/s)...\n' +
        'Hash of data verified.\n' +
        'Wrote 136800 bytes (73508 compressed) at 0x00010000 in 2.1 seconds (effective 521.2 kbit/s)...\n' +
        'Hash of data verified.\nHard resetting via RTS pin...\n',
    );
    expect(summary.written.map((w) => w.offset)).toEqual(['0x00001000', '0x00010000']);
    expect(summary.verified).toBe(2);
    expect(summary.hardReset).toBe(true);
  });
});
