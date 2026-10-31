/**
 * picotool's argv, its output and where it installs.
 *
 * [R] The fixtures are transcribed from picotool's source and README, not captured:
 * see test/fixtures/picotool/README.md. These tests hold this code to what those
 * sources say, which is a weaker claim than having run the tool.
 */

import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { infoArgv, loadArgv, rebootArgv, versionArgv } from '../../../../src/adapters/pico/argv.js';
import {
  classifyFailure,
  hasErrorLine,
  loadRebooted,
  outputTail,
  parseInfo,
  warningLines,
} from '../../../../src/adapters/pico/parse.js';
import { PICOTOOL, parsePicotoolVersion } from '../../../../src/adapters/pico/specs.js';
import type { PlatformId } from '../../../../src/core/os/platform.js';
import { buildOsInfo } from '../../../../src/core/os/platform.js';
import { expandVersionedLocation } from '../../../../src/core/toolchain/versioned.js';
import { picotoolFixture } from './helpers.js';

describe('argv', () => {
  it('asks for the version without touching USB', () => {
    expect(versionArgv()).toEqual(['version']);
  });

  it('builds info without -f, so a question cannot reset a board', () => {
    expect(infoArgv({ detail: 'device' })).toEqual(['info', '-d']);
    expect(infoArgv({ detail: 'all', serial: 'ABC123' })).toEqual([
      'info',
      '-a',
      '--ser',
      'ABC123',
    ]);
  });

  it('keeps the synopsis order for load', () => {
    expect(
      loadArgv({ file: '/w/a.bin', format: 'bin', verify: true, address: '0x10000000' }),
    ).toEqual(['load', '-v', '-x', '/w/a.bin', '-t', 'bin', '-o', '0x10000000']);
  });

  it('adds -f only for a forced load', () => {
    expect(loadArgv({ file: '/w/a.uf2', format: 'uf2', verify: false, force: true })).toEqual([
      'load',
      '-x',
      '/w/a.uf2',
      '-t',
      'uf2',
      '-f',
    ]);
  });

  it('refuses a file that would read as an option', () => {
    expect(() => loadArgv({ file: '-x', format: 'uf2', verify: false })).toThrow(
      /read as an option/,
    );
  });

  it('adds -f to reboot only alongside a serial', () => {
    expect(rebootArgv({ mode: 'application' })).toEqual(['reboot', '-a']);
    expect(rebootArgv({ mode: 'bootsel' })).toEqual(['reboot', '-u']);
    expect(rebootArgv({ mode: 'bootsel', serial: 'ABC123' })).toEqual([
      'reboot',
      '-u',
      '--ser',
      'ABC123',
      '-f',
    ]);
  });

  it('refuses a serial that is not one', () => {
    expect(() => rebootArgv({ mode: 'bootsel', serial: '-f' })).toThrow(/USB serial/);
  });
});

describe('info output', () => {
  it('reads the README sample into sections, with no header for one device', () => {
    const { devices } = parseInfo(picotoolFixture('info-all-readme.stdout.txt'));
    expect(devices).toHaveLength(1);
    expect(devices[0]?.bus).toBeUndefined();
    expect(devices[0]?.sections['Program Information']).toMatchObject({
      name: 'hello_world',
      'binary start': '0x10000000',
    });
    expect(devices[0]?.sections['Fixed Pin Information']).toEqual({
      '20': 'UART1 TX',
      '21': 'UART1 RX',
    });
    expect(devices[0]?.sections['Device Information']?.['flash size']).toBe('2048K');
  });

  it('takes the chip from `type` when no header names it', () => {
    const { devices } = parseInfo(picotoolFixture('info-device-rp2350.stdout.txt'));
    expect(devices[0]?.chip).toBe('RP2350');
  });

  it('splits several devices by their headers', () => {
    const { devices } = parseInfo(picotoolFixture('info-device-multiple.stdout.txt'));
    expect(devices.map((d) => [d.chip, d.bus, d.address])).toEqual([
      ['RP2040', 1, 7],
      ['RP2350', 1, 9],
    ]);
  });

  it('joins a field that continues on the next line', () => {
    const { devices } = parseInfo(
      'Program Information\n features:  stdout to UART\n            USB reset\n',
    );
    expect(devices[0]?.sections['Program Information']?.features).toBe('stdout to UART, USB reset');
  });

  it('finds no devices in the no-device message', () => {
    expect(parseInfo(picotoolFixture('info-no-device.stdout.txt')).devices).toEqual([]);
  });

  it('reads blocked devices through picotool line wrapping', () => {
    expect(parseInfo(picotoolFixture('info-blocked.stdout.txt')).blocked).toEqual([
      { chip: 'RP2040', bus: 1, address: 7, reason: 'bootsel-no-access' },
      { chip: 'RP2350', bus: 1, address: 9, reason: 'stdio-running' },
    ]);
  });
});

