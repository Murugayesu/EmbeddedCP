/**
 * Measuring a local file or folder before it is copied off this machine.
 *
 * `resolveInsideRoots` proves the top-level path is inside a project root, but
 * both copy tools recurse by themselves and follow symlinks as they go:
 * `mpremote fs cp -r` through `os.path.isdir`, `scp -r` through `stat`. A link
 * inside an allowed folder pointing at `~/.ssh` would therefore leave the machine
 * with the check still satisfied, so the tree is walked here first. A link whose
 * target is outside every root is refused. A link to a directory is refused even
 * inside a root, since either tool would recurse through a cycle forever.
 *
 * Shared with the Raspberry Pi adapter, which faces the same problem with scp.
 */

import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EmbeddedError } from '../../core/errors.js';
import { resolveInsideRoots } from '../arduino/index.js';

export interface LocalTree {
  kind: 'file' | 'directory';
  files: number;
  bytes: number;
  /** Paths of every file relative to the top, `/`-separated. Empty for a single file. */
  relativeFiles: string[];
  /**
   * Every sub-directory, `/`-separated, empty ones included: an empty `.git/` or a folder
   * named with a newline carries no file, but a recursive copy still creates it.
   */
  relativeDirs?: string[];
}

export interface TreeLimits {
  maxFiles: number;
  maxBytes: number;
}

export interface LocalSnapshot {
  source: string;
  tree: LocalTree;
  cleanup(): Promise<void>;
}

/**
 * The copy tools recurse over a path after validation. Give them a private,
 * bounded copy instead so a changed source tree cannot alter what reaches the
 * board or the Pi. Each source file is resolved again and read from a checked
 * handle; the destination contains only names from the validated tree.
 */
export async function snapshotLocalTree(
  source: string,
  roots: readonly string[],
  tree: LocalTree,
  limits: TreeLimits,
  signal?: AbortSignal,
): Promise<LocalSnapshot> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'embedded-mcp-copy-'));
  const snapshot = path.join(directory, path.basename(source));
  const directories = tree.kind === 'directory' ? ['', ...(tree.relativeDirs ?? [])] : [];
  try {
    if (process.platform !== 'win32') await fs.chmod(directory, 0o700);
    if (tree.kind === 'directory') {
      await fs.mkdir(snapshot, { mode: 0o700 });
      for (const relative of tree.relativeDirs ?? []) {
        await fs.mkdir(path.join(snapshot, relative), { recursive: true, mode: 0o700 });
      }
    }
    let bytes = 0;
    for (const relative of tree.kind === 'file' ? [''] : tree.relativeFiles) {
      signal?.throwIfAborted();
      const from = relative ? path.join(source, relative) : source;
      const to = relative ? path.join(snapshot, relative) : snapshot;
      bytes += await copyCheckedFile(from, to, roots, limits.maxBytes - bytes, signal);
      assertWithin(bytes, tree.kind === 'file' ? 1 : tree.relativeFiles.length, limits, source);
    }
    const captured = await scanLocalTree(snapshot, [directory], limits);
    if (
      captured.kind !== tree.kind ||
      captured.relativeFiles.length !== tree.relativeFiles.length ||
      captured.relativeFiles.some((name) => !tree.relativeFiles.includes(name))
    ) {
      throw new EmbeddedError('ARTIFACT_INVALID', 'The source tree changed while it was copied.', {
        remediation: ['Stop modifying the source folder and try again.'],
      });
    }
    if (process.platform !== 'win32') {
      for (const relative of [...directories].reverse()) {
        const original = relative ? path.join(source, relative) : source;
        const checked = await resolveInsideRoots(original, roots, { label: 'source directory' });
        if (checked !== path.resolve(original)) {
          throw new EmbeddedError(
            'PATH_NOT_ALLOWED',
            `\`${original}\` changed while it was copied.`,
            {
              remediation: ['Stop modifying the source folder and try again.'],
            },
          );
        }
        const stat = await fs.stat(checked);
        if (!stat.isDirectory()) throw notRegular(original);
        await fs.chmod(path.join(snapshot, relative), stat.mode & 0o777);
      }
    }
    return {
      source: snapshot,
      tree: captured,
      cleanup: () => removeSnapshot(directory, snapshot, directories),
    };
  } catch (err) {
    await removeSnapshot(directory, snapshot, directories);
    throw err;
  }
}

async function removeSnapshot(
  directory: string,
  snapshot: string,
  directories: readonly string[],
): Promise<void> {
  if (process.platform !== 'win32') {
    for (const relative of directories) {
      await fs.chmod(path.join(snapshot, relative), 0o700).catch(() => undefined);
    }
  }
  await fs.rm(directory, { recursive: true, force: true });
}

