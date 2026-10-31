/**
 * CircuitPython's USB drive.
 *
 * mpremote is not reliable against CircuitPython, whose raw REPL differs, but
 * every CircuitPython board with native USB presents a mass-storage volume, so a
 * file copy is the supported way to load code. On Windows no drive letter is
 * predictable, and a label read would need a subprocess per drive, so a volume is
 * recognised by the `boot_out.txt` CircuitPython writes to its root. That also
 * survives a user renaming the drive.
 *
 * Every call into the filesystem is raced against a deadline. An unplugged board
 * or a stale network drive can leave a call blocked in the OS for minutes, and
 * Node cannot cancel one, so the promise is abandoned rather than awaited.
 *
 * `UID:` in boot_out.txt is the chip's serial number and is deliberately not read
 * out. [R] The boot_out.txt format and the mount points are from Adafruit's
 * documentation; no CircuitPython board has been used here.
 */

import type { Dirent } from 'node:fs';
import fs from 'node:fs/promises';
import { EmbeddedError } from '../../core/errors.js';
import type { OsInfo } from '../../core/os/platform.js';
import { isInside } from '../arduino/paths.js';
import type { LocalTree } from './local-tree.js';

export interface CircuitPyVolume {
  path: string;
  version?: string;
  boardId?: string;
}

/** The filesystem calls this module makes, injected so a hung drive can be tested. */
export interface DriveIo {
  readFile(file: string): Promise<string>;
  stat(file: string): Promise<{ isDirectory(): boolean }>;
  readdir(dir: string): Promise<Dirent[]>;
  mkdir(dir: string): Promise<unknown>;
  copyFile(from: string, to: string): Promise<void>;
  /** Pushes a written file out to the USB device instead of leaving it in the OS cache. */
  flush(file: string): Promise<void>;
}

export const realDriveIo: DriveIo = {
  readFile: (file) => fs.readFile(file, 'utf8'),
  stat: (file) => fs.stat(file),
  readdir: (dir) => fs.readdir(dir, { withFileTypes: true }),
  mkdir: (dir) => fs.mkdir(dir, { recursive: true }),
  copyFile: (from, to) => fs.copyFile(from, to),
  flush: async (file) => {
    const handle = await fs.open(file, 'r+');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  },
};

export interface DriveOptions {
  io: DriveIo;
  /** Budget for one probe of one volume. */
  probeTimeoutMs: number;
  /** Budget for one file copied, on top of its transfer time. */
  copyTimeoutMs: number;
}

export const DEFAULT_DRIVE_OPTIONS: DriveOptions = {
  io: realDriveIo,
  probeTimeoutMs: 1_500,
  copyTimeoutMs: 15_000,
};

/** A slow USB-FS flash part. Only sizes the deadline, so pessimism is the point. */
const DRIVE_BYTES_PER_MS = 20;

class DriveTimeout extends Error {}

function withDeadline<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new DriveTimeout(what)), ms);
  });
  // The loser of the race may reject after this settles; that must not be unhandled.
  work.catch(() => undefined);
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}

function deadError(volume: string, err: DriveTimeout): EmbeddedError {
  return new EmbeddedError('TIMEOUT', `The drive at \`${volume}\` stopped responding.`, {
    hint: `Gave up on: ${err.message}`,
    remediation: [
      'Check the board is still plugged in, then try again.',
      'A partial copy may be on the drive. Run mpy_ls to see what arrived.',
    ],
    details: { volume },
    retryable: true,
  });
}

function userName(os: OsInfo): string {
  return os.env.USER ?? os.env.LOGNAME ?? os.path.basename(os.homeDir);
}

/**
 * Mount points a CircuitPython volume could have under its plain label, without
 * touching the disk. A second board gets a different name, found by `volumeParents`.
 */
export function volumeCandidates(os: OsInfo): string[] {
  if (os.platform === 'win32') {
    // A and B are floppy letters that block when probed; C is the system disk.
    return [...'DEFGHIJKLMNOPQRSTUVWXYZ'].map((letter) => `${letter}:\\`);
  }
  return volumeParents(os).map((parent) => os.path.join(parent, 'CIRCUITPY'));
}

