/**
 * Where discovery looks, tested as Windows from any host by injecting an
 * OsInfo for win32 and a fake directory listing shaped like the real install
 * (verified on the capture machine: standalone CubeProgrammer 2.22.0 under
 * Program Files, STM32CubeIDE 1.19.0 under C:\ST).
 */

import { describe, expect, it } from 'vitest';
import {
  PROCESS_LISTER,
  STM32_PROGRAMMER_CLI,
  STM32CUBEIDE_HEADLESS,
} from '../../../../src/adapters/stm32/specs.js';
import { buildOsInfo } from '../../../../src/core/os/platform.js';
import type { DirEntry, ListDir } from '../../../../src/core/toolchain/versioned.js';
import { expandVersionedLocation } from '../../../../src/core/toolchain/versioned.js';

const win = buildOsInfo('win32', {
  env: { ProgramFiles: 'C:\\Program Files', 'ProgramFiles(x86)': 'C:\\Program Files (x86)' },
});

const dir = (name: string): DirEntry => ({
  name,
  isDirectory: () => true,
  isSymbolicLink: () => false,
});

const TREE: Record<string, string[]> = {
  'C:\\ST': ['STM32CubeIDE_1.19.0', 'STM32CubeIDE_1.16.1', 'notes'],
  'C:\\ST\\STM32CubeIDE_1.19.0\\STM32CubeIDE\\plugins': [
    'com.st.stm32cube.ide.mcu.externaltools.cubeprogrammer.win32_2.2.200.202503041107',
    'com.st.stm32cube.ide.mcu.externaltools.cubeprogrammer_2.2.200.202503041107.jar',
  ],
  'C:\\ST\\STM32CubeIDE_1.16.1\\STM32CubeIDE\\plugins': [
    'com.st.stm32cube.ide.mcu.externaltools.cubeprogrammer.win32_2.1.400.202404281720',
  ],
};

const listDir: ListDir = async (d) => {
  const names = TREE[d];
  if (!names) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
  return names.map(dir);
};

async function expand(spec: typeof STM32_PROGRAMMER_CLI): Promise<string[]> {
  const out: string[] = [];
  for (const location of spec.versionedCandidates?.(win) ?? []) {
    out.push(...(await expandVersionedLocation(location, win, listDir)).candidates);
  }
  return out;
}

describe('STM32_Programmer_CLI discovery on Windows', () => {
  it('reads the override variable documented in the README', () => {
    expect(STM32_PROGRAMMER_CLI.overrideEnv).toBe('STM32_PROGRAMMER_CLI_PATH');
    expect(STM32_PROGRAMMER_CLI.id).toBe('stm32-programmer-cli');
  });

  it('tries the standalone install under both Program Files first', () => {
    expect(STM32_PROGRAMMER_CLI.candidates(win)).toEqual([
      'C:\\Program Files\\STMicroelectronics\\STM32Cube\\STM32CubeProgrammer\\bin\\STM32_Programmer_CLI.exe',
      'C:\\Program Files (x86)\\STMicroelectronics\\STM32Cube\\STM32CubeProgrammer\\bin\\STM32_Programmer_CLI.exe',
    ]);
  });

  it('then the copy bundled in each STM32CubeIDE, newest IDE first, skipping the .jar', async () => {
    expect(await expand(STM32_PROGRAMMER_CLI)).toEqual([
      'C:\\ST\\STM32CubeIDE_1.19.0\\STM32CubeIDE\\plugins\\com.st.stm32cube.ide.mcu.externaltools.cubeprogrammer.win32_2.2.200.202503041107\\tools\\bin\\STM32_Programmer_CLI.exe',
      'C:\\ST\\STM32CubeIDE_1.16.1\\STM32CubeIDE\\plugins\\com.st.stm32cube.ide.mcu.externaltools.cubeprogrammer.win32_2.1.400.202404281720\\tools\\bin\\STM32_Programmer_CLI.exe',
    ]);
  });
});

