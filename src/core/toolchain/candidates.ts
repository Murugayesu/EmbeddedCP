/**
 * Where each toolchain actually installs itself.
 *
 * These lists exist because PATH is not enough. Claude Desktop starts this
 * server from the GUI session, so a Homebrew path exported in a shell profile
 * is invisible. Every entry below is a place a real installer puts a real
 * binary, ordered so the most likely and most current wins.
 */

import type { OsInfo } from '../os/platform.js';
import type { ToolSpec } from './locator.js';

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

export const OPENOCD: ToolSpec = {
  id: 'openocd',
  binaryNames: ['openocd'],
  overrideEnv: 'OPENOCD_PATH',
  candidates: openocdCandidates,
  versionArgs: ['--version'],
  // openocd writes its banner to stderr and does not always exit zero.
  acceptNonZeroVersionExit: true,
  parseVersion(stdout, stderr) {
    return /Open On-Chip Debugger\s+v?(\d+\.\d+\.\d+[^\s(]*)/.exec(`${stderr}\n${stdout}`)?.[1];
  },
};

function esptoolCandidates(os: OsInfo): string[] {
  const j = (...parts: string[]) => os.path.join(...parts);
  const home = os.homeDir;
  const arduino15 =
    os.platform === 'win32'
      ? j(os.env.LOCALAPPDATA ?? j(home, 'AppData', 'Local'), 'Arduino15')
      : os.platform === 'darwin'
        ? j(home, 'Library', 'Arduino15')
        : j(home, '.arduino15');
  return [
    j(home, '.local', 'bin', exe(os, 'esptool')),
    '/opt/homebrew/bin/esptool',
    '/usr/local/bin/esptool',
    // Bundled with the Arduino ESP32 core; version-specific directories are
    // expanded by the adapter at discovery time.
    j(arduino15, 'packages', 'esp32', 'tools', 'esptool_py'),
  ];
}

export const ESPTOOL: ToolSpec = {
  id: 'esptool',
  binaryNames: ['esptool', 'esptool.py'],
  overrideEnv: 'ESPTOOL_PATH',
  candidates: esptoolCandidates,
  versionArgs: ['version'],
  parseVersion(stdout, stderr) {
    return /esptool(?:\.py)?\s+v?(\d+\.\d+(?:\.\d+)?)/.exec(`${stdout}\n${stderr}`)?.[1];
  },
};

/** Every tool the core doctor knows how to look for. */
export const ALL_TOOL_SPECS: ToolSpec[] = [ARDUINO_CLI, ESPTOOL, OPENOCD];
