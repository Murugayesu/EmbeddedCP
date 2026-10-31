/**
 * Finding Arduino IDE 2.x without starting it.
 *
 * The IDE is an Electron application: running its executable with any flag,
 * `--version` included, opens a window on the user's desktop. So the usual
 * version probe is replaced by reading `resources/app/package.json` beside the
 * executable, which names the application (`arduino-ide`) and its version.
 * A candidate whose package.json is missing or names another application is
 * refused, which keeps a stray `Arduino IDE.exe` (an old 1.x install, a
 * different Electron app) from being launched.
 *
 * Verified on Windows 11 with IDE 2.3.10 (machine-wide, `C:\Program Files`)
 * and 2.3.6 (per-user, `%LOCALAPPDATA%\Programs`) installed side by side. The
 * macOS bundle layout and everything on Linux are taken from the IDE's packaging,
 * not seen on a test machine [R].
 *
 * Linux is the awkward one: Arduino ships a zip, unpacked wherever the user likes,
 * and an AppImage, which is one file with no `resources/` beside it. The zip is
 * looked for where people and the AUR package put it. An AppImage is recognised
 * by its release name in the folders such a download usually lands in, and its
 * version comes from that name, because reading the real one would mean running it.
 */

import fs from 'node:fs/promises';
import type { OsInfo } from '../../../core/os/platform.js';
import type { ToolSpec } from '../../../core/toolchain/locator.js';
import { compareVersionDesc } from '../../../core/toolchain/versioned.js';

export const ARDUINO_IDE_ID = 'arduino-ide';
const PACKAGE_NAME = 'arduino-ide';

/** `arduino-ide_2.3.6_Linux_64bit.AppImage`, as Arduino names its releases. */
const APPIMAGE_NAME = /^arduino[-_ ]ide[-_ ]v?(\d+\.\d+\.\d+)[^/]*\.appimage$/i;

/** Executables, most likely first. A Linux AppImage has no fixed path; see `linuxAppImages`. */
export function arduinoIdeCandidates(os: OsInfo): string[] {
  const j = (...parts: string[]) => os.path.join(...parts);
  if (os.platform === 'win32') {
    const localAppData = os.env.LOCALAPPDATA ?? j(os.homeDir, 'AppData', 'Local');
    const programFiles = os.env.ProgramFiles ?? 'C:\\Program Files';
    return [
      j(programFiles, 'Arduino IDE', 'Arduino IDE.exe'),
      j(localAppData, 'Programs', 'Arduino IDE', 'Arduino IDE.exe'),
    ];
  }
  if (os.platform === 'darwin') {
    return ['/Applications', j(os.homeDir, 'Applications')].map((root) =>
      j(root, 'Arduino IDE.app', 'Contents', 'MacOS', 'Arduino IDE'),
    );
  }
  return [
    '/opt/arduino-ide/arduino-ide',
    '/usr/lib/arduino-ide/arduino-ide',
    j(os.homeDir, '.local', 'share', 'arduino-ide', 'arduino-ide'),
    j(os.homeDir, 'arduino-ide', 'arduino-ide'),
    j(os.homeDir, 'Applications', 'arduino-ide', 'arduino-ide'),
  ];
}

/** AppImages by release name, in the folders a downloaded one tends to live in. */
async function linuxAppImages(os: OsInfo): Promise<string[]> {
  const folders = ['Applications', 'Downloads', 'bin', os.path.join('.local', 'bin')];
  const found: string[] = [];
  for (const folder of [...folders.map((f) => os.path.join(os.homeDir, f)), '/opt']) {
    const entries = await fs.readdir(folder).catch(() => [] as string[]);
    for (const entry of entries) {
      if (APPIMAGE_NAME.test(entry)) found.push(os.path.join(folder, entry));
    }
  }
  return found;
}

/** `<install>/resources/app/package.json`, or the bundle's equivalent on macOS. */
export function idePackageJsonPath(executable: string, os: OsInfo): string {
  const dir = os.path.dirname(executable);
  if (os.platform === 'darwin') {
    // .../Arduino IDE.app/Contents/MacOS/Arduino IDE -> .../Contents/Resources/app
    return os.path.join(os.path.dirname(dir), 'Resources', 'app', 'package.json');
  }
  return os.path.join(dir, 'resources', 'app', 'package.json');
}

/** Rejects unless the package.json beside `executable` is the Arduino IDE's. */
export async function readIdeVersion(executable: string, os: OsInfo): Promise<string | undefined> {
  const appImage = APPIMAGE_NAME.exec(os.path.basename(executable));
  if (appImage) return appImage[1];

  const file = idePackageJsonPath(executable, os);
  let text: string;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch {
    throw new Error(`no ${file}; not an Arduino IDE 2.x install`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`${file} is not valid JSON`);
  }
  const pkg = (typeof parsed === 'object' && parsed !== null ? parsed : {}) as {
    name?: unknown;
    version?: unknown;
  };
  if (pkg.name !== PACKAGE_NAME) {
    throw new Error(`${file} names "${String(pkg.name)}", not ${PACKAGE_NAME}`);
  }
  return typeof pkg.version === 'string' ? pkg.version : undefined;
}

export interface IdeInstall {
  path: string;
  version?: string;
}

/**
 * Every install found at the well-known locations, read but not resolved for
 * execution. Used to report side-by-side installs and to decide which one a
 * launch should prefer.
 */
export async function listIdeInstalls(os: OsInfo): Promise<IdeInstall[]> {
  const found: IdeInstall[] = [];
  const appImages = os.platform === 'linux' ? await linuxAppImages(os) : [];
  for (const candidate of [...arduinoIdeCandidates(os), ...appImages]) {
    try {
      await fs.access(candidate);
      const version = await readIdeVersion(candidate, os);
      found.push(version === undefined ? { path: candidate } : { path: candidate, version });
    } catch {
      // Absent or not the Arduino IDE.
    }
  }
  return found;
}

/**
 * Orders installs so a launch reaches the copy the user is already running.
 *
 * Two installs share one Electron user-data directory, so a second launch is
 * normally handed to whichever instance is running; preferring the running
 * version avoids depending on that. Otherwise the newest wins.
 */
export function preferredInstallOrder(
  installs: readonly IdeInstall[],
  runningVersions: readonly string[] = [],
): string[] {
  const rank = (i: IdeInstall) =>
    i.version !== undefined && runningVersions.includes(i.version) ? 0 : 1;
  return [...installs]
    .sort((a, b) => rank(a) - rank(b) || compareVersionDesc(a.version ?? '', b.version ?? ''))
    .map((i) => i.path);
}

/**
 * The locator spec. `preferred` paths are tried first, so a caller that has
 * read every install can steer which one is resolved; the locator still checks
 * each candidate itself before it mints an executable.
 */
export function arduinoIdeSpec(os: OsInfo, preferred: readonly string[] = []): ToolSpec {
  return {
    id: ARDUINO_IDE_ID,
    // Not searched on PATH: the installers never put the IDE there, and a PATH
    // scan for "Arduino IDE" would only add attempts to the doctor's trace.
    binaryNames: [],
    overrideEnv: 'ARDUINO_IDE_PATH',
    candidates: (o) => {
      const all = arduinoIdeCandidates(o);
      return [...preferred, ...all.filter((c) => !preferred.includes(c))];
    },
    versionArgs: [],
    parseVersion: () => undefined,
    probeVersion: (candidate) => readIdeVersion(candidate, os),
  };
}
