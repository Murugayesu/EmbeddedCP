/**
 * Where the STM32 tools install themselves, as locator specs.
 *
 * Three binaries matter. STM32_Programmer_CLI does every device operation; the
 * standalone STM32CubeProgrammer install is preferred over the copy bundled in
 * STM32CubeIDE, because the IDE's copy lags behind (verified on one machine:
 * standalone 2.22.0 beside an IDE-bundled 2.20.0). `stm32cubeidec` is the
 * console launcher of STM32CubeIDE, used only for headless builds. A process
 * lister is used to name whatever is holding an ST-Link when the probe is busy.
 *
 * OpenOCD is deliberately not used. The core OPENOCD spec finds ESP-IDF's fork
 * first, which has no STM32 targets worth trusting, and driving OpenOCD well
 * needs a per-family target script the CLI here works out for itself.
 */

import type { OsInfo } from '../../core/os/platform.js';
import type { ToolSpec, VersionedLocation } from '../../core/toolchain/locator.js';
import { versionDir } from '../../core/toolchain/locator.js';

const CLI_NAME = 'STM32_Programmer_CLI';

function programFiles(os: OsInfo): string[] {
  return [
    os.env.ProgramFiles ?? 'C:\\Program Files',
    os.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)',
  ];
}

function programmerCandidates(os: OsInfo): string[] {
  const j = (...parts: string[]) => os.path.join(...parts);
  if (os.platform === 'win32') {
    // Verified: C:\Program Files\STMicroelectronics\STM32Cube\STM32CubeProgrammer\bin
    return programFiles(os).map((pf) =>
      j(pf, 'STMicroelectronics', 'STM32Cube', 'STM32CubeProgrammer', 'bin', `${CLI_NAME}.exe`),
    );
  }
  if (os.platform === 'darwin') {
    // [R] From ST's installer documentation (UM2237); `MacOs` is spelled that way there.
    return [
      j(
        '/Applications',
        'STMicroelectronics',
        'STM32Cube',
        'STM32CubeProgrammer',
        'STM32CubeProgrammer.app',
        'Contents',
        'MacOs',
        'bin',
        CLI_NAME,
      ),
    ];
  }
  // [R] The Linux installer's default, under the user's home directory.
  return [
    j(os.homeDir, 'STMicroelectronics', 'STM32Cube', 'STM32CubeProgrammer', 'bin', CLI_NAME),
    j('/usr/local', 'STMicroelectronics', 'STM32Cube', 'STM32CubeProgrammer', 'bin', CLI_NAME),
  ];
}

/** STM32CubeIDE installs side by side as `STM32CubeIDE_<version>`. */
function cubeIdeRoots(os: OsInfo): string[] {
  if (os.platform === 'win32') return ['C:\\ST'];
  if (os.platform === 'linux') return ['/opt/st'];
  return [];
}

function programmerVersioned(os: OsInfo): VersionedLocation[] {
  if (os.platform === 'win32') {
    // Verified: C:\ST\STM32CubeIDE_1.19.0\STM32CubeIDE\plugins\
    //   com.st.stm32cube.ide.mcu.externaltools.cubeprogrammer.win32_2.2.200.202503041107\tools\bin
    // The `.win32_` tag keeps the sibling `.jar` of the same name out.
    return cubeIdeRoots(os).map((root) => ({
      root,
      prefix: 'STM32CubeIDE_',
      subdir: [
        'STM32CubeIDE',
        'plugins',
        versionDir('com.st.stm32cube.ide.mcu.externaltools.cubeprogrammer.win32_'),
        'tools',
        'bin',
      ],
      binaryNames: [`${CLI_NAME}.exe`],
    }));
  }
  if (os.platform === 'linux') {
    // [R] Layout inferred from the Windows install; not seen on Linux.
    return cubeIdeRoots(os).map((root) => ({
      root,
      prefix: 'stm32cubeide_',
      subdir: [
        'plugins',
        versionDir('com.st.stm32cube.ide.mcu.externaltools.cubeprogrammer.linux64_'),
        'tools',
        'bin',
      ],
      binaryNames: [CLI_NAME],
    }));
  }
  return [];
}

