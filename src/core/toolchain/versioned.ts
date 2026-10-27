/**
 * Expanding install roots that keep one subdirectory per tool version.
 *
 * Package managers rarely put a binary at a fixed path. The Arduino board
 * manager unpacks every tool to `<packages>/<vendor>/tools/<tool>/<version>/`,
 * xpm and ESP-IDF do the same, and STM32CubeIDE nests two versions deep: the
 * IDE installs side by side as `STM32CubeIDE_<version>`, and each bundled tool
 * lives in an Eclipse plugin directory whose name ends in the plugin version.
 * The version is not knowable in advance (the Arduino ESP32 core 3.3.0 ships
 * esptool 5.0.0, earlier cores shipped 4.x), so a static candidate list cannot
 * name the binary. This module lists those directories at discovery time and
 * turns them into concrete candidate paths, newest version first.
 *
 * Every directory listed is reported as a `DirectoryScan`, including ones that
 * do not exist, so the doctor can say where it looked rather than only "not
 * found".
 */

import type { Dirent } from 'node:fs';
import fs from 'node:fs/promises';
import type { OsInfo } from '../os/platform.js';

/** A path segment matching any version directory, optionally behind a fixed prefix. */
export interface VersionDir {
  versionPrefix: string;
}

/** Marks a path segment as "whichever versions exist here", e.g. `versionDir('STM32CubeIDE_')`. */
export function versionDir(prefix = ''): VersionDir {
  return { versionPrefix: prefix };
}

/** A directory whose children are version directories, each holding the tool. */
export interface VersionedLocation {
  /** The directory to list, e.g. `.../Arduino15/packages/esp32/tools/esptool_py`. */
  root: string;
  /**
   * Text every version directory name under `root` starts with, e.g.
   * `STM32CubeIDE_`. Omit when the directory name is the version itself.
   */
  prefix?: string;
  /**
   * Path from a version directory to the binary's folder, e.g. `['bin']`. A
   * `versionDir()` segment adds a further versioned level beneath the first.
   */
  subdir?: (string | VersionDir)[];
  /** File names to try inside that folder, in order, including any `.exe`. */
  binaryNames: string[];
}

export type DirectoryScanOutcome = 'ok' | 'missing' | 'unreadable' | 'no-versions';

export interface DirectoryScan {
  /** The directory listed. */
  root: string;
  outcome: DirectoryScanOutcome;
  /** Version directory names accepted, newest first. */
  versions: string[];
  /** Entries present that were not taken for versions. */
  ignored: string[];
  detail?: string;
}

export interface VersionedExpansion {
  /** One entry per directory listed, in the order they were read. */
  scans: DirectoryScan[];
  /** Binary paths to probe, newest version first. Existence is not checked here. */
  candidates: string[];
}

/** The subset of `Dirent` the expansion relies on, so tests can supply a fake tree. */
export type DirEntry = Pick<Dirent, 'name' | 'isDirectory' | 'isSymbolicLink'>;

export type ListDir = (dir: string) => Promise<DirEntry[]>;

const listDirectory: ListDir = (dir) => fs.readdir(dir, { withFileTypes: true });

/**
 * A version needs at least one dot. A bare leading number is too often
 * something else (`32bit`, `2024-backup`), whereas every tool version seen in
 * these directories is dotted: `5.0.0`, `v0.12.0-esp32-20250422`, `0.12.0-4.1`,
 * `2.4.200.202505051030`. Anything may follow, so build suffixes are kept.
 */
const VERSION_NAME = /^v?\d+(?:\.\d+)+/;

/** Whether a directory name denotes a tool version, once `prefix` is removed. */
export function isVersionDirName(name: string, prefix = ''): boolean {
  if (!name.startsWith(prefix)) return false;
  return VERSION_NAME.test(name.slice(prefix.length));
}

/**
 * Lists the versioned directories of `location` and returns the binary paths
 * they could hold: newest outer version first, and within it newest inner.
 *
 * A missing directory is the normal case (most people have not installed most
 * tools), so it is reported in the scans, never thrown.
 */
export async function expandVersionedLocation(
  location: VersionedLocation,
  os: OsInfo,
  listDir: ListDir = listDirectory,
): Promise<VersionedExpansion> {
  const scans: DirectoryScan[] = [];
  const segments = [versionDir(location.prefix ?? ''), ...(location.subdir ?? [])];

  const walk = async (base: string, rest: (string | VersionDir)[]): Promise<string[]> => {
    const fixed: string[] = [];
    for (const [index, segment] of rest.entries()) {
      if (typeof segment === 'string') {
        fixed.push(segment);
        continue;
      }
      const dir = os.path.join(base, ...fixed);
      const { scan, versions } = await listVersions(dir, segment.versionPrefix, listDir);
      scans.push(scan);
      const found: string[] = [];
      for (const version of versions) {
        found.push(...(await walk(os.path.join(dir, version), rest.slice(index + 1))));
      }
      return found;
    }
    const folder = os.path.join(base, ...fixed);
    return location.binaryNames.map((name) => os.path.join(folder, name));
  };

  const candidates = await walk(location.root, segments);
  return { scans, candidates };
}

async function listVersions(
  dir: string,
  prefix: string,
  listDir: ListDir,
): Promise<{ scan: DirectoryScan; versions: string[] }> {
  let entries: DirEntry[];
  try {
    entries = await listDir(dir);
  } catch (err) {
    const code = errorCode(err);
    const missing = code === 'ENOENT' || code === 'ENOTDIR';
    const scan: DirectoryScan = {
      root: dir,
      outcome: missing ? 'missing' : 'unreadable',
      versions: [],
      ignored: [],
    };
    if (!missing) scan.detail = code ?? describe(err);
    return { scan, versions: [] };
  }

  const versions: string[] = [];
  const ignored: string[] = [];
  for (const entry of entries) {
    // A symlink (or a Windows junction) may point at a directory; whether the
    // binary inside exists is settled by the locator's own check, so it is
    // kept rather than stat'ed here.
    const dirLike = entry.isDirectory() || entry.isSymbolicLink();
    if (dirLike && isVersionDirName(entry.name, prefix)) versions.push(entry.name);
    else ignored.push(entry.name);
  }
  versions.sort((a, b) => compareVersionDesc(a.slice(prefix.length), b.slice(prefix.length)));

  return {
    scan: { root: dir, outcome: versions.length > 0 ? 'ok' : 'no-versions', versions, ignored },
    versions,
  };
}

/** Sorts version-bearing names newest-first using numeric segment comparison. */
export function compareVersionDesc(a: string, b: string): number {
  const segs = (s: string) => (s.match(/\d+/g) ?? []).map(Number);
  const sa = segs(a);
  const sb = segs(b);
  for (let i = 0; i < Math.max(sa.length, sb.length); i++) {
    const d = (sb[i] ?? 0) - (sa[i] ?? 0);
    if (d !== 0) return d;
  }
  return b.localeCompare(a);
}

function errorCode(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string') {
    return err.code;
  }
  return undefined;
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
