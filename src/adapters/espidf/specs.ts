/**
 * The ESP-IDF Python interpreter, as a `ToolSpec`.
 *
 * `idf.py` is a script, not an executable: it is run as an argument to the
 * Python inside the installation's virtual environment. That interpreter is
 * found through the core locator, so it carries the same guarantees as every
 * other executable here (version-probed, recorded in the trace, and the only
 * way a `ResolvedExecutable` comes to exist). The interpreter an installer
 * registered comes first; the versioned venv layouts are the fallback.
 *
 * The id is `python` so `toolPaths.python` in this server's configuration acts
 * as a hard override, exactly like `toolPaths.esptool` does for esptool.
 */

import type { OsInfo } from '../../core/os/platform.js';
import {
  espIdfPythonEnvDirs,
  espIdfToolsDirs,
  venvScriptsDir,
} from '../../core/toolchain/install-roots.js';
import type { ToolSpec, VersionedLocation } from '../../core/toolchain/locator.js';

const pythonName = (os: OsInfo) => (os.platform === 'win32' ? 'python.exe' : 'python');

function idfPythonVersioned(os: OsInfo): VersionedLocation[] {
  const j = (...parts: string[]) => os.path.join(...parts);
  const scripts = venvScriptsDir(os);
  const names = [pythonName(os)];
  return [
    // Verified (EIM 2.0): C:\Espressif\tools\python\v5.5.5\venv\Scripts\python.exe
    ...espIdfToolsDirs(os).map((tools) => ({
      root: j(tools, 'python'),
      subdir: ['venv', scripts],
      binaryNames: names,
    })),
    // Classic idf_tools.py: python_env\idf5.3_py3.11_env\Scripts\python.exe
    ...espIdfPythonEnvDirs(os).map((envs) => ({
      root: envs,
      prefix: 'idf',
      subdir: [scripts],
      binaryNames: names,
    })),
  ];
}

/** `pinned` is the interpreter the installation registered, tried before any other. */
export function idfPythonSpec(pinned?: string): ToolSpec {
  return {
    id: 'python',
    // Deliberately no PATH scan: a `python` on PATH is almost never the venv
    // with ESP-IDF's requirements installed, and idf.py fails late without them.
    binaryNames: [],
    candidates: () => (pinned ? [pinned] : []),
    versionedCandidates: idfPythonVersioned,
    versionArgs: ['--version'],
    parseVersion(stdout, stderr) {
      return /Python\s+(\d+\.\d+(?:\.\d+)?)/.exec(`${stdout}\n${stderr}`)?.[1];
    },
  };
}

/** For the core doctor's tool list, where no installation has been chosen yet. */
export const IDF_PYTHON = idfPythonSpec();
