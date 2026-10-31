/**
 * Where tools are looked for on Linux and macOS, from a host that is neither.
 *
 * These assert the search list, not that any path is real: every location here
 * comes from a package manager's documentation and none has been seen on a
 * machine. [R]
 */

import { describe, expect, it } from 'vitest';
import { buildOsInfo } from '../../../../src/core/os/platform.js';
import { ARDUINO_CLI, ESPTOOL, OPENOCD } from '../../../../src/core/toolchain/candidates.js';
import { unixBinDirs } from '../../../../src/core/toolchain/install-roots.js';

const linux = buildOsInfo('linux', { homeDir: '/home/dev' });
const darwin = buildOsInfo('darwin', { homeDir: '/Users/dev' });
const win = buildOsInfo('win32', { homeDir: 'C:\\Users\\dev' });

describe('unixBinDirs', () => {
  it.each([
    '/usr/bin',
    '/usr/local/bin',
    '/snap/bin',
    '/home/dev/.nix-profile/bin',
    '/nix/var/nix/profiles/default/bin',
    '/home/linuxbrew/.linuxbrew/bin',
    '/home/dev/.local/bin',
  ])('searches %s on Linux', (dir) => {
    expect(unixBinDirs(linux)).toContain(dir);
  });

  it('prefers the sandbox last, because a strict snap may not reach /dev', () => {
    expect(unixBinDirs(linux).at(-1)).toBe('/snap/bin');
  });

  it('searches Homebrew first on macOS, and nothing of Linux', () => {
    const dirs = unixBinDirs(darwin);
    expect(dirs[0]).toBe('/opt/homebrew/bin');
    expect(dirs).toContain('/opt/local/bin');
    expect(dirs).not.toContain('/snap/bin');
  });

  it('has nothing for Windows', () => {
    expect(unixBinDirs(win)).toEqual([]);
  });
});

describe('tool candidates', () => {
  it('finds a distribution package of each tool', () => {
    expect(ARDUINO_CLI.candidates(linux)).toContain('/usr/bin/arduino-cli');
    expect(OPENOCD.candidates(linux)).toContain('/usr/bin/openocd');
    expect(ESPTOOL.candidates(linux)).toContain('/usr/bin/esptool');
    expect(ESPTOOL.candidates(linux)).toContain('/usr/bin/esptool.py');
  });

  it('finds the Arduino IDE unpacked or as a Flatpak', () => {
    const paths = ARDUINO_CLI.candidates(linux);
    const tail = 'resources/app/lib/backend/resources/arduino-cli';
    expect(paths).toContain(`/opt/arduino-ide/${tail}`);
    expect(paths).toContain(`/home/dev/squashfs-root/${tail}`);
    expect(paths.some((p) => p.startsWith('/var/lib/flatpak/app/cc.arduino.IDE2/'))).toBe(true);
  });

  it('looks for unpacked IDE zips by version', () => {
    const locations = ARDUINO_CLI.versionedCandidates?.(linux) ?? [];
    expect(locations.map((l) => l.root)).toContain('/home/dev');
    expect(locations.every((l) => l.prefix === 'arduino-ide_')).toBe(true);
  });

  it('keeps the macOS IDE bundle and adds no Linux location to it', () => {
    const paths = ARDUINO_CLI.candidates(darwin);
    expect(paths.some((p) => p.includes('Arduino IDE.app'))).toBe(true);
    expect(paths.some((p) => p.includes('flatpak'))).toBe(false);
    expect(ARDUINO_CLI.versionedCandidates?.(darwin)).toEqual([]);
  });

  it('finds the OpenOCD inside STM32CubeIDE on every platform', () => {
    const rootsOf = (os: typeof linux) =>
      (OPENOCD.versionedCandidates?.(os) ?? []).map((l) => l.root);
    expect(rootsOf(linux)).toContain('/opt/st');
    expect(rootsOf(darwin)).toContain('/Applications/STM32CubeIDE.app/Contents/Eclipse/plugins');
  });

  it('leaves the Windows lists as they were', () => {
    expect(ESPTOOL.candidates(win)).toEqual(['C:\\Users\\dev\\.local\\bin\\esptool.exe']);
    expect(ARDUINO_CLI.versionedCandidates?.(win)).toEqual([]);
  });
});
