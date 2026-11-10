/**
 * The allowed-root check for every filesystem path a tool accepts.
 *
 * Tool arguments are attacker-shaped input: the model composes them from a
 * conversation the user does not fully control. `arduino-cli compile` reads a
 * directory and writes a build tree, so an unchecked path is both an exfiltration
 * and a clobbering primitive. Containment is therefore decided on the
 * `fs.realpath` of both sides, which is what makes a symlink planted inside an
 * allowed root fail instead of silently escaping it.
 */

import type { FileHandle } from 'node:fs/promises';
import fs from 'node:fs/promises';
import path from 'node:path';
import { EmbeddedError } from './errors.js';

export interface PathCheckOptions {
  /** Names the argument in the error message, e.g. 'sketch'. */
  label: string;
  /**
   * False for a path the tool is about to create, such as a build directory.
   * Only the existing ancestors of such a path can be resolved, and the
   * non-existent tail carries no symlinks by definition.
   */
  mustExist?: boolean;
}

/**
 * Resolves `candidate` and proves it sits inside one of `roots`.
 *
 * Returns the fully resolved path, which is what should be handed to the CLI:
 * passing the resolved form means the command runs against the same inode the
 * check approved, closing the window between the two.
 */
export async function resolveInsideRoots(
  candidate: string,
  roots: readonly string[],
  options: PathCheckOptions,
): Promise<string> {
  const { label, mustExist = true } = options;

  if (typeof candidate !== 'string' || candidate.trim().length === 0) {
    throw new EmbeddedError('INVALID_ARGUMENT', `The \`${label}\` path is empty.`, {
      remediation: [`Pass the full path to the ${label}.`],
    });
  }
  if (candidate.includes('\0')) {
    throw new EmbeddedError('INVALID_ARGUMENT', `The \`${label}\` path contains a null byte.`, {
      remediation: ['Remove the null byte from the path.'],
    });
  }

  if (roots.length === 0) {
    throw new EmbeddedError(
      'NO_ALLOWED_ROOTS',
      'No project directories are configured, so this server may not read or build anything.',
      {
        hint: 'Every path argument must sit inside a configured project directory.',
        remediation: [
          'Set EMBEDDED_MCP_PROJECT_ROOTS to the folder holding your sketches, for example ' +
            'EMBEDDED_MCP_PROJECT_ROOTS=~/Documents/Arduino',
          'Or start the server with --allowed-root <folder>. Several may be given.',
          'Restart the MCP host afterwards so it picks up the new environment.',
        ],
        details: { argument: label },
      },
    );
  }

  const resolvedRoots = await resolveRoots(roots);
  const { resolved, existed } = await realpathOrNearest(path.resolve(candidate));

  if (mustExist && !existed) {
    throw new EmbeddedError('PROJECT_NOT_FOUND', `No ${label} exists at \`${resolved}\`.`, {
      remediation: [
        'Check the path for a typo.',
        'An Arduino sketch folder must contain a .ino file with the same name as the folder.',
      ],
      details: { argument: label, path: resolved },
    });
  }

  const root = resolvedRoots.find((r) => isInside(resolved, r.real));
  if (!root) {
    throw new EmbeddedError(
      'PATH_NOT_ALLOWED',
      `The ${label} \`${resolved}\` is outside every configured project directory.`,
      {
        hint:
          resolved === path.resolve(candidate)
            ? undefined
            : `\`${candidate}\` resolves to \`${resolved}\`, which is what is checked.`,
        remediation: [
          `Move the ${label} inside one of: ${resolvedRoots.map((r) => r.real).join(', ')}`,
          'Or add its folder to EMBEDDED_MCP_PROJECT_ROOTS, then restart the MCP host.',
        ],
        details: {
          argument: label,
          path: resolved,
          allowedRoots: resolvedRoots.map((r) => r.real),
        },
      },
    );
  }

  return resolved;
}

export interface CreatedFile {
  /** The fully resolved path of the new file. */
  path: string;
  /** Write through this and close it. It stays on this file whatever the path does next. */
  handle: FileHandle;
}

/** The two steps a directory can be swapped around, so tests can do it at those moments. */
export type CreateIo = Pick<typeof fs, 'mkdir' | 'open'>;

/**
 * Creates a new file inside the roots and hands back an open handle to it.
 *
 * `resolveInsideRoots` proves a path at one moment, and a file is written at a
 * later one. Anything already at the final name, a link included, is refused before
 * the open. POSIX O_EXCL would refuse a link there anyway, but on Windows an exclusive
 * open follows one, even a dangling one, and creates its target outside the roots.
 *
 * That check and the open are still two steps, and a directory above the final name
 * can be swapped for a link at any point. Node has no openat, so the path cannot be
 * pinned while opening. Instead the parent is resolved again after it is created, and
 * once the file exists it is proved to be inside the roots before any byte goes into
 * it: the handle being checked is the file itself, so what is checked is what gets
 * written.
 *
 * A race can therefore still leave a trace, never content: an empty directory from
 * the `mkdir`, an empty file where a swap moved it to, or on Windows an empty file at
 * the target of a link planted between the check and the open. That trace stays.
 * Removing it would be an unlink by path outside the roots, which someone able to
 * swap the directory once could swap again and aim at another file.
 *
 * Refuses an existing file with INVALID_ARGUMENT, whatever it is.
 */
