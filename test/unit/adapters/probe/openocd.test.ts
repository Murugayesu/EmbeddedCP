/**
 * The OpenOCD template, and the one value in it that cannot be a fixed string.
 * The refused characters were chosen by replaying the `program` proc's own eval
 * against the real jim-tcl; these tests hold that line.
 */

import { describe, expect, it } from 'vitest';
import type { OpenocdInterface } from '../../../../src/adapters/probe/openocd.js';
import {
  assertTargetName,
  effectiveInterface,
  OPENOCD_INTERFACES,
  programArgv,
  targetConfig,
  targetsForChip,
  tclPath,
} from '../../../../src/adapters/probe/openocd.js';
import { isEmbeddedError } from '../../../../src/core/errors.js';
import { buildOsInfo } from '../../../../src/core/os/platform.js';

const win = buildOsInfo('win32');
const posix = buildOsInfo('linux');

function code(fn: () => unknown): string | undefined {
  try {
    fn();
    return undefined;
  } catch (err) {
    return isEmbeddedError(err) ? err.code : 'not-embedded';
  }
}

describe('the firmware path', () => {
  it('turns Windows backslashes into the forward slashes OpenOCD wants', () => {
    expect(tclPath('C:\\Users\\a b\\fw.elf', win)).toBe('C:/Users/a b/fw.elf');
  });

  it.each([
    'C:/Users/a b/fw (1) #2 & x.elf',
    "C:/a'b/fw.elf",
    'C:/a,b=c+d@e~f!/fw.elf',
    'C:/ünï/fw.elf',
    '/home/alice/My Projects/fw.elf',
  ])('passes %s through unchanged, as seen on the real interpreter', (file) => {
    expect(tclPath(file, posix)).toBe(file);
  });

  it.each([
    ['the proven breakout', 'x} ; echo INJECTED ; echo {y'],
    ['a lone open brace', 'C:/a{b/fw.elf'],
    ['a lone close brace', 'C:/a}b/fw.elf'],
    ['a command substitution', 'C:/a[exit]/fw.elf'],
    ['a variable', 'C:/a$b/fw.elf'],
    ['a command separator', 'C:/a;b/fw.elf'],
    ['a double quote', 'C:/a"b/fw.elf'],
    ['a newline', 'C:/a\nshutdown\n/fw.elf'],
    ['a carriage return', 'C:/a\rb/fw.elf'],
    ['a NUL', 'C:/a\u0000b/fw.elf'],
    ['a tab', 'C:/a\tb/fw.elf'],
  ])('refuses %s', (_name, file) => {
    expect(code(() => tclPath(file, posix))).toBe('ARG_UNSAFE_FOR_CMD');
  });

  it('refuses a backslash on POSIX, where it is part of the name and not a separator', () => {
    expect(code(() => tclPath('/home/a\\b/fw.elf', posix))).toBe('ARG_UNSAFE_FOR_CMD');
  });
});

describe('target names', () => {
  it.each(['stm32f4x', 'nrf52', 'at91samdXX', 'stm32l4plusx', 'rp2040'])('accepts %s', (name) => {
    expect(assertTargetName(name)).toBe(name);
  });

  it.each([
    '../../etc/passwd',
    'target/stm32f4x.cfg',
    'stm32f4x.cfg',
    'C:\\evil',
    '/tmp/evil',
    '-c',
    'a b',
    'a;b',
    '',
  ])('refuses %j, which is a path or a flag rather than a bare name', (name) => {
    expect(code(() => assertTargetName(name))).toBe('INVALID_ARGUMENT');
  });
});

