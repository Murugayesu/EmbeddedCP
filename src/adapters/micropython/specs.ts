/**
 * Where mpremote installs itself, as locator specs.
 *
 * mpremote is a Python console script, so it lands wherever the user's Python
 * tooling puts scripts, and none of those directories is on the PATH of a GUI
 * MCP host. A second spec covers the last resort: a Python interpreter that has
 * mpremote as an importable module but no script on disk. It is located through
 * `-m mpremote version`, so an interpreter without the module fails its version
 * probe and is passed over like any broken shim.
 *
 * Every candidate below is [R]: taken from the pip, pipx, uv and Homebrew
 * documentation. Only `<venv>\Scripts\mpremote.exe` has been run.
 */

import type { OsInfo } from '../../core/os/platform.js';
import { pythonFrameworkBinDirs } from '../../core/toolchain/install-roots.js';
import type { ToolSpec, VersionedLocation } from '../../core/toolchain/locator.js';

/**
 * `Python311` cannot go through `versionedCandidates`, whose version directories
 * need a dot, so the releases a user could plausibly have are listed.
 */
const WINDOWS_PYTHON_DIRS = [
  'Python315',
  'Python314',
  'Python313',
  'Python312',
  'Python311',
  'Python310',
  'Python39',
];

function localAppData(os: OsInfo): string {
  return os.env.LOCALAPPDATA ?? os.path.join(os.homeDir, 'AppData', 'Local');
}

function roamingAppData(os: OsInfo): string {
  return os.env.APPDATA ?? os.path.join(os.homeDir, 'AppData', 'Roaming');
}

function mpremoteCandidates(os: OsInfo): string[] {
  const j = (...parts: string[]) => os.path.join(...parts);
  const home = os.homeDir;
  if (os.platform === 'win32') {
    const exe = 'mpremote.exe';
    return [
      // `uv tool install` and `pipx install` both publish here.
      j(home, '.local', 'bin', exe),
      ...WINDOWS_PYTHON_DIRS.flatMap((dir) => [
        j(roamingAppData(os), 'Python', dir, 'Scripts', exe),
        j(localAppData(os), 'Programs', 'Python', dir, 'Scripts', exe),
      ]),
      j(roamingAppData(os), 'uv', 'tools', 'mpremote', 'Scripts', exe),
      j(home, 'pipx', 'venvs', 'mpremote', 'Scripts', exe),
      j(localAppData(os), 'pipx', 'pipx', 'venvs', 'mpremote', 'Scripts', exe),
      j(home, 'scoop', 'shims', exe),
    ];
  }
  return [
    j(home, '.local', 'bin', 'mpremote'),
    '/opt/homebrew/bin/mpremote',
    '/usr/local/bin/mpremote',
    '/usr/bin/mpremote',
    j(home, '.local', 'share', 'pipx', 'venvs', 'mpremote', 'bin', 'mpremote'),
    j(home, '.local', 'pipx', 'venvs', 'mpremote', 'bin', 'mpremote'),
    j(home, '.local', 'share', 'uv', 'tools', 'mpremote', 'bin', 'mpremote'),
    // A plain `pip install mpremote` into the python.org build leaves its script here.
    ...pythonFrameworkBinDirs(os).map((dir) => j(dir, 'mpremote')),
  ];
}

/** `pip install --user` on a python.org macOS build: `~/Library/Python/3.12/bin`. */
function mpremoteVersioned(os: OsInfo): VersionedLocation[] {
  if (os.platform !== 'darwin') return [];
  return [
    {
      root: os.path.join(os.homeDir, 'Library', 'Python'),
      subdir: ['bin'],
      binaryNames: ['mpremote'],
    },
  ];
}

/** Verified on 1.29.0: `mpremote 1.29.0` on stdout, exit 0. */
export function parseMpremoteVersion(stdout: string, stderr = ''): string | undefined {
  return /mpremote\s+v?(\d+\.\d+(?:\.\d+)?\S*)/.exec(`${stdout}\n${stderr}`)?.[1];
}

export const MPREMOTE: ToolSpec = {
  // Matches the `toolPaths` config key, so a configured path reaches the locator.
  id: 'mpremote',
  binaryNames: ['mpremote'],
  overrideEnv: 'MPREMOTE_PATH',
  candidates: mpremoteCandidates,
  versionedCandidates: mpremoteVersioned,
  versionArgs: ['version'],
  parseVersion: parseMpremoteVersion,
};

function pythonCandidates(os: OsInfo): string[] {
  const j = (...parts: string[]) => os.path.join(...parts);
  if (os.platform === 'win32') {
    return [
      j(os.env.SystemRoot ?? 'C:\\Windows', 'py.exe'),
      ...WINDOWS_PYTHON_DIRS.map((dir) =>
        j(localAppData(os), 'Programs', 'Python', dir, 'python.exe'),
      ),
    ];
  }
  return ['/opt/homebrew/bin/python3', '/usr/local/bin/python3', '/usr/bin/python3'];
}

/** Has no `overrideEnv`: `MPREMOTE_PATH` names one binary and must stay the only answer. */
export const MPREMOTE_MODULE: ToolSpec = {
  id: 'mpremote-python-module',
  binaryNames: ['python3', 'python'],
  candidates: pythonCandidates,
  versionArgs: ['-m', 'mpremote', 'version'],
  parseVersion: parseMpremoteVersion,
};

/** The argv prefix that turns the located interpreter into mpremote. */
export const MODULE_PREFIX = ['-m', 'mpremote'];

/** Per-OS install steps, shared by the not-found error and the doctor. */
export function installSteps(os: OsInfo): string[] {
  const steps =
    os.platform === 'win32'
      ? ['Install it with `py -m pip install --user mpremote` or `uv tool install mpremote`.']
      : os.platform === 'darwin'
        ? ['Install it with `brew install pipx` then `pipx install mpremote`.']
        : [
            'Install it with `pipx install mpremote` (`sudo apt install pipx` or `sudo dnf install pipx` first).',
            'Add yourself to the serial group, then log in again: `sudo usermod -aG dialout $USER`.',
          ];
  return [
    ...steps,
    'If it is installed somewhere unusual, set MPREMOTE_PATH to its full path and restart the MCP host.',
  ];
}
