/**
 * Where tools are looked for on Linux and macOS, from a host that is neither.
 *
 * These assert the search list, not that any path is real: every location here
 * comes from a package manager's documentation and none has been seen on a
 * machine except where a test says it was seen on a Mac. [R]
 */

import { describe, expect, it } from 'vitest';
import { buildOsInfo } from '../../../../src/core/os/platform.js';
import { ARDUINO_CLI, ESPTOOL, OPENOCD } from '../../../../src/core/toolchain/candidates.js';
import {
  pythonFrameworkBinDirs,
  unixBinDirs,
} from '../../../../src/core/toolchain/install-roots.js';
import type { DirEntry, VersionedLocation } from '../../../../src/core/toolchain/versioned.js';
import { expandVersionedLocation } from '../../../../src/core/toolchain/versioned.js';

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

describe('macOS tool locations', () => {
  const dir = (name: string): DirEntry => ({
    name,
    isDirectory: () => true,
    isSymbolicLink: () => false,
  });

  const arduinoLocation = (locations: VersionedLocation[], tool: string): VersionedLocation => {
    const found = locations.find((l) => l.root.startsWith('/Users/dev/Library/Arduino15/'));
    if (!found?.root.endsWith(tool)) throw new Error(`no Arduino15 location for ${tool}`);
    return found;
  };

  it('reads the Arduino esptool_py layout seen on a Mac, newest version first', async () => {
    const location = arduinoLocation(ESPTOOL.versionedCandidates?.(darwin) ?? [], 'esptool_py');
    const { candidates } = await expandVersionedLocation(location, darwin, async () => [
      dir('4.5.1'),
      dir('4.6'),
    ]);
    expect(candidates.slice(0, 2)).toEqual([
      '/Users/dev/Library/Arduino15/packages/esp32/tools/esptool_py/4.6/esptool',
      '/Users/dev/Library/Arduino15/packages/esp32/tools/esptool_py/4.6/esptool.py',
    ]);
  });

  it('reads the Arduino openocd-esp32 layout seen on a Mac as <version>/bin/openocd', async () => {
    const location = arduinoLocation(OPENOCD.versionedCandidates?.(darwin) ?? [], 'openocd-esp32');
    const { candidates } = await expandVersionedLocation(location, darwin, async () => [
      dir('v0.12.0-esp32-20230921'),
      dir('v0.12.0-esp32-20240821'),
    ]);
    expect(candidates[0]).toBe(
      '/Users/dev/Library/Arduino15/packages/esp32/tools/openocd-esp32/v0.12.0-esp32-20240821/bin/openocd',
    );
  });

  it('looks in both the Apple-silicon and Intel STM32CubeIDE openocd plugins', () => {
    const prefixes = (OPENOCD.versionedCandidates?.(darwin) ?? [])
      .filter((l) => l.root.startsWith('/Applications/STM32CubeIDE.app'))
      .map((l) => l.prefix);
    expect(prefixes).toEqual([
      'com.st.stm32cube.ide.mcu.externaltools.openocd.macosaarch64_',
      'com.st.stm32cube.ide.mcu.externaltools.openocd.macos64_',
    ]);
  });

  it('finds esptool where python.org Python leaves pip-installed scripts, on macOS only', () => {
    const framework = '/Library/Frameworks/Python.framework/Versions/Current/bin';
    expect(pythonFrameworkBinDirs(darwin)).toEqual([framework]);
    expect(ESPTOOL.candidates(darwin)).toContain(`${framework}/esptool`);
    expect(pythonFrameworkBinDirs(linux)).toEqual([]);
    expect(ESPTOOL.candidates(linux).some((p) => p.includes('Python.framework'))).toBe(false);
  });
});
