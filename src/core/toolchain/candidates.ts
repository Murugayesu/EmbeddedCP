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
  pythonFrameworkBinDirs,
  unixBinDirs,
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

  const candidates = unixBinDirs(os).map((dir) => j(dir, 'arduino-cli'));

  if (os.platform === 'linux') {
    const bundled = ['resources', 'app', 'lib', 'backend', 'resources', 'arduino-cli'];
    candidates.push(
      // The IDE's bundled copy. An AppImage only mounts under a random
      // `/tmp/.mount_*` name while it runs, so the stable places are where people
      // keep it unpacked, and the Flathub layout. All [R]; versioned zips are in
      // `arduinoCliVersionedCandidates`.
      j('/opt', 'arduino-ide', ...bundled),
      j(home, 'squashfs-root', ...bundled),
      j(home, 'Applications', 'squashfs-root', ...bundled),
      j(FLATPAK_SYSTEM_APPS, ARDUINO_FLATPAK, ...FLATPAK_IDE, ...bundled),
      j(home, '.local', 'share', 'flatpak', 'app', ARDUINO_FLATPAK, ...FLATPAK_IDE, ...bundled),
    );
  }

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

const FLATPAK_SYSTEM_APPS = '/var/lib/flatpak/app';
const ARDUINO_FLATPAK = 'cc.arduino.IDE2';
const FLATPAK_IDE = ['current', 'active', 'files', 'Arduino-IDE'];

/** The Linux zip unpacks to `arduino-ide_<version>_Linux_64bit`, wherever it was put. [R] */
function arduinoCliVersionedCandidates(os: OsInfo): VersionedLocation[] {
  if (os.platform !== 'linux') return [];
  const j = (...parts: string[]) => os.path.join(...parts);
  return [os.homeDir, j(os.homeDir, 'Applications'), j(os.homeDir, 'Downloads'), '/opt'].map(
    (root) => ({
      root,
      prefix: 'arduino-ide_',
      subdir: ['resources', 'app', 'lib', 'backend', 'resources'],
      binaryNames: ['arduino-cli'],
    }),
  );
}

export const ARDUINO_CLI: ToolSpec = {
  id: 'arduino-cli',
  binaryNames: ['arduino-cli'],
  overrideEnv: 'ARDUINO_CLI_PATH',
  candidates: arduinoCliCandidates,
  versionedCandidates: arduinoCliVersionedCandidates,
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
    ...unixBinDirs(os).map((dir) => j(dir, 'openocd')),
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
    // Seen on a Mac by listing, not by running it: the same
    // `openocd-esp32/v0.12.0-esp32-20240821/bin/openocd` shape under ~/Library/Arduino15.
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
  // Same plugin scheme as Windows, with the platform tag changed. [R]
  if (os.platform === 'linux') {
    locations.push({
      root: '/opt/st',
      prefix: 'stm32cubeide_',
      subdir: [
        'plugins',
        versionDir('com.st.stm32cube.ide.mcu.externaltools.openocd.linux64_'),
        'tools',
        'bin',
      ],
      binaryNames: [openocd],
    });
  }
  if (os.platform === 'darwin') {
    // [R] Two tags, because ST ships separate Intel and Apple-silicon plugins; the
    // programmer spec in the STM32 adapter already lists both.
    for (const tag of ['macosaarch64_', 'macos64_']) {
      locations.push({
        root: '/Applications/STM32CubeIDE.app/Contents/Eclipse/plugins',
        prefix: `com.st.stm32cube.ide.mcu.externaltools.openocd.${tag}`,
        subdir: ['tools', 'bin'],
        binaryNames: [openocd],
      });
    }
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
  if (os.platform === 'win32') return [os.path.join(os.homeDir, '.local', 'bin', 'esptool.exe')];
  // esptool 5 installs `esptool`; distribution packages of 4.x also keep the
  // `.py` name, which is the only one some of them install. [R]
  return [...unixBinDirs(os), ...pythonFrameworkBinDirs(os)].flatMap((dir) => [
    os.path.join(dir, 'esptool'),
    os.path.join(dir, 'esptool.py'),
  ]);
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
  // `pip install --user` on a framework Python: ~/Library/Python/3.11/bin. The
  // directory ~/Library/Python/3.13/bin was seen on a Mac, holding pip-installed
  // scripts but no esptool, so that esptool lands there is still [R].
  const macUserPython: VersionedLocation[] =
    os.platform === 'darwin'
      ? [{ root: j(os.homeDir, 'Library', 'Python'), subdir: ['bin'], binaryNames: names }]
      : [];
  return [
    ...macUserPython,
    // Verified: Arduino15\packages\esp32\tools\esptool_py\5.0.0\esptool.exe
    // (ESP32 core 3.3.0 bundles esptool 5.0.0, not 4.x).
    // Seen on a Mac by listing: esptool_py/4.5.1/esptool and esptool_py/4.6/esptool,
    // executable files directly under the version directory (not run).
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
