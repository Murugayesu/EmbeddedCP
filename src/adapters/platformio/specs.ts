/**
 * Where PlatformIO Core installs itself, as a locator spec.
 *
 * PlatformIO has no native installer: it is a Python application, so where the
 * binary lands depends on how it was installed. The PlatformIO IDE extension
 * keeps it in a private `penv` under the Core directory, pipx and `uv tool` keep
 * a venv of their own and link into `~/.local/bin`, and Homebrew or a distro
 * package put it on a system path. None of those is on the PATH a GUI-launched
 * MCP host sees, unless the install happened to be a system one.
 *
 * Seen on a real Windows machine: `~\.platformio\penv\Scripts\pio.exe`, and the
 * two `uv tool` directories (`uv tool dir`, `uv tool dir --bin` on uv 0.12). Nothing
 * here has been seen installed on macOS or Linux; those entries, and the pipx ones,
 * are `[R]`, from each installer's documentation.
 */

import type { OsInfo } from '../../core/os/platform.js';
import { pythonFrameworkBinDirs, venvScriptsDir } from '../../core/toolchain/install-roots.js';
import type { ToolSpec } from '../../core/toolchain/locator.js';

const BINARIES = ['pio', 'platformio'];

/**
 * The Core directory: the variable if set, else `~/.platformio`. PlatformIO falls
 * back to `C:\.platformio` on Windows when the home path is not ASCII, because
 * several toolchains cannot open such a path. `[R]` read from its source.
 */
export function coreDirs(os: OsInfo): string[] {
  const dirs = [
    os.env.PLATFORMIO_CORE_DIR,
    os.path.join(os.homeDir, '.platformio'),
    os.platform === 'win32' ? 'C:\\.platformio' : undefined,
  ];
  return dirs.filter((d, i): d is string => Boolean(d) && dirs.indexOf(d) === i);
}

function inDir(os: OsInfo, dir: string): string[] {
  const suffix = os.platform === 'win32' ? '.exe' : '';
  return BINARIES.map((name) => os.path.join(dir, `${name}${suffix}`));
}

function candidates(os: OsInfo): string[] {
  const j = (...parts: string[]) => os.path.join(...parts);
  const home = os.homeDir;
  const scripts = venvScriptsDir(os);
  // The IDE extension's private install comes first: it is the one a user who
  // only ever opened VS Code has, and it matches the platforms they installed.
  const penvs = coreDirs(os).map((core) => j(core, 'penv', scripts));

  if (os.platform === 'win32') {
    const local = os.env.LOCALAPPDATA ?? j(home, 'AppData', 'Local');
    const roaming = os.env.APPDATA ?? j(home, 'AppData', 'Roaming');
    return [
      ...penvs,
      // Both pipx and `uv tool` link into this folder on Windows.
      j(home, '.local', 'bin'),
      j(roaming, 'uv', 'tools', 'platformio', scripts),
      j(home, 'pipx', 'venvs', 'platformio', scripts),
      j(local, 'pipx', 'pipx', 'venvs', 'platformio', scripts),
      j(home, 'scoop', 'shims'),
    ].flatMap((dir) => inDir(os, dir));
  }

  return [
    ...penvs,
    j(home, '.local', 'bin'),
    // pipx moved from ~/.local/pipx to the XDG location in 1.3; both are in use.
    j(home, '.local', 'share', 'pipx', 'venvs', 'platformio', 'bin'),
    j(home, '.local', 'pipx', 'venvs', 'platformio', 'bin'),
    j(home, '.local', 'share', 'uv', 'tools', 'platformio', 'bin'),
    // Homebrew on Apple silicon, then on Intel, then Linuxbrew.
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/home/linuxbrew/.linuxbrew/bin',
    '/usr/bin',
    // A plain `pip install platformio` into the python.org build leaves pio here. [R]
    ...pythonFrameworkBinDirs(os),
  ].flatMap((dir) => inDir(os, dir));
}

export const PIO: ToolSpec = {
  // Matches the `toolPaths` config key, so a configured path reaches the locator.
  id: 'pio',
  binaryNames: BINARIES,
  overrideEnv: 'PIO_PATH',
  candidates,
  versionArgs: ['--version'],
  // A Python start from a cold disk, with an import of the whole CLI.
  versionTimeoutMs: 30_000,
  parseVersion,
};

/** Verified on 6.2.0: `PlatformIO Core, version 6.2.0` on stdout. */
export function parseVersion(stdout: string, stderr = ''): string | undefined {
  return /version\s+(\d+\.\d+\.\d+\S*)/i.exec(`${stdout}\n${stderr}`)?.[1];
}