describe('finding the config for a chip', () => {
  it.each([
    ['STM32F103C8Tx', 'stm32f1x'],
    ['STM32F407VGTx', 'stm32f4x'],
    ['STM32G431RBTx', 'stm32g4x'],
    ['STM32H743ZITx', 'stm32h7x'],
    ['STM32L476RGTx', 'stm32l4x'],
    ['STM32U575ZITxQ', 'stm32u5x'],
    ['STM32WB55RGVx', 'stm32wbx'],
    ['STM32WLE5JCIx', 'stm32wlx'],
    ['nRF52840_xxAA', 'nrf52'],
    ['nRF5340_xxAA', 'nrf53'],
    ['nRF9160_xxAA', 'nrf91'],
    ['RP2040', 'rp2040'],
    ['RP235x', 'rp2350'],
    ['ATSAMD21G18A', 'at91samdXX'],
    ['ATSAME54P20A', 'atsame5x'],
  ])('maps %s to %s first', (chip, target) => {
    expect(targetsForChip(chip)[0]).toBe(target);
  });

  it('offers both spellings where upstream and ST differ', () => {
    expect(targetsForChip('STM32L073RZTx')).toEqual(['stm32l0', 'stm32l0x']);
    expect(targetsForChip('STM32WBA55CGUx')).toEqual(['stm32wba5x', 'stm32wbax']);
  });

  it('does not take the WB config for a WBA', () => {
    expect(targetsForChip('STM32WBA52CGUx')).not.toContain('stm32wbx');
  });

  it('knows nothing rather than guessing an unknown family', () => {
    expect(targetsForChip('LPC55S69JBD100')).toEqual([]);
  });

  it('uses the Nordic subdirectory when the build has it, and the old name otherwise', () => {
    expect(targetConfig('nrf52', () => true)).toBe('target/nordic/nrf52.cfg');
    expect(targetConfig('nrf52', () => false)).toBe('target/nrf52.cfg');
    expect(targetConfig('nrf52')).toBe('target/nrf52.cfg');
    expect(targetConfig('stm32f4x', () => true)).toBe('target/stm32f4x.cfg');
  });
});

describe('interfaces', () => {
  it('allows only the four confirmed to parse', () => {
    expect([...OPENOCD_INTERFACES]).toEqual(['stlink', 'stlink-dap', 'jlink', 'cmsis-dap']);
  });

  it("swaps stlink for stlink-dap on ST's build, where stlink recurses forever", () => {
    expect(effectiveInterface('stlink', true)).toBe('stlink-dap');
    expect(effectiveInterface('stlink', false)).toBe('stlink');
    expect(effectiveInterface('jlink', true)).toBe('jlink');
  });
});

describe('the program template', () => {
  const base = {
    interfaceName: 'stlink' as OpenocdInterface,
    targetFile: 'target/stm32f4x.cfg',
    file: 'C:\\Projects\\My App\\fw.elf',
    verify: true,
    reset: true,
  };

  it('builds the fixed template, braced and with forward slashes', () => {
    expect(programArgv(base, win)).toEqual([
      '-f',
      'interface/stlink.cfg',
      '-f',
      'target/stm32f4x.cfg',
      '-c',
      'program {C:/Projects/My App/fw.elf} verify reset exit',
    ]);
  });

  it('puts the address after the file, as the proc usage says', () => {
    const argv = programArgv({ ...base, file: 'a.bin', address: '0x08000000' }, win);
    expect(argv.at(-1)).toBe('program {a.bin} 0x08000000 verify reset exit');
  });

  it('always ends with exit, or OpenOCD stays up as a server', () => {
    const argv = programArgv({ ...base, file: 'a.elf', verify: false, reset: false }, win);
    expect(argv.at(-1)).toBe('program {a.elf} exit');
  });

  it('selects SWD for J-Link and CMSIS-DAP, which default to JTAG', () => {
    for (const interfaceName of ['jlink', 'cmsis-dap'] as const) {
      const argv = programArgv({ ...base, interfaceName }, win);
      expect(argv.slice(0, 4)).toEqual([
        '-f',
        `interface/${interfaceName}.cfg`,
        '-c',
        'transport select swd',
      ]);
    }
    expect(programArgv(base, win)).not.toContain('transport select swd');
  });

  it('names the probe between the interface and the target, and the speed after', () => {
    const argv = programArgv({ ...base, file: 'a.elf', serial: 'ABC123', speedKHz: 1000 }, win);
    expect(argv).toEqual([
      '-f',
      'interface/stlink.cfg',
      '-c',
      'adapter serial ABC123',
      '-f',
      'target/stm32f4x.cfg',
      '-c',
      'adapter speed 1000',
      '-c',
      'program {a.elf} verify reset exit',
    ]);
  });

  it("gives ST's build its search path first", () => {
    const argv = programArgv({ ...base, file: 'a.elf', searchPath: 'C:/ST/st_scripts' }, win);
    expect(argv.slice(0, 2)).toEqual(['-s', 'C:/ST/st_scripts']);
  });

  it('has no way to smuggle Tcl in through the serial', () => {
    expect(code(() => programArgv({ ...base, serial: 'x; shutdown' }, win))).toBe(
      'INVALID_ARGUMENT',
    );
  });

  it('has no way to smuggle Tcl in through the file', () => {
    expect(code(() => programArgv({ ...base, file: 'a} ; shutdown ; {b' }, win))).toBe(
      'ARG_UNSAFE_FOR_CMD',
    );
  });
});
