/**
 * The compile parser against what every compiler family really printed.
 *
 * All of these are real builds on Windows 11 with arduino-cli 1.5.1: Xtensa
 * (ESP32-S3, ESP8266), RISC-V (ESP32-C3), arm-none-eabi in four generations (SAMD
 * and Renesas on 7.2, STM32 on 14.2, Teensy on 15.2, RP2040 and Pico 2 on 16.1), and
 * avr-gcc as the control.
 *
 * Before this audit, every memory overflow outside AVR reached the caller as
 * `collect2: ld returned 1 exit status` and nothing else.
 */

import { describe, expect, it } from 'vitest';
import { COMPILE_CODES, parseCompileEnvelope } from '../../../../src/adapters/arduino/parse.js';
import type { RunResult } from '../../../../src/core/process/runner.js';
import { coreFailure, coreOk } from './helpers.js';

function parse(text: string) {
  const raw = JSON.parse(text) as { success?: boolean };
  return parseCompileEnvelope({
    argv: [],
    run: { code: raw.success ? 0 : 1, stdout: '', stderr: '' } as RunResult,
    raw,
  });
}

const FAMILIES = [
  'arduino_avr_uno',
  'arduino_samd_mkr1000',
  'arduino_renesas_uno_minima',
  'esp8266_esp8266_nodemcuv2',
  'esp32_esp32_esp32s3',
  'esp32_esp32_esp32c3',
  'rp2040_rp2040_rpipico',
  'rp2040_rp2040_rpipico2',
  'teensy_avr_teensy41',
  'STMicroelectronics_stm32_Nucleo_64_pnum_NUCLEO_F401RE',
];

describe.each(FAMILIES)('real failures on %s', (family) => {
  it('points a syntax error at the sketch line', () => {
    const outcome = parse(coreFailure(`${family}.SyntaxErr`));
    const error = outcome.diagnostics.find((d) => d.severity === 'error');
    expect(outcome.success).toBe(false);
    expect(error?.file).toMatch(/SyntaxErr\.ino$/);
    expect(error?.line).toBe(3);
  });

  it('recognises a missing header as a missing library', () => {
    const outcome = parse(coreFailure(`${family}.MissingHdr`));
    expect(outcome.diagnostics[0]?.code).toBe(COMPILE_CODES.missingLibrary);
    expect(outcome.remediation.join('\n')).toContain('NoSuchLibraryHeader.h');
  });

  it('names the undefined symbol, not just the failed link step', () => {
    const outcome = parse(coreFailure(`${family}.LinkErr`));
    const reference = outcome.diagnostics.find((d) => d.message.includes('undefined reference'));
    expect(reference?.code).toBe(COMPILE_CODES.linkFailed);
    expect(reference?.message).toContain('notDefinedAnywhere');
    expect(outcome.diagnostics.some((d) => d.message.includes('in function'))).toBe(false);
  });

  it.each(['FlashOver', 'RamOver'])('reports %s as a size overflow, first', (kind) => {
    const outcome = parse(coreFailure(`${family}.${kind}`));
    expect(outcome.diagnostics[0]?.code).toBe(COMPILE_CODES.sizeOverflow);
    expect(outcome.diagnostics[0]?.message).toMatch(/does not fit/);
    expect(outcome.remediation.join('\n')).toContain('Remove code or data');
  });

  it('keeps no linker path in what it says, only what went wrong', () => {
    for (const kind of ['FlashOver', 'RamOver', 'LinkErr']) {
      for (const d of parse(coreFailure(`${family}.${kind}`)).diagnostics) {
        expect(d.message).not.toMatch(/^.*packages[\\/].*ld(\.exe)?:/);
      }
    }
  });
});

describe('linker overflow wording', () => {
  it('names the region and the shortfall where the linker gives them', () => {
    const outcome = parse(coreFailure('rp2040_rp2040_rpipico.FlashOver'));
    expect(outcome.diagnostics[0]?.message).toBe(
      'The sketch does not fit: the FLASH memory region is 13977592 bytes too small.',
    );
  });

  it('reports each region once, though the linker repeats itself', () => {
    const outcome = parse(coreFailure('teensy_avr_teensy41.FlashOver'));
    const regions = outcome.diagnostics.filter((d) => d.code === COMPILE_CODES.sizeOverflow);
    expect(regions.map((r) => r.message)).toEqual([
      'The sketch does not fit: the DTCM memory region is 15479520 bytes too small.',
      'The sketch does not fit: the FLASH memory region is 7896064 bytes too small.',
    ]);
  });

  it('understands RP2040 RAM exhaustion, which never says "overflowed"', () => {
    const outcome = parse(coreFailure('rp2040_rp2040_rpipico.RamOver'));
    expect(outcome.diagnostics[0]?.code).toBe(COMPILE_CODES.sizeOverflow);
    expect(outcome.diagnostics[0]?.message).toContain('cannot move location counter backward');
  });

  it('marks the collect2 line as the link step under its Windows name too', () => {
    const outcome = parse(coreFailure('esp32_esp32_esp32c3.LinkErr'));
    const collect2 = outcome.diagnostics.find((d) => d.message.startsWith('collect2:'));
    expect(collect2?.code).toBe(COMPILE_CODES.linkFailed);
  });

  it('still reads arduino-cli own size check when the linker let the build through', () => {
    const outcome = parse(coreFailure('esp32_esp32_esp32s3.FlashOver'));
    expect(outcome.error).toContain('text section exceeds available space');
    expect(outcome.diagnostics[0]?.message).toContain(
      'needs 16273477 bytes and the board has 1310720',
    );
  });
});

