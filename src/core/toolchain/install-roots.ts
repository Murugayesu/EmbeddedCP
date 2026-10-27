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
        ? j(home, 'Library', 'Arduino15')
        : j(home, '.arduino15');
  return unique([os.env.ARDUINO_DIRECTORIES_DATA, fallback]);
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