describe('failures', () => {
  it.each([
    ['info-no-device.stdout.txt', 'no-device'],
    ['load-verify-failed.stdout.txt', 'verify-failed'],
    ['load-too-big.stdout.txt', 'too-big'],
    ['load-multiple.stdout.txt', 'multiple-devices'],
  ])('classifies %s as %s', (file, kind) => {
    expect(classifyFailure(picotoolFixture(file)).kind).toBe(kind);
  });

  it('keeps the words of an ERROR line', () => {
    expect(classifyFailure('ERROR: Failed to initialise libUSB\n')).toEqual({
      kind: 'usb-error',
      message: 'Failed to initialise libUSB',
    });
  });

  it('classifies the retry form of the no-device message', () => {
    const text =
      'Despite the reboot attempt, no accessible RP-series devices in BOOTSEL mode were found.';
    expect(classifyFailure(text).kind).toBe('no-device');
  });

  it('falls back to unknown without losing the text', () => {
    expect(classifyFailure('nothing recognisable')).toEqual({
      kind: 'unknown',
      message: 'nothing recognisable',
    });
  });

  it('finds an ERROR line only at the start of a line', () => {
    expect(hasErrorLine('ok\nERROR: no\n')).toBe(true);
    expect(hasErrorLine('name:  ERROR: is a program name\n')).toBe(false);
  });
});

describe('load output', () => {
  it('sees the reboot message', () => {
    expect(loadRebooted(picotoolFixture('load-ok.stdout.txt'))).toBe(true);
    expect(loadRebooted('Loading into Flash: done\n')).toBe(false);
  });

  it('keeps picotool warnings', () => {
    const text = 'WARNING: Multiple family IDs in a single UF2 file - only using first one\nok\n';
    expect(warningLines(text)).toEqual([
      'WARNING: Multiple family IDs in a single UF2 file - only using first one',
    ]);
  });

  it('keeps only the final state of a redrawn progress bar', () => {
    expect(outputTail('Loading: 10%\rLoading: 100%\nOK\n')).toBe('Loading: 100%\nOK');
  });
});

describe('discovery', () => {
  const home = (p: PlatformId) => (p === 'win32' ? 'C:\\Users\\dev' : '/home/dev');
  const osFor = (platform: PlatformId) =>
    buildOsInfo(platform, { homeDir: home(platform), env: {} });

  it('parses the version line, keeping a build suffix', () => {
    expect(parsePicotoolVersion(picotoolFixture('version.stdout.txt'))).toBe('2.3.1');
    expect(parsePicotoolVersion('picotool v2.2.0-a4 (Linux, GNU-13.2.0)\n')).toBe('2.2.0-a4');
  });

  it('matches the config key and environment override', () => {
    expect(PICOTOOL.id).toBe('picotool');
    expect(PICOTOOL.overrideEnv).toBe('PICOTOOL_PATH');
  });

  it('has a place to look on every platform', () => {
    for (const platform of ['win32', 'darwin', 'linux'] as const) {
      const os = osFor(platform);
      expect(PICOTOOL.candidates(os).length).toBeGreaterThan(0);
      expect(PICOTOOL.versionedCandidates?.(os).length).toBeGreaterThan(0);
    }
  });

  it('looks in Homebrew, /usr/bin and /usr/local/bin off Windows', () => {
    const paths = PICOTOOL.candidates(osFor('darwin'));
    expect(paths).toEqual(
      expect.arrayContaining([
        '/opt/homebrew/bin/picotool',
        '/usr/local/bin/picotool',
        '/usr/bin/picotool',
      ]),
    );
  });

  const expand = async (platform: PlatformId, versions: Record<string, string[]>) => {
    const os = osFor(platform);
    const listDir = async (dir: string) => {
      const names = versions[dir];
      if (!names) throw Object.assign(new Error('absent'), { code: 'ENOENT' });
      return names.map((name) => ({
        name,
        isDirectory: () => true,
        isSymbolicLink: () => false,
      }));
    };
    const all: string[] = [];
    for (const location of PICOTOOL.versionedCandidates?.(os) ?? []) {
      all.push(...(await expandVersionedLocation(location, os, listDir)).candidates);
    }
    return all;
  };

  it('finds the VS Code extension copy on Windows, newest first, with a build suffix', async () => {
    const root = path.win32.join('C:\\Users\\dev', '.pico-sdk', 'picotool');
    const found = await expand('win32', { [root]: ['2.1.1', '2.2.0-a4'] });
    expect(found[0]).toBe(`${root}\\2.2.0-a4\\picotool\\picotool.exe`);
  });

  it('finds the VS Code extension copy on Linux', async () => {
    const root = '/home/dev/.pico-sdk/picotool';
    const found = await expand('linux', { [root]: ['2.3.1'] });
    expect(found).toContain(`${root}/2.3.1/picotool/picotool`);
  });

  it('finds the Arduino-Pico copy under its board-manager tools folder', async () => {
    const root = '/home/dev/Library/Arduino15/packages/rp2040/tools/pqt-picotool';
    const found = await expand('darwin', { [root]: ['4.0.1-8ec9d6f'] });
    expect(found).toContain(`${root}/4.0.1-8ec9d6f/picotool`);
  });

  it('finds the old Windows SDK installer layout', async () => {
    const root = 'C:\\Program Files\\Raspberry Pi';
    const found = await expand('win32', { [root]: ['Pico SDK v1.5.1'] });
    expect(found).toContain(`${root}\\Pico SDK v1.5.1\\picotool\\picotool.exe`);
  });
});
