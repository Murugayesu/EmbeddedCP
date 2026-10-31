/**
 * The probe-rs argument vectors. They pin what this code builds from the source
 * that was read; they say nothing about what a real probe-rs does with them, because
 * probe-rs has never been run here. [R]
 */

import { describe, expect, it } from 'vitest';
import {
  assertBinAddress,
  assertChip,
  assertSelector,
  assertSerial,
  assertSpeed,
  downloadArgv,
  infoArgv,
  isSelector,
  listArgv,
  resetArgv,
  resolveAddress,
  selectorSerial,
} from '../../../../src/adapters/probe/argv.js';
import { isEmbeddedError } from '../../../../src/core/errors.js';

function code(fn: () => unknown): string | undefined {
  try {
    fn();
    return undefined;
  } catch (err) {
    return isEmbeddedError(err) ? err.code : 'not-embedded';
  }
}

describe('values that reach an argument', () => {
  it.each(['STM32F407VGTx', 'nRF52840_xxAA', 'RP2040', 'esp32c3', 'LPC55S69JBD100', 'a.b-c_d'])(
    'accepts the chip %s',
    (chip) => {
      expect(assertChip(chip)).toBe(chip);
    },
  );

  it.each(['--chip-erase', '-h', 'STM32 F4', 'a;b', 'a/b', '', 'a\nb', '$(x)'])(
    'refuses the chip %j',
    (chip) => {
      expect(code(() => assertChip(chip))).toBe('INVALID_ARGUMENT');
    },
  );

  it('accepts every selector form probe-rs documents', () => {
    expect(assertSelector('0483:374b')).toBe('0483:374b');
    expect(assertSelector('0483:374b:ABC123')).toBe('0483:374b:ABC123');
    expect(assertSelector('0403:6010-1')).toBe('0403:6010-1');
    expect(assertSelector('0403:6010-1:FT123')).toBe('0403:6010-1:FT123');
  });

  it.each(['483:374b', 'zzzz:374b', '--allow-erase-all', '0483:374b:a b', '0483'])(
    'refuses the selector %j',
    (value) => {
      expect(code(() => assertSelector(value))).toBe('INVALID_ARGUMENT');
    },
  );

  it('refuses a serial that could be a flag or a second Tcl word', () => {
    expect(code(() => assertSerial('-x'))).toBe('INVALID_ARGUMENT');
    expect(code(() => assertSerial('ABC 123'))).toBe('INVALID_ARGUMENT');
    expect(code(() => assertSerial('ABC;exit'))).toBe('INVALID_ARGUMENT');
    expect(assertSerial('066BFF4855')).toBe('066BFF4855');
    expect(code(() => assertSerial(':aa'))).toBe('INVALID_ARGUMENT');
  });

  it('bounds the speed', () => {
    expect(code(() => assertSpeed(0))).toBe('INVALID_ARGUMENT');
    expect(code(() => assertSpeed(1.5))).toBe('INVALID_ARGUMENT');
    expect(code(() => assertSpeed(1_000_000))).toBe('INVALID_ARGUMENT');
    expect(assertSpeed(4000)).toBe(4000);
  });
});

describe('where a .bin may go', () => {
  it('requires an address for .bin and refuses one for formats that carry their own', () => {
    expect(code(() => resolveAddress('.bin', undefined, 'RP2040'))).toBe('ADDRESS_INVALID');
    expect(code(() => resolveAddress('.elf', '0x10000000', 'RP2040'))).toBe('ADDRESS_INVALID');
    expect(code(() => resolveAddress('.hex', '0x10000000', 'RP2040'))).toBe('ADDRESS_INVALID');
    expect(resolveAddress('.elf', undefined, 'RP2040')).toBeUndefined();
    expect(resolveAddress('.bin', '0x10000000', 'RP2040')).toBe('0x10000000');
  });

  it.each(['8000000', '0x', '0x123456789', '-rst', '0x0800000g'])(
    'refuses the malformed address %s',
    (address) => {
      expect(code(() => assertBinAddress(address, 'RP2040'))).toBe('ADDRESS_INVALID');
    },
  );

  it.each([
    ['STM32 option bytes', '0x1FFFC000', 'STM32F407VGTx'],
    ['the STM32 flash controller', '0x40023C14', 'STM32F407VGTx'],
    ['STM32 external memory', '0x90000000', 'STM32F407VGTx'],
    ['nRF52 UICR, which holds APPROTECT', '0x10001208', 'nRF52840_xxAA'],
    ['nRF52 FICR', '0x10000000', 'nRF52840_xxAA'],
    ['nRF53 UICR', '0x00FF8000', 'nRF5340_xxAA'],
    ['nRF54L UICR', '0x00FFD000', 'nRF54L15_xxAA'],
    ['peripheral registers on any chip', '0x40000000', 'LPC55S69JBD100'],
    ['the Cortex-M system space', '0xE000ED00', 'ATSAMD21G18A'],
  ])('refuses %s', (_name, address, chip) => {
    expect(code(() => assertBinAddress(address, chip))).toBe('ADDRESS_INVALID');
  });

  it.each([
    ['0x08000000', 'STM32F407VGTx'],
    ['0x00000000', 'nRF52840_xxAA'],
    ['0x00026000', 'nRF52840_xxAA'],
    ['0x10000000', 'RP2040'],
    ['0x00002000', 'ATSAMD21G18A'],
    ['0x60000000', 'MIMXRT1062'],
  ])('accepts %s on %s', (address, chip) => {
    expect(assertBinAddress(address, chip)).toBe(address);
  });
});

