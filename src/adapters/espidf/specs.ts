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
  arduinoDataDirs,
  espIdfPythonEnvDirs,
  espIdfToolsDirs,
  venvScriptsDir,
} from '../../core/toolchain/install-roots.js';
import type { ToolSpec, VersionedLocation } from '../../core/toolchain/locator.js';

/** A POSIX venv always has `python3`; `python` is a link some builds omit. */
const pythonNames = (os: OsInfo) =>
  os.platform === 'win32' ? ['python.exe'] : ['python', 'python3'];

function idfPythonVersioned(os: OsInfo): VersionedLocation[] {
  const j = (...parts: string[]) => os.path.join(...parts);
  const scripts = venvScriptsDir(os);
  const names = pythonNames(os);
  return [
    // Verified (EIM 2.0): C:\Espressif\tools\python\v5.5.5\venv\Scripts\python.exe
    // [R] Linux and macOS (get_version_paths in idf-im-ui): ~/.espressif/tools/python/v5.5.5/venv/bin/python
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

/** A host started from an ESP-IDF terminal has its venv in `IDF_PYTHON_ENV_PATH`. */
function activeVenvPython(os: OsInfo): string[] {
  const venv = os.env.IDF_PYTHON_ENV_PATH;
  if (!venv) return [];
  return pythonNames(os).map((name) => os.path.join(venv, venvScriptsDir(os), name));
}

/** `pinned` is the interpreter the installation registered, tried before any other. */
export function idfPythonSpec(pinned?: string): ToolSpec {
  return {
    id: 'python',
    // Deliberately no PATH scan: a `python` on PATH is almost never the venv
    // with ESP-IDF's requirements installed, and idf.py fails late without them.
    binaryNames: [],
    candidates: (os) => [...(pinned ? [pinned] : []), ...activeVenvPython(os)],
    versionedCandidates: idfPythonVersioned,
    versionArgs: ['--version'],
    parseVersion(stdout, stderr) {
      return /Python\s+(\d+\.\d+(?:\.\d+)?)/.exec(`${stdout}\n${stderr}`)?.[1];
    },
  };
}

export type ElfArch = 'xtensa' | 'riscv';

const ADDR2LINE: Record<
  ElfArch,
  { names: string[]; idfTool: string; arduinoTool: string; pioPackages: string[] }
> = {
  xtensa: {
    // ESP-IDF 5.2 merged the per-chip toolchains into `xtensa-esp-elf`; Arduino
    // and older ESP-IDF still use the per-chip names.
    names: [
      'xtensa-esp-elf-addr2line',
      'xtensa-esp32-elf-addr2line',
      'xtensa-esp32s2-elf-addr2line',
      'xtensa-esp32s3-elf-addr2line',
    ],
    idfTool: 'xtensa-esp-elf',
    arduinoTool: 'esp-x32',
    pioPackages: ['toolchain-xtensa-esp-elf', 'toolchain-xtensa-esp32'],
  },
  riscv: {
    names: ['riscv32-esp-elf-addr2line'],
    idfTool: 'riscv32-esp-elf',
    arduinoTool: 'esp-rv32',
    pioPackages: ['toolchain-riscv32-esp'],
  },
};

/**
 * addr2line for one CPU family. `pathEntries` is the captured ESP-IDF PATH, which
 * names the exact toolchain the project was built with; the rest is for an ELF
 * from Arduino or PlatformIO on a machine with no ESP-IDF.
 *
 * Verified on Windows: the ESP-IDF 5.5.5 and Arduino ESP32 core layouts.
 * [R] PlatformIO's package directories, and every layout on Linux and macOS.
 */
export function addr2lineSpec(arch: ElfArch, pathEntries: readonly string[]): ToolSpec {
  const { names, idfTool, arduinoTool, pioPackages } = ADDR2LINE[arch];
  const withExe = (os: OsInfo) => (os.platform === 'win32' ? names.map((n) => `${n}.exe`) : names);
  return {
    id: `addr2line-${arch}`,
    binaryNames: names,
    candidates: (os) => {
      const dirs = [
        ...pathEntries,
        ...pioPackages.map((p) => os.path.join(os.homeDir, '.platformio', 'packages', p, 'bin')),
      ];
      return dirs.flatMap((dir) => withExe(os).map((name) => os.path.join(dir, name)));
    },
    versionedCandidates: (os) => [
      ...espIdfToolsDirs(os).map((tools) => ({
        root: os.path.join(tools, idfTool),
        subdir: [idfTool, 'bin'],
        binaryNames: withExe(os),
      })),
      ...arduinoDataDirs(os).map((data) => ({
        root: os.path.join(data, 'packages', 'esp32', 'tools', arduinoTool),
        subdir: ['bin'],
        binaryNames: withExe(os),
      })),
    ],
    versionArgs: ['--version'],
    parseVersion(stdout) {
      return /addr2line\b.*?(\d+\.\d+(?:\.\d+)?)/.exec(stdout)?.[1];
    },
  };
}

/** For the core doctor's tool list, where no installation has been chosen yet. */
export const IDF_PYTHON = idfPythonSpec();