describe('real successful builds report what they used', () => {
  it.each([
    ['arduino_avr_leonardo', 'text', 3956, 28672],
    ['arduino_megaavr_nona4809', 'text', 1118, 49152],
    ['arduino_samd_mkr1000', 'text', 11216, 262144],
    ['arduino_renesas_uno_minima', 'text', 39008, 262144],
    ['esp32_esp32_esp32s3', 'text', 288414, 1310720],
    ['esp32_esp32_esp32c3', 'text', 285982, 1310720],
    ['rp2040_rp2040_rpipico', 'text', 54288, 2093056],
    ['teensy_avr_teensy41', 'FLASH', 21500, 8126464],
  ])('%s: %s %i of %i', (name, section, size, max) => {
    const found = parse(coreOk(name)).sections.find((s) => s.name === section);
    expect(found).toMatchObject({ size, maxSize: max });
  });

  it('reads ESP8266 usage from stderr, the only place it prints it', () => {
    const outcome = parse(coreOk('esp8266_esp8266_nodemcuv2'));
    expect(outcome.success).toBe(true);
    expect(outcome.diagnostics).toEqual([]);
    expect(outcome.sections).toEqual([
      { name: 'text', size: 232148, maxSize: 1048576, percentUsed: 22 },
      { name: 'iram', size: 59667, maxSize: 65536, percentUsed: 91 },
      { name: 'data', size: 28104, maxSize: 80192, percentUsed: 35 },
    ]);
  });
});

describe('failures with a specific cause', () => {
  it('explains LED_BUILTIN on a board that defines none, as Blink hits on an ESP32 Dev Module', () => {
    const outcome = parse(coreFailure('esp32_esp32_esp32.BlinkNoLedBuiltin'));
    expect(outcome.diagnostics[0]?.code).toBe(COMPILE_CODES.noLedBuiltin);
    expect(outcome.remediation.join('\n')).toContain('#define LED_BUILTIN 2');
  });

  it('reads a dependency file gcc could not create as a long build path, not "exit status 1"', () => {
    // Real: arm-none-eabi 14.2 with a 226-character build path on Windows.
    const outcome = parse(
      JSON.stringify({
        success: false,
        error: 'Error during build: exit status 1',
        compiler_out: '',
        compiler_err:
          '<built-in>: fatal error: opening dependency file <BUILD>\\sketch\\Blink.ino.cpp.merged.libsdetect.d: ' +
          'No such file or directory\ncompilation terminated.\r\n',
      }),
    );
    expect(outcome.diagnostics[0]?.code).toBe(COMPILE_CODES.buildPathTooLong);
    expect(outcome.diagnostics[0]?.message).toContain('opening dependency file');
    expect(outcome.remediation.join('\n')).toContain('shorter buildPath');
  });

  it('names the symbol when a build has no line information, as STM32 builds do', () => {
    const outcome = parse(
      coreFailure('STMicroelectronics_stm32_Nucleo_64_pnum_NUCLEO_F401RE.LinkErr'),
    );
    const reference = outcome.diagnostics.find((d) => d.message.includes('undefined reference'));
    expect(reference?.file).toBe('LinkErr.ino.cpp');
    expect(reference?.line).toBeUndefined();
  });

  it('reads a missing device-specs file as a long path, not a broken core', () => {
    // Real: avr-gcc 7.3 from a data directory about 200 characters deep on Windows.
    const outcome = parse(
      JSON.stringify({
        success: false,
        error: 'Error during build: exit status 1',
        compiler_out: '',
        compiler_err:
          'avr-g++: error: device-specs/specs-atmega328p: No such file or directory\r\n',
      }),
    );
    expect(outcome.diagnostics[0]?.code).toBe(COMPILE_CODES.toolchainPathTooLong);
    expect(outcome.remediation.join('\n')).toContain('directories.data');
  });
});
