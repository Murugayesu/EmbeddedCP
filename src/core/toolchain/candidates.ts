/**
 * Where each toolchain actually installs itself.
 *
 * These lists exist because PATH is not enough. Claude Desktop starts this
 * server from the GUI session, so a Homebrew path exported in a shell profile
 * is invisible. Every entry below is a place a real installer puts a real
 * binary, ordered so the most likely and most current wins.
 */

import type { OsInfo } from '../os/platform.js';
import {
  arduinoDataDirs,
  espIdfPythonEnvDirs,
  espIdfToolsDirs,
  venvScriptsDir,
} from './install-roots.js';
import type { ToolSpec } from './locator.js';
import type { VersionedLocation } from './versioned.js';
import { versionDir } from './versioned.js';

const exe = (os: OsInfo, name: string) => (os.platform === 'win32' ? `${name}.exe` : name);

/** Paths that only exist on one platform are skipped by the executable check. */
function arduinoCliCandidates(os: OsInfo): string[] {
  const j = (...parts: string[]) => os.path.join(...parts);
  const home = os.homeDir;

  if (os.platform === 'win32') {
    const localAppData = os.env.LOCALAPPDATA ?? j(home, 'AppData', 'Local');
    const programFiles = os.env.ProgramFiles ?? 'C:\\Program Files';
    return [
      // The Arduino IDE 2.x bundle: present whenever the IDE is installed.
      j(
        localAppData,
        'Programs',
        'Arduino IDE',
        'resources',
        'app',
        'lib',
        'backend',
        'resources',
        'arduino-cli.exe',
      ),
      j(
        programFiles,
        'Arduino IDE',
        'resources',
        'app',
        'lib',
        'backend',
        'resources',
        'arduino-cli.exe',
      ),
      j(programFiles, 'Arduino CLI', 'arduino-cli.exe'),
      j(localAppData, 'Microsoft', 'WinGet', 'Links', 'arduino-cli.exe'),
      j(home, 'scoop', 'shims', 'arduino-cli.exe'),
      'C:\\ProgramData\\chocolatey\\bin\\arduino-cli.exe',
    ];
  }

  const candidates = [
    // Homebrew, Apple silicon then Intel.
    '/opt/homebrew/bin/arduino-cli',
    '/usr/local/bin/arduino-cli',
    j(home, '.local', 'bin', 'arduino-cli'),
    j(home, 'bin', 'arduino-cli'),
  ];

  if (os.platform === 'darwin') {
    // The IDE bundle. Case matters on a case-sensitive volume, so both
    // spellings seen in the wild are listed.
    for (const root of ['/Applications', j(home, 'Applications')]) {
      candidates.push(
        j(
          root,
          'Arduino IDE.app',
          'Contents',
          'Resources',
          'app',
          'lib',
          'backend',
          'resources',
          'arduino-cli',
        ),
        j(
          root,
          'Arduino IDE.app',
          'Contents',
          'resources',
          'app',
          'lib',
          'backend',
          'resources',
          'arduino-cli',
        ),
      );
    }
  }
  return candidates;
}

export const ARDUINO_CLI: ToolSpec = {
  id: 'arduino-cli',
  binaryNames: ['arduino-cli'],
  overrideEnv: 'ARDUINO_CLI_PATH',
  candidates: arduinoCliCandidates,
  versionArgs: ['version', '--json'],
  parseVersion(stdout) {
    // 1.x prints JSON; older builds printed a single human-readable line.
    try {
      const parsed = JSON.parse(stdout) as { VersionString?: string; version?: string };
      return parsed.VersionString ?? parsed.version;
    } catch {
      return /(\d+\.\d+\.\d+)/.exec(stdout)?.[1];
    }
  },
};

function openocdCandidates(os: OsInfo): string[] {
  const j = (...parts: string[]) => os.path.join(...parts);
  const home = os.homeDir;
  if (os.platform === 'win32') {
    const appData = os.env.APPDATA ?? j(home, 'AppData', 'Roaming');
    return [
      j(appData, 'xPacks', '@xpack-dev-tools', 'openocd', 'bin', 'openocd.exe'),
      j(home, 'scoop', 'apps', 'openocd', 'current', 'bin', 'openocd.exe'),
      'C:\\msys64\\mingw64\\bin\\openocd.exe',
    ];
  }
  return [
    '/opt/homebrew/bin/openocd',
    '/usr/local/bin/openocd',
    j(home, '.local', 'xPacks', '@xpack-dev-tools', 'openocd', 'bin', 'openocd'),
    j(home, '.platformio', 'packages', 'tool-openocd', 'bin', 'openocd'),
  ];
}

/**
 * Builds that track upstream come first. ST's fork is last because it is
 * tuned for ST probes and targets and would be a surprising default for an
 * ESP32 or RP2040 user.
 */
