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

import fs from 'node:fs/promises';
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