/** Directories whose children are mounted volumes. Empty on Windows, which has drive letters. */
export function volumeParents(os: OsInfo): string[] {
  if (os.platform === 'win32') return [];
  if (os.platform === 'darwin') return ['/Volumes'];
  const user = userName(os);
  return [`/media/${user}`, `/run/media/${user}`];
}

/**
 * The plain label, or the label with the suffix a file manager adds when the name
 * is taken: macOS appends " 1", " 2" (as in `/Volumes/CIRCUITPY 1`), and udisks on
 * Linux appends the digit with no space (`CIRCUITPY1`). [R] Both spellings are from
 * documentation and forum reports; no second board has been mounted here. One
 * pattern accepts either, since a wrong guess about the spelling would hide a drive.
 */
const POSIX_LABEL = /^CIRCUITPY(?: ?(\d+))?$/;

/**
 * Orders mounts as the OS numbered them: the plain label, then 1, 2, 3, and for
 * equal numbers the parent directory's position. Listing a directory returns
 * entries in no promised order, and the order decides what a message says first.
 */
function volumeOrder(os: OsInfo, parents: string[], root: string): [number, number] {
  const name = os.path.basename(root);
  const suffix = POSIX_LABEL.exec(name)?.[1];
  const parent = parents.indexOf(os.path.dirname(root));
  return [suffix === undefined ? 0 : Number(suffix), parent];
}

/**
 * Mounts of CircuitPython drives on macOS and Linux, found by listing the parent
 * directory instead of probing `CIRCUITPY 1` … `CIRCUITPY N`. Listing has no bound
 * to choose (any N is a guess that silently hides board N+1), and it reads only
 * names, so it cannot hang on another mount the way a probe of a dead path can.
 * A failed listing falls back to the plain label, which is the common case.
 */
async function posixRoots(os: OsInfo, options: DriveOptions): Promise<string[]> {
  const parents = volumeParents(os);
  const listed = await Promise.all(
    parents.map(async (parent) => {
      try {
        const entries = await withDeadline(
          options.io.readdir(parent),
          options.probeTimeoutMs,
          parent,
        );
        return entries
          .filter((e) => POSIX_LABEL.test(e.name))
          .map((e) => os.path.join(parent, e.name));
      } catch {
        return [];
      }
    }),
  );
  const roots = [...new Set([...volumeCandidates(os), ...listed.flat()])];
  return roots.sort((a, b) => {
    const [na, pa] = volumeOrder(os, parents, a);
    const [nb, pb] = volumeOrder(os, parents, b);
    return na - nb || pa - pb || a.localeCompare(b);
  });
}

export function parseBootOut(text: string): Omit<CircuitPyVolume, 'path'> | undefined {
  if (!text.includes('CircuitPython')) return undefined;
  const version = /CircuitPython\s+(\d+\.\d+\.\d+\S*)/.exec(text)?.[1];
  const boardId = /^Board ID:\s*(\S+)/m.exec(text)?.[1];
  return { ...(version ? { version } : {}), ...(boardId ? { boardId } : {}) };
}

async function probe(
  os: OsInfo,
  root: string,
  options: DriveOptions,
): Promise<CircuitPyVolume | undefined> {
  const file = os.path.join(root, 'boot_out.txt');
  try {
    const text = await withDeadline(options.io.readFile(file), options.probeTimeoutMs, file);
    const parsed = parseBootOut(text);
    return parsed ? { path: root, ...parsed } : undefined;
  } catch {
    if (os.platform === 'win32') return undefined;
    // A POSIX mount point carries the label in its name, so the volume is known
    // even when boot_out.txt cannot be read.
    try {
      const stat = await withDeadline(options.io.stat(root), options.probeTimeoutMs, root);
      return stat.isDirectory() ? { path: root } : undefined;
    } catch {
      return undefined;
    }
  }
}

