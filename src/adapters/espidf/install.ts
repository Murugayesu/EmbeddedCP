/**
 * Finding the ESP-IDF installations on this machine.
 *
 * A GUI-launched MCP host sees no `IDF_PATH`: the variable only exists in the
 * terminal the installer's shortcut opens. So installations are found from the
 * records the installers themselves leave behind, in this order:
 *
 *   1. `toolPaths['idf.py']` from this server's configuration (explicit wins).
 *   2. `IDF_PATH` in our own environment, for a host started from an ESP-IDF
 *      terminal or a legacy `export.bat`/`export.sh` setup.
 *   3. EIM's registry, `eim_idf.json` (verified: EIM 2.0 on Windows writes
 *      `C:\Espressif\tools\eim_idf.json` with an `idfInstalled` array and an
 *      `idfSelectedId`). The selected entry is preferred.
 *   4. The legacy installers' default checkout locations.
 *
 * An installation only counts once `tools/idf.py` exists inside it. Every place
 * looked at is recorded, so the doctor can say where it searched.
 */

import type { OsInfo } from '../../core/os/platform.js';
import { espIdfToolsDirs } from '../../core/toolchain/install-roots.js';
import { compareVersionDesc } from '../../core/toolchain/versioned.js';
import type { IdfFs } from './files.js';
import { readIfPresent } from './files.js';

export type InstallSource = 'config' | 'env' | 'eim' | 'default-dir';

export interface IdfInstall {
  source: InstallSource;
  /** A label for people, e.g. `v5.5.5`. */
  name: string;
  /** The ESP-IDF checkout, holding `tools/idf.py`. */
  idfPath: string;
  /** `IDF_TOOLS_PATH` as the installer set it. EIM points it at the tools directory itself. */
  toolsPath?: string;
  /** The interpreter the installer registered for this checkout. */
  python?: string;
  /** EIM's PowerShell or shell activation script, read as data for the environment. */
  activationScript?: string;
  /** The file this installation was read from, when it came from a registry. */
  registry?: string;
  /** `major.minor.patch` from `tools/cmake/version.cmake`. */
  version?: string;
  /** True for EIM's selected entry, or the only one found. */
  selected: boolean;
}

export interface SearchStep {
  where: string;
  outcome: 'found' | 'missing' | 'unreadable' | 'invalid';
  detail?: string;
}

export interface InstallSearch {
  installs: IdfInstall[];
  steps: SearchStep[];
}

/** One `idfInstalled` entry as EIM 2.0 writes it. Every field is checked before use. */
interface EimEntry {
  activationScript?: unknown;
  id?: unknown;
  idfToolsPath?: unknown;
  name?: unknown;
  path?: unknown;
  python?: unknown;
}

export async function findIdfInstalls(
  os: OsInfo,
  files: IdfFs,
  configuredIdfPy?: string,
): Promise<InstallSearch> {
  const steps: SearchStep[] = [];
  const found: IdfInstall[] = [];
  const j = (...parts: string[]) => os.path.join(...parts);

  const consider = async (candidate: Omit<IdfInstall, 'version'>, where: string) => {
    const idfPy = j(candidate.idfPath, 'tools', 'idf.py');
    const stat = await files.stat(idfPy);
    if (!stat?.isFile) {
      steps.push({ where, outcome: 'invalid', detail: `${idfPy} does not exist` });
      return;
    }
    if (found.some((f) => samePath(os, f.idfPath, candidate.idfPath))) return;
    const version = await readIdfVersion(os, files, candidate.idfPath);
    found.push({ ...candidate, ...(version ? { version } : {}) });
    steps.push({ where, outcome: 'found', detail: candidate.idfPath });
  };

  if (configuredIdfPy) {
    // `.../esp-idf/tools/idf.py` -> `.../esp-idf`
    const idfPath = os.path.dirname(os.path.dirname(configuredIdfPy));
    await consider(
      { source: 'config', name: 'configured', idfPath, selected: true },
      `toolPaths['idf.py'] = ${configuredIdfPy}`,
    );
  }

  const envIdfPath = os.env.IDF_PATH;
  if (envIdfPath && !envIdfPath.startsWith('${')) {
    const candidate: Omit<IdfInstall, 'version'> = {
      source: 'env',
      name: 'IDF_PATH',
      idfPath: envIdfPath,
      selected: found.length === 0,
    };
    if (os.env.IDF_TOOLS_PATH) candidate.toolsPath = os.env.IDF_TOOLS_PATH;
    await consider(candidate, `IDF_PATH = ${envIdfPath}`);
  } else {
    steps.push({ where: 'IDF_PATH', outcome: 'missing', detail: 'not set in this environment' });
  }

  for (const registry of eimRegistryFiles(os)) {
    const text = await readIfPresent(files, registry);
    if (text === undefined) {
      steps.push({ where: registry, outcome: 'missing' });
      continue;
    }
    const parsed = parseEimRegistry(text);
    if (!parsed) {
      steps.push({ where: registry, outcome: 'unreadable', detail: 'not the expected JSON shape' });
      continue;
    }
    for (const entry of parsed.entries) {
      await consider(
        {
          source: 'eim',
          name: entry.name,
          idfPath: entry.path,
          ...(entry.toolsPath ? { toolsPath: entry.toolsPath } : {}),
          ...(entry.python ? { python: entry.python } : {}),
          ...(entry.activationScript ? { activationScript: entry.activationScript } : {}),
          registry,
          selected: found.length === 0 && (parsed.selectedId === undefined || entry.selected),
        },
        `${registry} (${entry.name})`,
      );
    }
  }

  for (const dir of await defaultCheckoutDirs(os, files)) {
    await consider(
      { source: 'default-dir', name: os.path.basename(dir), idfPath: dir, selected: false },
      dir,
    );
  }

  if (found.length > 0 && !found.some((f) => f.selected)) {
    const first = found[0];
    if (first) first.selected = true;
  }
  return { installs: found, steps };
}