async function copyCheckedFile(
  from: string,
  to: string,
  roots: readonly string[],
  remaining: number,
  signal?: AbortSignal,
): Promise<number> {
  const target = await resolveInsideRoots(from, roots, { label: 'source file' });
  if (target !== path.resolve(from)) {
    const hidden = await hiddenTarget(target, roots);
    if (hidden) throw linkedHidden(from, hidden);
  }
  const before = await fs.stat(target);
  if (!before.isFile()) throw notRegular(from);
  const input = await fs.open(target, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const opened = await input.stat();
    if (
      !opened.isFile() ||
      opened.dev !== before.dev ||
      opened.ino !== before.ino ||
      (await fs.realpath(from)) !== target
    ) {
      throw new EmbeddedError('PATH_NOT_ALLOWED', `\`${from}\` changed while it was checked.`, {
        remediation: ['Stop modifying the source folder and try again.'],
      });
    }
    const output = await fs.open(to, 'wx', 0o600);
    try {
      const buffer = Buffer.allocUnsafe(64 * 1024);
      let bytes = 0;
      for (;;) {
        signal?.throwIfAborted();
        const read = await input.read(buffer, 0, buffer.length, null);
        if (read.bytesRead === 0) break;
        bytes += read.bytesRead;
        if (bytes > remaining) assertWithin(bytes, 1, { maxFiles: 1, maxBytes: remaining }, from);
        await output.writeFile(buffer.subarray(0, read.bytesRead));
      }
      const after = await input.stat();
      if (after.size !== opened.size || after.mtimeMs !== opened.mtimeMs) {
        throw new EmbeddedError('ARTIFACT_INVALID', `\`${from}\` changed while it was copied.`, {
          remediation: ['Stop modifying the source folder and try again.'],
        });
      }
      if (process.platform !== 'win32') await output.chmod(opened.mode & 0o777);
      return bytes;
    } finally {
      await output.close();
    }
  } finally {
    await input.close();
  }
}

export async function scanLocalTree(
  top: string,
  roots: readonly string[],
  limits: TreeLimits,
): Promise<LocalTree> {
  const stat = await fs.stat(top);
  if (stat.isFile()) {
    assertWithin(stat.size, 1, limits, top);
    return { kind: 'file', files: 1, bytes: stat.size, relativeFiles: [] };
  }
  if (!stat.isDirectory()) throw notRegular(top);

  const tree: LocalTree = {
    kind: 'directory',
    files: 0,
    bytes: 0,
    relativeFiles: [],
    relativeDirs: [],
  };
  const pending = [''];
  for (let relative = pending.pop(); relative !== undefined; relative = pending.pop()) {
    const entries = await fs.readdir(path.join(top, relative), { withFileTypes: true });
    for (const entry of entries) {
      const child = relative === '' ? entry.name : `${relative}/${entry.name}`;
      const full = path.join(top, child);
      if (entry.isDirectory()) {
        tree.relativeDirs?.push(child);
        pending.push(child);
        continue;
      }
      if (entry.isSymbolicLink()) {
        const target = await resolveInsideRoots(full, roots, { label: 'linked file' });
        if ((await fs.stat(target)).isDirectory()) throw linkedDirectory(full);
        // The link's own name is checked by callers that refuse hidden files; its
        // target may be `.env` under a harmless name.
        const hidden = await hiddenTarget(target, roots);
        if (hidden) throw linkedHidden(full, hidden);
      } else if (!entry.isFile()) {
        throw notRegular(full);
      }
      tree.files += 1;
      tree.bytes += (await fs.stat(full)).size;
      tree.relativeFiles.push(child);
      assertWithin(tree.bytes, tree.files, limits, top);
    }
  }
  return tree;
}

/** The first hidden segment of the target below the root that contains it, if any. */
async function hiddenTarget(target: string, roots: readonly string[]): Promise<string | undefined> {
  for (const root of roots) {
    const real = await fs.realpath(root).catch(() => root);
    const relative = path.relative(real, target);
    if (relative.startsWith('..') || path.isAbsolute(relative)) continue;
    return relative.split(path.sep).find((segment) => segment.startsWith('.'));
  }
  return undefined;
}

function linkedHidden(link: string, segment: string): EmbeddedError {
  return new EmbeddedError(
    'NEVER_ALLOWED',
    `\`${link}\` is a link to a hidden path (\`${segment}\`).`,
    {
      hint: 'A link with an ordinary name would carry a file such as .env off this machine.',
      remediation: [
        'Remove the link, or copy the real file under its own name if it should leave.',
      ],
      details: { path: link, hidden: segment },
    },
  );
}

function assertWithin(bytes: number, files: number, limits: TreeLimits, top: string): void {
  if (files <= limits.maxFiles && bytes <= limits.maxBytes) return;
  throw new EmbeddedError(
    'SIZE_OVERFLOW',
    `\`${top}\` is larger than this tool will copy (${limits.maxFiles} files, ${limits.maxBytes} bytes).`,
    {
      hint: 'A folder this large is usually a virtual environment or build output, not the program.',
      remediation: ['Pass the folder that holds only the program to copy.'],
      details: { files, bytes, ...limits },
    },
  );
}

function linkedDirectory(link: string): EmbeddedError {
  return new EmbeddedError(
    'PATH_NOT_ALLOWED',
    `\`${link}\` is a link to a directory, which the copy would follow.`,
    {
      hint: 'A link back to a parent directory makes a recursive copy run forever.',
      remediation: ['Remove the link, or pass a folder that does not contain it.'],
      details: { path: link },
    },
  );
}

function notRegular(file: string): EmbeddedError {
  return new EmbeddedError('INVALID_ARGUMENT', `\`${file}\` is not a regular file or folder.`, {
    remediation: ['Pass a normal file or folder. Sockets and device files cannot be copied.'],
    details: { path: file },
  });
}
