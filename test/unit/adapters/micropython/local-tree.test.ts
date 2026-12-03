/** A checked tree cannot be redirected outside its allowed root before capture. */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  scanLocalTree,
  snapshotLocalTree,
} from '../../../../src/adapters/micropython/local-tree.js';
import { makeDirLink } from '../../../helpers/dir-link.js';

const LIMITS = { maxFiles: 10, maxBytes: 1024 };

describe('local tree snapshot', () => {
  it.skipIf(process.platform === 'win32')('preserves executable modes for a deploy', async () => {
    // The production callers pass the real path returned by resolveInsideRoots.
    // macOS exposes its temporary directory through /var -> /private/var.
    const root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'embedded-mcp-tree-modes-')),
    );
    try {
      const source = path.join(root, 'program');
      await fs.mkdir(source);
      await fs.chmod(source, 0o755);
      const script = path.join(source, 'start.sh');
      await fs.writeFile(script, 'exit 0\n');
      await fs.chmod(script, 0o755);
      const tree = await scanLocalTree(source, [root], LIMITS);
      const snapshot = await snapshotLocalTree(source, [root], tree, LIMITS);
      try {
        expect((await fs.stat(snapshot.source)).mode & 0o777).toBe(0o755);
        expect((await fs.stat(path.join(snapshot.source, 'start.sh'))).mode & 0o777).toBe(0o755);
      } finally {
        await snapshot.cleanup();
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('refuses a directory replaced with an outside link after scanning', async () => {
    const root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'embedded-mcp-tree-root-')),
    );
    const outside = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'embedded-mcp-tree-outside-')),
    );
    try {
      const child = path.join(root, 'safe');
      await fs.mkdir(child);
      await fs.writeFile(path.join(child, 'app.py'), 'safe\n');
      await fs.writeFile(path.join(outside, 'app.py'), 'secret\n');
      const tree = await scanLocalTree(root, [root], LIMITS);
      await fs.rm(child, { recursive: true });
      await makeDirLink(outside, child);

      await expect(snapshotLocalTree(root, [root], tree, LIMITS)).rejects.toMatchObject({
        code: 'PATH_NOT_ALLOWED',
      });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
      await fs.rm(outside, { recursive: true, force: true });
    }
  });
});