/** Where EIM keeps its registry: beside the tools it installed. */
export function eimRegistryFiles(os: OsInfo): string[] {
  return espIdfToolsDirs(os).map((dir) => os.path.join(dir, 'eim_idf.json'));
}

interface ParsedEimEntry {
  name: string;
  path: string;
  toolsPath?: string;
  python?: string;
  activationScript?: string;
  selected: boolean;
}

/** Selected entry first; malformed entries are dropped rather than trusted. */
export function parseEimRegistry(
  text: string,
): { entries: ParsedEimEntry[]; selectedId?: string } | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof raw !== 'object' || raw === null) return undefined;
  const record = raw as { idfInstalled?: unknown; idfSelectedId?: unknown };
  if (!Array.isArray(record.idfInstalled)) return undefined;
  const selectedId = typeof record.idfSelectedId === 'string' ? record.idfSelectedId : undefined;

  const entries: ParsedEimEntry[] = [];
  for (const item of record.idfInstalled as EimEntry[]) {
    if (typeof item !== 'object' || item === null || typeof item.path !== 'string') continue;
    const entry: ParsedEimEntry = {
      name: typeof item.name === 'string' ? item.name : item.path,
      path: item.path,
      selected: selectedId !== undefined && item.id === selectedId,
    };
    if (typeof item.idfToolsPath === 'string') entry.toolsPath = item.idfToolsPath;
    if (typeof item.python === 'string') entry.python = item.python;
    if (typeof item.activationScript === 'string') entry.activationScript = item.activationScript;
    entries.push(entry);
  }
  entries.sort(
    (a, b) => Number(b.selected) - Number(a.selected) || compareVersionDesc(a.name, b.name),
  );
  return selectedId === undefined ? { entries } : { entries, selectedId };
}

/**
 * Where the pre-EIM installers check ESP-IDF out by default.
 *
 * [R] Taken from the ESP-IDF getting-started guides, not seen on a test
 * machine: the Linux/macOS guide clones into `~/esp/esp-idf`, and the legacy
 * Windows installer into `C:\Espressif\frameworks\esp-idf-v<version>`.
 */
async function defaultCheckoutDirs(os: OsInfo, files: IdfFs): Promise<string[]> {
  if (os.platform !== 'win32') return [os.path.join(os.homeDir, 'esp', 'esp-idf')];
  const frameworks = 'C:\\Espressif\\frameworks';
  const names = (await files.list(frameworks))
    .filter((n) => n.startsWith('esp-idf-v'))
    .sort((a, b) => compareVersionDesc(a, b));
  return names.map((n) => os.path.join(frameworks, n));
}

/** Reads the version the build system itself uses, so it matches what cmake reports. */
export async function readIdfVersion(
  os: OsInfo,
  files: IdfFs,
  idfPath: string,
): Promise<string | undefined> {
  const text = await readIfPresent(files, os.path.join(idfPath, 'tools', 'cmake', 'version.cmake'));
  if (text === undefined) return undefined;
  const part = (name: string) =>
    new RegExp(`set\\(IDF_VERSION_${name}\\s+(\\d+)\\)`).exec(text)?.[1];
  const major = part('MAJOR');
  const minor = part('MINOR');
  if (major === undefined || minor === undefined) return undefined;
  return `${major}.${minor}.${part('PATCH') ?? '0'}`;
}

function samePath(os: OsInfo, a: string, b: string): boolean {
  const norm = (p: string) => {
    const n = os.path.normalize(p).replace(/[\\/]+$/, '');
    return os.platform === 'win32' ? n.toLowerCase() : n;
  };
  return norm(a) === norm(b);
}

export function idfPyPath(os: OsInfo, install: IdfInstall): string {
  return os.path.join(install.idfPath, 'tools', 'idf.py');
}