export async function createInsideRoots(
  candidate: string,
  roots: readonly string[],
  options: { label: string },
  io: CreateIo = fs,
): Promise<CreatedFile> {
  const { label } = options;
  const target = await resolveInsideRoots(candidate, roots, { label, mustExist: false });
  await io.mkdir(path.dirname(target), { recursive: true });
  const parent = await resolveInsideRoots(path.dirname(target), roots, { label });
  const file = path.join(parent, path.basename(target));

  const exists = () =>
    new EmbeddedError('INVALID_ARGUMENT', `A file already exists at \`${file}\`.`, {
      remediation: ['Choose a new filename; this never overwrites an existing file.'],
      details: { argument: label, path: file },
    });
  if (
    await fs.lstat(file).then(
      () => true,
      () => false,
    )
  ) {
    throw exists();
  }

  let handle: FileHandle;
  try {
    handle = await io.open(file, 'wx');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    throw exists();
  }
  try {
    await proveInsideRoots(handle, file, roots, label);
  } catch (err) {
    await handle.close().catch(() => undefined);
    throw err;
  }
  return { path: file, handle };
}

/** Throws unless the open file is the one at `file`, and that resolves inside the roots. */
async function proveInsideRoots(
  handle: FileHandle,
  file: string,
  roots: readonly string[],
  label: string,
): Promise<void> {
  const moved = () =>
    new EmbeddedError('PATH_NOT_ALLOWED', `The ${label} moved while it was being created.`, {
      hint: 'A directory on the path was replaced at the same moment. Nothing was written.',
      remediation: ['Check that nothing else is changing this folder, then try again.'],
      details: { argument: label, path: file },
    });

  // Compared as bigints because an NTFS file id does not fit in a double.
  const opened = await handle.stat({ bigint: true });
  let real: string;
  let same: boolean;
  try {
    real = await fs.realpath(file);
    const onDisk = await fs.lstat(real, { bigint: true });
    same = onDisk.ino === opened.ino && onDisk.dev === opened.dev;
  } catch {
    throw moved();
  }
  if (!same) throw moved();
  await resolveInsideRoots(real, roots, { label });
}

interface ResolvedRoot {
  configured: string;
  real: string;
}

/**
 * A root that cannot be resolved is kept in its `path.resolve` form.
 *
 * It can never contain anything, so it never widens access; keeping it means the
 * "outside every project directory" message still names every directory the user
 * configured rather than silently omitting the broken one.
 */
async function resolveRoots(roots: readonly string[]): Promise<ResolvedRoot[]> {
  return Promise.all(
    roots.map(async (configured) => {
      const absolute = path.resolve(configured);
      try {
        return { configured, real: await fs.realpath(absolute) };
      } catch {
        return { configured, real: absolute };
      }
    }),
  );
}

/**
 * Resolves as much of `absolute` as exists on disk.
 *
 * `path.resolve` has already collapsed `..`, so the unresolved tail is a plain
 * sequence of names with no traversal left in it.
 */
async function realpathOrNearest(
  absolute: string,
): Promise<{ resolved: string; existed: boolean }> {
  const tail: string[] = [];
  let current = absolute;

  for (;;) {
    try {
      const real = await fs.realpath(current);
      return { resolved: path.join(real, ...tail.reverse()), existed: tail.length === 0 };
    } catch {
      const parent = path.dirname(current);
      // Reached the filesystem root without finding anything that exists.
      if (parent === current) return { resolved: absolute, existed: false };
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

/**
 * Whether `candidate` is `root` or something beneath it.
 *
 * Only a whole `..` segment means "outside": a child genuinely named `..foo` is
 * inside, and a bare prefix test would refuse it. An empty relative path is the
 * root itself, which on win32 includes a different-case spelling (`c:\` against
 * `C:\`). `path.relative` returns an absolute path when no relative one exists,
 * as between two drive letters or a drive and a UNC share; that is outside.
 *
 * `pathApi` defaults to the host's because both arguments are real filesystem
 * paths; it is a parameter so win32 behaviour can be tested from any host.
 */
export function isInside(
  candidate: string,
  root: string,
  pathApi: path.PlatformPath = path,
): boolean {
  const relative = pathApi.relative(root, candidate);
  if (relative === '') return true;
  if (pathApi.isAbsolute(relative)) return false;
  return relative !== '..' && !relative.startsWith(`..${pathApi.sep}`);
}