describe('STM32CubeIDE discovery on Windows', () => {
  it('finds the console launcher of every installed IDE, newest first', async () => {
    expect(await expand(STM32CUBEIDE_HEADLESS)).toEqual([
      'C:\\ST\\STM32CubeIDE_1.19.0\\STM32CubeIDE\\stm32cubeidec.exe',
      'C:\\ST\\STM32CubeIDE_1.16.1\\STM32CubeIDE\\stm32cubeidec.exe',
    ]);
  });

  it('probes the version without creating or locking a workspace', () => {
    const args = STM32CUBEIDE_HEADLESS.versionArgs;
    expect(args.slice(args.indexOf('-data'), args.indexOf('-data') + 2)).toEqual([
      '-data',
      '@none',
    ]);
    expect(args).not.toContain('-build');
    expect(args).not.toContain('-import');
  });
});

describe('the process lister', () => {
  it('is tasklist from SystemRoot on Windows and ps elsewhere', () => {
    const w = buildOsInfo('win32', { env: { SystemRoot: 'D:\\Windows' } });
    expect(PROCESS_LISTER.candidates(w)).toEqual(['D:\\Windows\\System32\\tasklist.exe']);
    expect(PROCESS_LISTER.candidates(buildOsInfo('darwin'))).toEqual(['/bin/ps', '/usr/bin/ps']);
  });
});

describe('other platforms', () => {
  it('looks in both documented macOS bundle layouts, Apple silicon first', () => {
    expect(STM32_PROGRAMMER_CLI.candidates(buildOsInfo('darwin'))).toEqual([
      '/Applications/STMicroelectronics/STM32Cube/STM32CubeProgrammer/STM32CubeProgrammer.app/Contents/Resources/bin/STM32_Programmer_CLI',
      '/Applications/STMicroelectronics/STM32Cube/STM32CubeProgrammer/STM32CubeProgrammer.app/Contents/MacOs/bin/STM32_Programmer_CLI',
    ]);
  });

  it('looks in both /Applications and ~/Applications for macOS STM32CubeIDE', () => {
    const darwin = buildOsInfo('darwin', { homeDir: '/Users/alice' });
    expect(STM32CUBEIDE_HEADLESS.candidates(darwin)).toEqual([
      '/Applications/STM32CubeIDE.app/Contents/Eclipse/stm32cubeide',
      '/Users/alice/Applications/STM32CubeIDE.app/Contents/Eclipse/stm32cubeide',
    ]);
  });

  it('looks in both /Applications and ~/Applications for bundled macOS CubeProgrammer', () => {
    const darwin = buildOsInfo('darwin', { homeDir: '/Users/alice' });
    const locations = STM32_PROGRAMMER_CLI.versionedCandidates?.(darwin) ?? [];
    expect(locations.map((loc) => [loc.root, loc.prefix])).toEqual([
      [
        '/Applications/STM32CubeIDE.app/Contents/Eclipse/plugins',
        'com.st.stm32cube.ide.mcu.externaltools.cubeprogrammer.macos64_',
      ],
      [
        '/Applications/STM32CubeIDE.app/Contents/Eclipse/plugins',
        'com.st.stm32cube.ide.mcu.externaltools.cubeprogrammer.macosaarch64_',
      ],
      [
        '/Users/alice/Applications/STM32CubeIDE.app/Contents/Eclipse/plugins',
        'com.st.stm32cube.ide.mcu.externaltools.cubeprogrammer.macos64_',
      ],
      [
        '/Users/alice/Applications/STM32CubeIDE.app/Contents/Eclipse/plugins',
        'com.st.stm32cube.ide.mcu.externaltools.cubeprogrammer.macosaarch64_',
      ],
    ]);
  });

  it('covers a user install, a root install and distribution packaging on Linux', () => {
    const linux = buildOsInfo('linux', { homeDir: '/home/alice' });
    const found = STM32_PROGRAMMER_CLI.candidates(linux);
    expect(found[0]).toBe(
      '/home/alice/STMicroelectronics/STM32Cube/STM32CubeProgrammer/bin/STM32_Programmer_CLI',
    );
    expect(found).toContain(
      '/usr/local/STMicroelectronics/STM32Cube/STM32CubeProgrammer/bin/STM32_Programmer_CLI',
    );
    expect(found).toContain('/opt/stm32cubeprog/bin/STM32_Programmer_CLI');
    expect(found).toContain(
      '/home/alice/STMicroelectronics/STM32Cube/STM32CubeProgrammer/bin/STM32_Programmer.sh',
    );
  });
});
