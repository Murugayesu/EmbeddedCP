import { describe, expect, it } from 'vitest';
import {
  eraseArgv,
  flashArgv,
  headlessBuildArgv,
  infoArgv,
  listProbesArgv,
  loadAddress,
  normalizeSectors,
  resetArgv,
} from '../../../../src/adapters/stm32/argv.js';
import { isEmbeddedError } from '../../../../src/core/errors.js';
import { NUCLEO_SN } from './helpers.js';

const FILE = 'C:\\proj\\my app; rm -rf\\Debug\\app.elf';

function code(fn: () => unknown): string | undefined {
  try {
    fn();
    return undefined;
  } catch (err) {
    return isEmbeddedError(err) ? err.code : 'not-embedded';
  }
}

describe('connect and info', () => {
  it('lists ST-Links with the form that does not attach to the target', () => {
    expect(listProbesArgv()).toEqual(['-l', 'st-link-only']);
  });

  it('pins the probe by serial and maps the connect mode to the CLI spelling', () => {
    expect(
      infoArgv({ serial: NUCLEO_SN, frequencyKHz: 1000, mode: 'hotplug' }, { optionBytes: true }),
    ).toEqual(['-c', 'port=SWD', `sn=${NUCLEO_SN}`, 'freq=1000', 'mode=HOTPLUG', '-ob', 'displ']);
    expect(infoArgv({ mode: 'underReset' }, { optionBytes: false })).toEqual([
      '-c',
      'port=SWD',
      'mode=UR',
    ]);
  });

  it('rejects a serial that would smuggle a second key=value token', () => {
    expect(code(() => infoArgv({ serial: 'ABCD freq=1' }, { optionBytes: false }))).toBe(
      'INVALID_ARGUMENT',
    );
    expect(code(() => infoArgv({ serial: 'ABCD\nmode=UR' }, { optionBytes: false }))).toBe(
      'INVALID_ARGUMENT',
    );
  });

  it('refuses SWD clocks outside what the CLI documents', () => {
    expect(code(() => infoArgv({ frequencyKHz: 0 }, { optionBytes: false }))).toBe(
      'INVALID_ARGUMENT',
    );
    expect(code(() => infoArgv({ frequencyKHz: 50_000 }, { optionBytes: false }))).toBe(
      'INVALID_ARGUMENT',
    );
  });
});

describe('flashArgv', () => {
  it('passes an .elf as one argument with no address, then verify and software reset', () => {
    expect(
      flashArgv({
        connect: { serial: NUCLEO_SN },
        file: FILE,
        ext: '.elf',
        verify: true,
        reset: 'software',
      }),
    ).toEqual(['-c', 'port=SWD', `sn=${NUCLEO_SN}`, '-q', '-d', FILE, '-v', '-rst']);
  });

  it('appends the address after a .bin and can pulse NRST instead', () => {
    expect(
      flashArgv({
        connect: {},
        file: 'app.bin',
        ext: '.bin',
        address: '0x08004000',
        verify: false,
        reset: 'hardware',
      }),
    ).toEqual(['-c', 'port=SWD', '-q', '-d', 'app.bin', '0x08004000', '-hardRst']);
  });

  it('leaves the chip alone afterwards when no reset is asked for', () => {
    const argv = flashArgv({
      connect: {},
      file: 'a.hex',
      ext: '.hex',
      verify: true,
      reset: 'none',
    });
    expect(argv.slice(-1)).toEqual(['-v']);
  });

  it('requires an address for .bin and refuses one for formats that carry their own', () => {
    expect(code(() => loadAddress('.bin', undefined))).toBe('ADDRESS_INVALID');
    expect(code(() => loadAddress('.elf', '0x08000000'))).toBe('ADDRESS_INVALID');
    expect(code(() => loadAddress('.hex', '0x08000000'))).toBe('ADDRESS_INVALID');
    expect(loadAddress('.srec', undefined)).toBeUndefined();
  });

  it.each(['8000000', '0x', '0x123456789', '0x0800000g', '-rst'])(
    'rejects %s as an address',
    (address) => {
      expect(code(() => loadAddress('.bin', address))).toBe('ADDRESS_INVALID');
    },
  );
});

describe('erase', () => {
  it('builds a whole-chip erase', () => {
    expect(eraseArgv({ serial: NUCLEO_SN }, { kind: 'all' })).toEqual([
      '-c',
      'port=SWD',
      `sn=${NUCLEO_SN}`,
      '-q',
      '-e',
      'all',
    ]);
  });

  it('passes each sector code as its own argument', () => {
    expect(eraseArgv({}, { kind: 'sectors', sectors: [0, 1, 2] })).toEqual([
      '-c',
      'port=SWD',
      '-q',
      '-e',
      '0',
      '1',
      '2',
    ]);
  });

  it('sorts and de-duplicates sectors, and bounds them', () => {
    expect(normalizeSectors([3, 1, 3, 2])).toEqual([1, 2, 3]);
    expect(code(() => normalizeSectors([]))).toBe('INVALID_ARGUMENT');
    expect(code(() => normalizeSectors([-1]))).toBe('INVALID_ARGUMENT');
    expect(code(() => normalizeSectors([1.5]))).toBe('INVALID_ARGUMENT');
    expect(code(() => normalizeSectors(Array.from({ length: 3000 }, (_, i) => i)))).toBe(
      'INVALID_ARGUMENT',
    );
  });
});

describe('reset', () => {
  it('uses -rst for software and -hardRst for hardware', () => {
    expect(resetArgv({ mode: 'hotplug' }, 'software')).toEqual([
      '-c',
      'port=SWD',
      'mode=HOTPLUG',
      '-rst',
    ]);
    expect(resetArgv({}, 'hardware')).toEqual(['-c', 'port=SWD', '-hardRst']);
  });
});

describe('headlessBuildArgv', () => {
  const base = [
    '--launcher.suppressErrors',
    '-nosplash',
    '-application',
    'org.eclipse.cdt.managedbuilder.core.headlessbuild',
    '-data',
    'C:\\cache\\ws',
  ];

  it('imports on the first build only', () => {
    expect(
      headlessBuildArgv({
        workspace: 'C:\\cache\\ws',
        importProject: 'C:\\proj',
        projectName: 'Blink',
        configuration: 'Debug',
        clean: false,
      }),
    ).toEqual([...base, '-import', 'C:\\proj', '-build', 'Blink/Debug']);
    expect(
      headlessBuildArgv({
        workspace: 'C:\\cache\\ws',
        projectName: 'Blink',
        configuration: 'Release',
        clean: true,
      }),
    ).toEqual([...base, '-cleanBuild', 'Blink/Release']);
  });

  it('escapes the project name, which the builder reads as a regular expression', () => {
    const argv = headlessBuildArgv({
      workspace: 'w',
      projectName: 'app.v1+(test)/sub',
      configuration: 'Debug',
      clean: false,
    });
    expect(argv.at(-1)).toBe('app\\.v1\\+\\(test\\)\\/sub/Debug');
  });
});
