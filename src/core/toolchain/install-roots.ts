/**
 * Where the package managers that bundle embedded tools keep their data.
 *
 * Several tools are found not at a path of their own but inside another
 * product's tool store: the Arduino board manager, ESP-IDF's tool installer.
 * Each store can be relocated by an environment variable, and ESP-IDF has two
 * installers with different layouts, so the roots are worked out here once and
 * shared by every spec that looks inside them.
 */

import type { OsInfo } from '../os/platform.js';

/**
 * Directories a Unix package manager puts commands in, for a host whose PATH was
 * never set up. A GUI-launched MCP host often has only a minimal PATH, and a
 * service can have none, so these cannot be left to the PATH scan.
 *
 * Ordered so a user's own install beats the system's, and the system's beats a
 * sandboxed one: `/snap/bin` is last among the fixed paths because a strictly
 * confined tool may not be able to reach `/dev`.
 *
 * Seen on an Apple-silicon Mac: `/opt/homebrew/bin` holds a Homebrew
 * arduino-cli that was found and run from here with PATH unset, and `/usr/local/bin`
 * and `~/.local/bin` exist. `/opt/local/bin`, `~/bin` and `~/.nix-profile` do not
 * exist there, so MacPorts and Nix are unseen. Nothing has been seen on Linux. The
 * rest comes from each package manager's documentation. [R]
 */
export function unixBinDirs(os: OsInfo): string[] {
  const j = (...parts: string[]) => os.path.join(...parts);
  const home = os.homeDir;
  const nix = [
    j(home, '.nix-profile', 'bin'),
    '/nix/var/nix/profiles/default/bin',
    `/etc/profiles/per-user/${os.path.basename(home)}/bin`,
  ];
  const user = [j(home, '.local', 'bin'), j(home, 'bin')];

  if (os.platform === 'darwin') {
    // Homebrew on Apple silicon, then Intel, then MacPorts.
    return ['/opt/homebrew/bin', '/usr/local/bin', '/opt/local/bin', ...user, ...nix];
  }
  if (os.platform === 'linux') {
    return [
      ...user,
      '/usr/local/bin',
      '/usr/bin',
      '/bin',
      '/home/linuxbrew/.linuxbrew/bin',
      j(home, '.linuxbrew', 'bin'),
      ...nix,
      '/run/current-system/sw/bin',
      '/snap/bin',
    ];
  }
  return [];
}

/**
 * Where python.org's macOS installer keeps console scripts.
 *
 * Its installer links only `python3`, `pip3`, `idle3` and `pydoc3` into
 * `/usr/local/bin`; a script that `pip install` writes (mpremote, esptool, pio)
 * stays in the framework's own `bin`, which only a shell profile puts on PATH.
 * Seen on an Apple-silicon Mac: `Versions/Current/bin` holds pip-installed
 * scripts that are absent from `/usr/local/bin`. No mpremote, esptool or pio was
 * among them, so that these tools land there is inferred. [R]
 */
export function pythonFrameworkBinDirs(os: OsInfo): string[] {
  if (os.platform !== 'darwin') return [];
  return [os.path.join('/Library', 'Frameworks', 'Python.framework', 'Versions', 'Current', 'bin')];
}

/**
 * Arduino's data directory, holding `packages/<vendor>/tools/...`.
 *
 * `ARDUINO_DIRECTORIES_DATA` is arduino-cli's own override and wins when set;
 * the platform default is still searched, since the variable may only have
 * been set for a different program.
 */
export function arduinoDataDirs(os: OsInfo): string[] {
  const j = (...parts: string[]) => os.path.join(...parts);
  const home = os.homeDir;
  const fallback =
    os.platform === 'win32'
      ? j(os.env.LOCALAPPDATA ?? j(home, 'AppData', 'Local'), 'Arduino15')
      : os.platform === 'darwin'
        ? // Seen on a Mac: ~/Library/Arduino15/packages/<vendor>/tools.
          j(home, 'Library', 'Arduino15')
        : j(home, '.arduino15');
  // A snap's home is remapped, so its board packages are not in the real one. [R]
  const snaps =
    os.platform === 'linux'
      ? [
          j(home, 'snap', 'arduino-cli', 'current', '.arduino15'),
          j(home, 'snap', 'arduino', 'current', '.arduino15'),
        ]
      : [];
  return unique([os.env.ARDUINO_DIRECTORIES_DATA, fallback, ...snaps]);
}

/**
 * ESP-IDF tool directories, each holding `<tool>/<version>/...`.
 *
 * The classic `idf_tools.py` keeps tools in `$IDF_TOOLS_PATH/tools`, while the
 * newer EIM installer points `IDF_TOOLS_PATH` straight at the tools directory
 * (verified: EIM 2.0 on Windows records `idfToolsPath` as `C:\Espressif\tools`).
 * Both readings are searched. On Windows both installers default under
 * `C:\Espressif`; elsewhere both default to `~/.espressif`.
 */
export function espIdfToolsDirs(os: OsInfo): string[] {
  const j = (...parts: string[]) => os.path.join(...parts);
  const fromEnv = os.env.IDF_TOOLS_PATH;
  return unique([
    fromEnv,
    fromEnv ? j(fromEnv, 'tools') : undefined,
    ...espIdfDefaultBases(os).map((base) => j(base, 'tools')),
  ]);
}

/**
 * Directories holding the classic installer's Python environments, named
 * `idf<idf-version>_py<python-version>_env`. EIM keeps its venvs under
 * `<tools>/python/<idf-version>/venv` instead, which `espIdfToolsDirs` covers.
 */
export function espIdfPythonEnvDirs(os: OsInfo): string[] {
  const j = (...parts: string[]) => os.path.join(...parts);
  const fromEnv = os.env.IDF_TOOLS_PATH;
  return unique([
    fromEnv ? j(fromEnv, 'python_env') : undefined,
    ...espIdfDefaultBases(os).map((base) => j(base, 'python_env')),
  ]);
}

/** A venv keeps its console scripts in `Scripts` on Windows and `bin` elsewhere. */
export function venvScriptsDir(os: OsInfo): string {
  return os.platform === 'win32' ? 'Scripts' : 'bin';
}

function espIdfDefaultBases(os: OsInfo): string[] {
  const dotEspressif = os.path.join(os.homeDir, '.espressif');
  return os.platform === 'win32' ? ['C:\\Espressif', dotEspressif] : [dotEspressif];
}

function unique(paths: (string | undefined)[]): string[] {
  const seen: string[] = [];
  for (const p of paths) {
    if (p && !seen.includes(p)) seen.push(p);
  }
  return seen;
}