describe('probe-rs argument vectors', () => {
  const FILE = 'C:\\proj\\my app; rm -rf\\build\\app.elf';

  it('lists with no options, since list takes none', () => {
    expect(listArgv()).toEqual(['list']);
  });

  it('always passes --non-interactive, or several probes would hang the call on a prompt', () => {
    expect(infoArgv({})).toEqual(['info', '--non-interactive']);
    expect(resetArgv({})).toEqual(['reset', '--non-interactive']);
  });

  it('pins the probe and passes every attach option', () => {
    expect(
      infoArgv({
        chip: 'nRF52840_xxAA',
        selector: '1366:0105:0006834512',
        protocol: 'swd',
        speedKHz: 1000,
        connectUnderReset: true,
      }),
    ).toEqual([
      'info',
      '--chip',
      'nRF52840_xxAA',
      '--probe',
      '1366:0105:0006834512',
      '--protocol',
      'swd',
      '--speed',
      '1000',
      '--connect-under-reset',
      '--non-interactive',
    ]);
  });

  it('downloads an .elf as one argument after --, so a file name cannot be a flag', () => {
    const argv = downloadArgv({ chip: 'RP2040', file: FILE, format: '.elf', verify: true });
    expect(argv).toEqual([
      'download',
      '--chip',
      'RP2040',
      '--non-interactive',
      '--disable-progressbars',
      '--binary-format',
      'elf',
      '--verify',
      '--',
      FILE,
    ]);
  });

  it('gives a .bin its format and base address, and can skip the verify', () => {
    expect(
      downloadArgv({
        chip: 'RP2040',
        file: 'app.bin',
        format: '.bin',
        address: '0x10000000',
        verify: false,
      }),
    ).toEqual([
      'download',
      '--chip',
      'RP2040',
      '--non-interactive',
      '--disable-progressbars',
      '--binary-format',
      'bin',
      '--base-address',
      '0x10000000',
      '--',
      'app.bin',
    ]);
  });

  it('never asks probe-rs to erase the chip or unlock it', () => {
    const argv = downloadArgv({ chip: 'RP2040', file: 'a.hex', format: '.hex', verify: true });
    expect(argv).not.toContain('--chip-erase');
    expect(argv).not.toContain('--allow-erase-all');
    expect(argv).not.toContain('--preset');
    expect(argv).not.toContain('--chip-description-path');
  });

  it('adds --method only when asked, because older releases reject it', () => {
    expect(resetArgv({ method: 'pin' })).toEqual(['reset', '--non-interactive', '--method', 'pin']);
  });

  it('re-validates at the point of use', () => {
    expect(code(() => infoArgv({ chip: '--chip-erase' }))).toBe('INVALID_ARGUMENT');
    expect(code(() => infoArgv({ selector: '--allow-erase-all' }))).toBe('INVALID_ARGUMENT');
    expect(code(() => infoArgv({ speedKHz: -1 }))).toBe('INVALID_ARGUMENT');
  });
});

describe('a MAC-formatted serial, as probe-rs prints for Espressif USB-JTAG', () => {
  const MAC = '11:22:33:44:55:66';

  it('is a serial, not a selector', () => {
    expect(assertSerial(MAC)).toBe(MAC);
    expect(isSelector(MAC)).toBe(false);
  });

  it('keeps a selector built from it whole, with the MAC as the serial', () => {
    const selector = `303a:1001:${MAC}`;
    expect(assertSelector(selector)).toBe(selector);
    expect(selectorSerial(selector)).toBe(MAC);
    expect(selectorSerial(`303a:1001-1:${MAC}`)).toBe(MAC);
    expect(selectorSerial('303a:1001')).toBeUndefined();
  });

  it('is passed to probe-rs as one argv element', () => {
    const selector = `303a:1001:${MAC}`;
    expect(infoArgv({ selector })).toEqual(['info', '--probe', selector, '--non-interactive']);
    expect(resetArgv({ selector })).toEqual(['reset', '--probe', selector, '--non-interactive']);
  });

  it('still refuses what could be a flag or a second word', () => {
    expect(code(() => assertSerial(`${MAC} x`))).toBe('INVALID_ARGUMENT');
    expect(code(() => assertSerial(`${MAC};x`))).toBe('INVALID_ARGUMENT');
    expect(code(() => assertSelector(`303a:1001:${MAC} x`))).toBe('INVALID_ARGUMENT');
  });
});
