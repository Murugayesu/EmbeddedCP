/**
 * The filesystem reads ESP-IDF discovery and environment capture depend on.
 *
 * Kept behind an interface so the win32 install layout (`C:\Espressif\...`) can
 * be exercised from a macOS or Linux test host: the tests hand in an in-memory
 * tree keyed by `path.win32` paths instead of needing those paths to exist.
 */

import fs from 'node:fs/promises';
import type path from 'node:path';

export interface FileStat {
  mtimeMs: number;
  size: number;
  isFile: boolean;
  isDirectory: boolean;
}

export interface IdfFs {
  readText(file: string): Promise<string>;
  /** The whole file, or only its first `limit` bytes. */
  readBytes(file: string, limit?: number): Promise<Uint8Array>;
  /** Undefined when the path does not exist or cannot be read. */
  stat(file: string): Promise<FileStat | undefined>;
  /** Canonical path with symlinks resolved; undefined when it does not exist. */
  realpath(file: string): Promise<string | undefined>;
  /** Directory entry names; empty when the directory is missing. */
  list(dir: string): Promise<string[]>;
  writeText(file: string, text: string): Promise<void>;
}

export const realIdfFs: IdfFs = {
  readText: (file) => fs.readFile(file, 'utf8'),
  async readBytes(file, limit) {
    if (limit === undefined) return fs.readFile(file);
    const handle = await fs.open(file, 'r');
    try {
      const buffer = Buffer.alloc(limit);
      const { bytesRead } = await handle.read(buffer, 0, limit, 0);
      return buffer.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  },
  async stat(file) {
    try {
      const s = await fs.stat(file);
      return { mtimeMs: s.mtimeMs, size: s.size, isFile: s.isFile(), isDirectory: s.isDirectory() };
    } catch {
      return undefined;
    }
  },
  async realpath(file) {
    try {
      return await fs.realpath(file);
    } catch {
      return undefined;
    }
  },
  async list(dir) {
    try {
      return await fs.readdir(dir);
    } catch {
      return [];
    }
  },
  async writeText(file, text) {
    const slash = Math.max(file.lastIndexOf('/'), file.lastIndexOf('\\'));
    if (slash > 0) await fs.mkdir(file.slice(0, slash), { recursive: true });
    await fs.writeFile(file, text, 'utf8');
  },
};

/** Reads a file as text, or undefined when it is missing or unreadable. */
export async function readIfPresent(files: IdfFs, file: string): Promise<string | undefined> {
  try {
    return await files.readText(file);
  } catch {
    return undefined;
  }
}

/** True when `candidate` sits inside `dir` (not `dir` itself and not outside it). */
export function isInsideDir(candidate: string, dir: string, pathApi: path.PlatformPath): boolean {
  const rel = pathApi.relative(dir, candidate);
  return (
    rel !== '' && rel !== '..' && !rel.startsWith(`..${pathApi.sep}`) && !pathApi.isAbsolute(rel)
  );
}
