/**
 * Where picotool installs itself.
 *
 * picotool is optional in this adapter: every mounted UF2 volume can be flashed
 * without it. It adds `.elf` and `.bin` loading and a reboot that needs no serial
 * port. Most people have it only as a by-product of something else, usually the
 * Pico SDK VS Code extension or the Arduino-Pico core, and neither puts it on PATH,
 * so those stores are searched directly.
 *
 * [R] Every path below comes from source or documentation, and picotool itself has
 * never been run by this project. The VS Code layout is from `buildPicotoolPath` in
 * raspberrypi/pico-vscode, the Arduino one from `runtime.tools.pqt-picotool.path` in
 * Arduino-Pico's platform.txt, and the installer one from the old Pico SDK setup.
 */

import type { OsInfo } from '../../core/os/platform.js';
import { arduinoDataDirs } from '../../core/toolchain/install-roots.js';
import type { ToolSpec, VersionedLocation } from '../../core/toolchain/locator.js';

const exe = (os: OsInfo, name: string) => (os.platform === 'win32' ? `${name}.exe` : name);

function picotoolCandidates(os: OsInfo): string[] {
  const j = (...parts: string[]) => os.path.join(...parts);
  const binary = exe(os, 'picotool');
  const platformio = j(
    os.homeDir,
    '.platformio',
    'packages',
    'tool-picotool-rp2040-earlephilhower',
    binary,
  );
  if (os.platform === 'win32') return [platformio];
  return [
    '/opt/homebrew/bin/picotool',
    '/usr/local/bin/picotool',
    '/usr/bin/picotool',
    j(os.homeDir, '.local', 'bin', 'picotool'),
    platformio,
  ];
}

function picotoolVersioned(os: OsInfo): VersionedLocation[] {
  const j = (...parts: string[]) => os.path.join(...parts);
  const binary = exe(os, 'picotool');
  const sdkRoot = j(os.homeDir, '.pico-sdk', 'picotool');
  const locations: VersionedLocation[] = [
    // The archive unpacks into a `picotool` folder; both forms are searched
    // because the extension's own helper names only the version directory.
    { root: sdkRoot, subdir: ['picotool'], binaryNames: [binary] },
    { root: sdkRoot, binaryNames: [binary] },
    ...arduinoDataDirs(os).map((data) => ({
      root: j(data, 'packages', 'rp2040', 'tools', 'pqt-picotool'),
      binaryNames: [binary],
    })),
  ];
  if (os.platform === 'win32') {
    const programFiles = os.env.ProgramFiles ?? 'C:\\Program Files';
    locations.push({
      root: j(programFiles, 'Raspberry Pi'),
      prefix: 'Pico SDK v',
      subdir: ['picotool'],
      binaryNames: [binary],
    });
  }
  return locations;
}

export const PICOTOOL: ToolSpec = {
  // Matches the `toolPaths` config key, so a configured path reaches the locator.
  id: 'picotool',
  binaryNames: ['picotool'],
  overrideEnv: 'PICOTOOL_PATH',
  candidates: picotoolCandidates,
  versionedCandidates: picotoolVersioned,
  versionArgs: ['version'],
  parseVersion: parsePicotoolVersion,
};

/**
 * [R] From `version_command::execute`: `picotool v2.3.1 (Windows, GNU-13.2.0)`.
 * The suffix survives because release builds are tagged like `2.2.0-a4`.
 */
export function parsePicotoolVersion(stdout: string, stderr = ''): string | undefined {
  return /picotool v(\d+\.\d+\.\d+\S*)/.exec(`${stdout}\n${stderr}`)?.[1];
}