/** Probed side by side, so one dead drive costs one deadline rather than one each. */
export async function detectVolumes(
  os: OsInfo,
  options: DriveOptions = DEFAULT_DRIVE_OPTIONS,
): Promise<CircuitPyVolume[]> {
  // Windows needs no equivalent: every letter is probed by boot_out.txt, so two
  // boards that share the label CIRCUITPY at E: and F: are both found, in letter order.
  const roots = os.platform === 'win32' ? volumeCandidates(os) : await posixRoots(os, options);
  const found = await Promise.all(roots.map((root) => probe(os, root, options)));
  return found.filter((v): v is CircuitPyVolume => v !== undefined);
}

function within(os: OsInfo, volume: string, remotePath: string): string {
  const target = os.path.join(volume, ...remotePath.split('/').filter((s) => s.length > 0));
  if (!isInside(target, volume, os.path)) {
    throw new EmbeddedError('PATH_NOT_ALLOWED', `\`${remotePath}\` leaves the drive.`, {
      remediation: ['Pass a path on the drive.'],
      details: { volume, remotePath },
    });
  }
  return target;
}

export interface DriveEntry {
  name: string;
  isDirectory: boolean;
}

export async function listVolume(
  os: OsInfo,
  volume: string,
  remotePath: string,
  options: DriveOptions = DEFAULT_DRIVE_OPTIONS,
): Promise<DriveEntry[]> {
  const dir = within(os, volume, remotePath);
  try {
    const entries = await withDeadline(options.io.readdir(dir), options.probeTimeoutMs, dir);
    return entries.map((e) => ({ name: e.name, isDirectory: e.isDirectory() }));
  } catch (err) {
    if (err instanceof DriveTimeout) throw deadError(volume, err);
    throw new EmbeddedError('TOOL_FAILED', `Could not list \`${dir}\`.`, {
      remediation: ['Check the path with mpy_ls on the drive root.'],
      details: { volume, remotePath },
      cause: err,
    });
  }
}

export interface DriveCopy {
  local: string;
  tree: LocalTree;
  volume: string;
  /** Where on the drive; empty for its root. */
  remotePath: string;
  name: string;
}

async function isDirectory(io: DriveIo, target: string, ms: number): Promise<boolean> {
  try {
    return (await withDeadline(io.stat(target), ms, target)).isDirectory();
  } catch (err) {
    if (err instanceof DriveTimeout) throw err;
    return false;
  }
}

/** Follows `cp`: an existing directory receives the item, anything else is its new name. */
async function landingPath(os: OsInfo, copy: DriveCopy, options: DriveOptions): Promise<string> {
  const target = within(os, copy.volume, copy.remotePath);
  const intoExisting = await isDirectory(options.io, target, options.probeTimeoutMs);
  return intoExisting ? os.path.join(target, copy.name) : target;
}

/** Copies to the drive, returning the files written relative to the volume. */
export async function copyToVolume(
  os: OsInfo,
  copy: DriveCopy,
  options: DriveOptions = DEFAULT_DRIVE_OPTIONS,
): Promise<string[]> {
  const { io } = options;
  const written: string[] = [];
  const plan =
    copy.tree.kind === 'file' ? [''] : copy.tree.relativeFiles.map((relative) => relative);
  const budget = options.copyTimeoutMs + copy.tree.bytes / DRIVE_BYTES_PER_MS;

  try {
    const landing = await landingPath(os, copy, options);
    for (const relative of plan) {
      const parts = relative.split('/').filter((s) => s.length > 0);
      const from = os.path.join(copy.local, ...parts);
      const to = os.path.join(landing, ...parts);
      await withDeadline(io.mkdir(os.path.dirname(to)), budget, to);
      await withDeadline(io.copyFile(from, to), budget, to);
      await withDeadline(io.flush(to), budget, to);
      written.push(os.path.relative(copy.volume, to));
    }
    return written;
  } catch (err) {
    if (err instanceof DriveTimeout) throw deadError(copy.volume, err);
    throw new EmbeddedError('FLASH_FAILED', `Copying to \`${copy.volume}\` failed.`, {
      hint: err instanceof Error ? err.message : String(err),
      remediation: [
        'The drive may be full, or read-only because boot.py remounted it for the program.',
        'Run mpy_ls to see what arrived.',
      ],
      details: { volume: copy.volume, written },
      cause: err,
    });
  }
}
