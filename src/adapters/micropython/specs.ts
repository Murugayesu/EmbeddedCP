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

import fs from 'node:fs/promises';
import type { OsInfo } from '../../core/os/platform.js';
import type { ProcessRunner } from '../../core/process/runner.js';
import { markResolved } from '../../core/process/runner.js';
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
  if (os.platform === 'darwin') {
    return [
      '/opt/homebrew/bin/python3',
      '/usr/local/bin/python3',
      ...pythonFrameworkBinDirs(os).map((dir) => j(dir, 'python3')),
      // Last, so a real interpreter is chosen before this one is ever considered.
      MAC_SYSTEM_PYTHON,
    ];
  }
  return ['/opt/homebrew/bin/python3', '/usr/local/bin/python3', '/usr/bin/python3'];
}

/**
 * Without the Command Line Tools this path is a stub: running it opens a GUI
 * dialog offering to install them and does not fail, and discovery would run it
 * as a version probe. With full Xcode but no Command Line Tools it is a working
 * interpreter, which is why `xcode-select -p` is asked as well as the file. [R] The
 * dialog behaviour is as reported for macOS; it has not been provoked here.
 */
const MAC_SYSTEM_PYTHON = '/usr/bin/python3';
const MAC_STUBS = [MAC_SYSTEM_PYTHON, '/usr/bin/python'];
const COMMAND_LINE_TOOLS_PYTHON = '/Library/Developer/CommandLineTools/usr/bin/python3';
const XCODE_SELECT = '/usr/bin/xcode-select';

export interface PythonGuardDeps {
  os: OsInfo;
  runner: ProcessRunner;
  /** Replaceable so a test can name a stub it is able to create. */
  stubPaths?: string[];
  exists?: (file: string) => Promise<boolean>;
  realpath?: (file: string) => Promise<string>;
}

async function fileExists(file: string): Promise<boolean> {
  try {
    return (await fs.stat(file)).isFile();
  } catch {
    return false;
  }
}

async function developerToolsInstalled(deps: PythonGuardDeps): Promise<boolean> {
  if (await (deps.exists ?? fileExists)(COMMAND_LINE_TOOLS_PYTHON)) return true;
  try {
    const result = await deps.runner.run(markResolved(XCODE_SELECT), ['-p'], {
      timeoutMs: 5_000,
      maxOutputBytes: 4 * 1024,
    });
    return result.code === 0;
  } catch {
    return false;
  }
}

/** Also follows symlinks: a PATH entry can point at the stub under another name. */
async function isSystemStub(candidate: string, deps: PythonGuardDeps): Promise<boolean> {
  const { path } = deps.os;
  const stubs = (deps.stubPaths ?? MAC_STUBS).map((p) => path.normalize(p));
  if (stubs.includes(path.normalize(candidate))) return true;
  try {
    return stubs.includes(path.normalize(await (deps.realpath ?? fs.realpath)(candidate)));
  } catch {
    return false;
  }
}

/**
 * The interpreter spec, which on macOS refuses the system `python3` unless the
 * Command Line Tools are installed.
 *
 * The guard sits in `probeVersion` because the locator calls it for every
 * candidate, whether it came from PATH or from the well-known list. A GUI host's
 * PATH commonly contains /usr/bin, so guarding only the list would leave the
 * stub reachable by the PATH scan. The check runs at most once per spec, and the
 * runtime builds a spec per discovery. Other platforms get the default probe.
 */
export function mpremoteModuleSpec(deps: PythonGuardDeps): ToolSpec {
  const spec: ToolSpec = {
    id: 'mpremote-python-module',
    binaryNames: ['python3', 'python'],
    candidates: pythonCandidates,
    versionArgs: MODULE_VERSION_ARGS,
    parseVersion: parseMpremoteVersion,
  };
  if (deps.os.platform !== 'darwin') return spec;

  let toolsInstalled: Promise<boolean> | undefined;
  return {
    ...spec,
    probeVersion: async (candidate) => {
      if (await isSystemStub(candidate, deps)) {
        toolsInstalled ??= developerToolsInstalled(deps);
        if (!(await toolsInstalled)) {
          throw new Error(
            'not run: the Command Line Tools are not installed, and macOS would open an install dialog',
          );
        }
      }
      // The candidate came from the locator, which is what markResolved vouches for.
      const result = await deps.runner.run(markResolved(candidate), spec.versionArgs, {
        timeoutMs: 10_000,
        maxOutputBytes: 64 * 1024,
      });
      if (result.code !== 0) throw new Error(`exit ${result.code}`);
      return parseMpremoteVersion(result.stdout, result.stderr);
    },
  };
}

const MODULE_VERSION_ARGS = ['-m', 'mpremote', 'version'];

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