export const STM32_PROGRAMMER_CLI: ToolSpec = {
  // Matches the `toolPaths` config key, so a configured path reaches the locator.
  id: 'stm32-programmer-cli',
  binaryNames: [CLI_NAME],
  overrideEnv: 'STM32_PROGRAMMER_CLI_PATH',
  candidates: programmerCandidates,
  versionedCandidates: programmerVersioned,
  versionArgs: ['--version'],
  parseVersion: parseProgrammerVersion,
};

/** Verified against 2.22.0: `STM32CubeProgrammer version: 2.22.0 ` on stdout. */
export function parseProgrammerVersion(stdout: string, stderr = ''): string | undefined {
  const text = `${stdout}\n${stderr}`;
  return (
    /STM32CubeProgrammer version:\s*(\d+\.\d+\.\d+)/.exec(text)?.[1] ??
    /STM32CubeProgrammer v(\d+\.\d+\.\d+)/.exec(text)?.[1]
  );
}

function cubeIdeCandidates(os: OsInfo): string[] {
  if (os.platform === 'darwin') {
    // [R] ST's headless-build instructions for macOS name this binary.
    return ['/Applications/STM32CubeIDE.app/Contents/Eclipse/stm32cubeide'];
  }
  return [];
}

function cubeIdeVersioned(os: OsInfo): VersionedLocation[] {
  if (os.platform === 'win32') {
    // Verified: C:\ST\STM32CubeIDE_1.19.0\STM32CubeIDE\stm32cubeidec.exe. The
    // `c` variant is the console launcher; the GUI one returns before the build.
    return cubeIdeRoots(os).map((root) => ({
      root,
      prefix: 'STM32CubeIDE_',
      subdir: ['STM32CubeIDE'],
      binaryNames: ['stm32cubeidec.exe'],
    }));
  }
  if (os.platform === 'linux') {
    // [R] Not seen on Linux.
    return cubeIdeRoots(os).map((root) => ({
      root,
      prefix: 'stm32cubeide_',
      binaryNames: ['stm32cubeide'],
    }));
  }
  return [];
}

export const STM32CUBEIDE_HEADLESS: ToolSpec = {
  id: 'stm32cubeide',
  binaryNames: ['stm32cubeidec'],
  overrideEnv: 'STM32CUBEIDE_PATH',
  candidates: cubeIdeCandidates,
  versionedCandidates: cubeIdeVersioned,
  // Verified on 1.19.0: prints the headless usage in under two seconds and
  // exits 0. `-data @none` keeps it from creating or locking a workspace.
  versionArgs: [
    '--launcher.suppressErrors',
    '-nosplash',
    '-application',
    'org.eclipse.cdt.managedbuilder.core.headlessbuild',
    '-data',
    '@none',
    '-help',
  ],
  versionTimeoutMs: 60_000,
  parseVersion: parseCubeIdeVersion,
};

/** The launcher prints no version; its own path in the usage line carries it. */
export function parseCubeIdeVersion(stdout: string, stderr = ''): string | undefined {
  return /STM32CubeIDE_(\d+\.\d+\.\d+)/i.exec(`${stdout}\n${stderr}`)?.[1];
}

/**
 * Lists running processes, to name the program holding a busy ST-Link.
 *
 * Kept out of the adapter's published `toolSpecs`: it is part of Windows or
 * POSIX, not a toolchain anyone installs, and listing it in the doctor would
 * only add noise.
 */
export const PROCESS_LISTER: ToolSpec = {
  id: 'stm32-process-lister',
  binaryNames: [],
  candidates: (os) =>
    os.platform === 'win32'
      ? [os.path.join(os.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tasklist.exe')]
      : ['/bin/ps', '/usr/bin/ps'],
  versionArgs: [],
  parseVersion: () => undefined,
  // tasklist and ps both exit 0 when run bare; anything else means unusable.
  versionTimeoutMs: 10_000,
};