function openocdVersionedCandidates(os: OsInfo): VersionedLocation[] {
  const j = (...parts: string[]) => os.path.join(...parts);
  const openocd = exe(os, 'openocd');
  const home = os.homeDir;

  // xpm installs globally per version; layout taken from the xPack
  // documentation, not yet seen on a test machine.
  const xpacks =
    os.platform === 'win32'
      ? j(os.env.APPDATA ?? j(home, 'AppData', 'Roaming'), 'xPacks')
      : os.platform === 'darwin'
        ? j(home, 'Library', 'xPacks')
        : j(home, '.local', 'xPacks');

  const locations: VersionedLocation[] = [
    {
      root: j(xpacks, '@xpack-dev-tools', 'openocd'),
      subdir: ['.content', 'bin'],
      binaryNames: [openocd],
    },
    // Verified: C:\Espressif\tools\openocd-esp32\v0.12.0-esp32-20260424\openocd-esp32\bin
    ...espIdfToolsDirs(os).map((tools) => ({
      root: j(tools, 'openocd-esp32'),
      subdir: ['openocd-esp32', 'bin'],
      binaryNames: [openocd],
    })),
    // Verified: Arduino15\packages\esp32\tools\openocd-esp32\v0.12.0-esp32-20250422\bin
    ...arduinoDataDirs(os).map((data) => ({
      root: j(data, 'packages', 'esp32', 'tools', 'openocd-esp32'),
      subdir: ['bin'],
      binaryNames: [openocd],
    })),
  ];

  if (os.platform === 'win32') {
    // Verified: C:\ST\STM32CubeIDE_1.19.0\STM32CubeIDE\plugins\
    //   com.st.stm32cube.ide.mcu.externaltools.openocd.win32_2.4.200.202505051030\tools\bin
    // The plugin's `.jar` sibling shares most of that name, which is why the
    // prefix carries the `.win32_` platform tag.
    locations.push({
      root: 'C:\\ST',
      prefix: 'STM32CubeIDE_',
      subdir: [
        'STM32CubeIDE',
        'plugins',
        versionDir('com.st.stm32cube.ide.mcu.externaltools.openocd.win32_'),
        'tools',
        'bin',
      ],
      binaryNames: [openocd],
    });
  }
  return locations;
}

export const OPENOCD: ToolSpec = {
  id: 'openocd',
  binaryNames: ['openocd'],
  overrideEnv: 'OPENOCD_PATH',
  candidates: openocdCandidates,
  versionedCandidates: openocdVersionedCandidates,
  versionArgs: ['--version'],
  // openocd writes its banner to stderr and does not always exit zero.
  acceptNonZeroVersionExit: true,
  parseVersion(stdout, stderr) {
    return /Open On-Chip Debugger\s+v?(\d+\.\d+\.\d+[^\s(]*)/.exec(`${stderr}\n${stdout}`)?.[1];
  },
};

function esptoolCandidates(os: OsInfo): string[] {
  const home = os.homeDir;
  return [
    os.path.join(home, '.local', 'bin', exe(os, 'esptool')),
    '/opt/homebrew/bin/esptool',
    '/usr/local/bin/esptool',
  ];
}

/**
 * The Arduino copy comes first: it is a self-contained executable, whereas an
 * ESP-IDF console script runs only while its venv's interpreter is intact.
 */
function esptoolVersionedCandidates(os: OsInfo): VersionedLocation[] {
  const j = (...parts: string[]) => os.path.join(...parts);
  // esptool 5 installs `esptool`; 4.x and earlier installed `esptool.py`.
  const names = os.platform === 'win32' ? ['esptool.exe'] : ['esptool', 'esptool.py'];
  const scripts = venvScriptsDir(os);
  return [
    // Verified: Arduino15\packages\esp32\tools\esptool_py\5.0.0\esptool.exe
    // (ESP32 core 3.3.0 bundles esptool 5.0.0, not 4.x).
    ...arduinoDataDirs(os).map((data) => ({
      root: j(data, 'packages', 'esp32', 'tools', 'esptool_py'),
      binaryNames: names,
    })),
    // Verified (EIM): C:\Espressif\tools\python\v5.5.5\venv\Scripts\esptool.exe
    ...espIdfToolsDirs(os).map((tools) => ({
      root: j(tools, 'python'),
      subdir: ['venv', scripts],
      binaryNames: names,
    })),
    // Classic idf_tools.py: python_env\idf5.3_py3.11_env\Scripts\esptool.exe
    ...espIdfPythonEnvDirs(os).map((envs) => ({
      root: envs,
      prefix: 'idf',
      subdir: [scripts],
      binaryNames: names,
    })),
  ];
}

export const ESPTOOL: ToolSpec = {
  id: 'esptool',
  binaryNames: ['esptool', 'esptool.py'],
  overrideEnv: 'ESPTOOL_PATH',
  candidates: esptoolCandidates,
  versionedCandidates: esptoolVersionedCandidates,
  versionArgs: ['version'],
  parseVersion(stdout, stderr) {
    return /esptool(?:\.py)?\s+v?(\d+\.\d+(?:\.\d+)?)/.exec(`${stdout}\n${stderr}`)?.[1];
  },
};

/** Every tool the core doctor knows how to look for. */
export const ALL_TOOL_SPECS: ToolSpec[] = [ARDUINO_CLI, ESPTOOL, OPENOCD];
