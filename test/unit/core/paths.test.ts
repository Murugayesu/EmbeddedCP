/**
 * Creating a file inside the roots, against a path that changes underneath it.
 *
 * The race this guards against cannot be won on demand, so the swap is done at the
 * exact moment it matters, through the injected `mkdir` and `open`. A directory on
 * the path becomes a link out of the root, and the only thing that counts is that
 * no content reaches the outside.
 */

import { existsSync } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CreateIo } from '../../../src/core/paths.js';
import { createInsideRoots } from '../../../src/core/paths.js';
import { makeDirLink } from '../../helpers/dir-link.js';

let tmp: string;
let root: string;
let outside: string;
const label = 'test file';

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'create-inside-')));
  root = path.join(tmp, 'root');
  outside = path.join(tmp, 'outside');
  await fs.mkdir(path.join(root, 'sub'), { recursive: true });
  await fs.mkdir(outside);
});

afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

/** Replaces root/sub with a link to the outside folder, as an attacker would. */
async function swapSubForLink(): Promise<void> {
  await fs.rename(path.join(root, 'sub'), path.join(root, 'sub-old'));
  await makeDirLink(outside, path.join(root, 'sub'));
}

const code = (err: unknown) => (err as { code?: string }).code;

async function failure(run: Promise<unknown>): Promise<unknown> {
  return run.then(
    () => {
      throw new Error('expected this to be refused');
    },
    (err: unknown) => err,
  );
}

describe('createInsideRoots', () => {
  it('creates a new file and hands back a handle that writes to it', async () => {
    const target = path.join(root, 'sub', 'out.csv');
    const created = await createInsideRoots(target, [root], { label });
    await created.handle.writeFile('a,b\n', 'utf8');
    await created.handle.close();
    expect(created.path).toBe(target);
    expect(await fs.readFile(target, 'utf8')).toBe('a,b\n');
  });

  it('creates missing folders inside the root', async () => {
    const target = path.join(root, 'new', 'deep', 'out.csv');
    const created = await createInsideRoots(target, [root], { label });
    await created.handle.close();
    expect(existsSync(target)).toBe(true);
  });

  it('refuses a path outside the roots and creates nothing there', async () => {
    const target = path.join(outside, 'new', 'out.csv');
    const err = await failure(createInsideRoots(target, [root], { label }));
    expect(code(err)).toBe('PATH_NOT_ALLOWED');
    expect(await fs.readdir(outside)).toEqual([]);
  });

  it('refuses a parent that is already a link out of the root', async () => {
    await swapSubForLink();
    const err = await failure(
      createInsideRoots(path.join(root, 'sub', 'out.csv'), [root], { label }),
    );
    expect(code(err)).toBe('PATH_NOT_ALLOWED');
    expect(await fs.readdir(outside)).toEqual([]);
  });

  it('refuses an existing file and leaves it unchanged', async () => {
    const target = path.join(root, 'sub', 'out.csv');
    await fs.writeFile(target, 'keep');
    const err = await failure(createInsideRoots(target, [root], { label }));
    expect(code(err)).toBe('INVALID_ARGUMENT');
    expect(await fs.readFile(target, 'utf8')).toBe('keep');
  });

  it('refuses a dangling link at the final path, which a resolve cannot see through', async () => {
    const target = path.join(root, 'sub', 'out');
    await makeDirLink(path.join(outside, 'missing'), target);
    const err = await failure(createInsideRoots(target, [root], { label }));
    expect(code(err)).toBe('INVALID_ARGUMENT');
    expect(await fs.readdir(outside)).toEqual([]);
  });

  it('refuses before creating anything when a parent is swapped just after the first check', async () => {
    let opens = 0;
    const io: CreateIo = {
      ...fs,
      mkdir: (async (...args: Parameters<typeof fs.mkdir>) => {
        await swapSubForLink();
        return fs.mkdir(...args);
      }) as typeof fs.mkdir,
      open: (async (...args: Parameters<typeof fs.open>) => {
        opens++;
        return fs.open(...args);
      }) as typeof fs.open,
    };
    const err = await failure(
      createInsideRoots(path.join(root, 'sub', 'out.csv'), [root], { label }, io),
    );
    expect(code(err)).toBe('PATH_NOT_ALLOWED');
    // Caught by the second check, so no file ever existed outside, even briefly.
    expect(opens).toBe(0);
    expect(await fs.readdir(outside)).toEqual([]);
  });

  it('refuses when a parent is swapped at the last moment, and writes nothing', async () => {
    let opened: FileHandle | undefined;
    const io: CreateIo = {
      ...fs,
      open: (async (...args: Parameters<typeof fs.open>) => {
        await swapSubForLink();
        opened = await fs.open(...args);
        return opened;
      }) as typeof fs.open,
    };
    const err = await failure(
      createInsideRoots(path.join(root, 'sub', 'out.csv'), [root], { label }, io),
    );
    expect(code(err)).toBe('PATH_NOT_ALLOWED');
    // The open really did land outside; that is the case being proved. An empty
    // trace stays, because unlinking outside the roots by path could be aimed.
    expect(opened).toBeDefined();
    expect(await fs.readdir(outside)).toEqual(['out.csv']);
    expect((await fs.stat(path.join(outside, 'out.csv'))).size).toBe(0);
    expect(opened?.fd).toBe(-1);
  });

  it('refuses when the new file is replaced before it can be checked', async () => {
    const target = path.join(root, 'sub', 'out.csv');
    const io: CreateIo = {
      ...fs,
      open: (async (...args: Parameters<typeof fs.open>) => {
        const handle = await fs.open(...args);
        await fs.rm(target);
        await fs.writeFile(target, 'someone else');
        return handle;
      }) as typeof fs.open,
    };
    const err = await failure(createInsideRoots(target, [root], { label }, io));
    expect(code(err)).toBe('PATH_NOT_ALLOWED');
    // Nothing is ever unlinked, so another writer's file stays.
    expect(await fs.readFile(target, 'utf8')).toBe('someone else');
  });

  it('keeps writing to the checked file when the path changes after it was checked', async () => {
    const target = path.join(root, 'sub', 'out.csv');
    const created = await createInsideRoots(target, [root], { label });
    // Windows will not rename a folder while a file in it is open, so there the swap
    // itself is refused, which is the same guarantee arrived at by the OS.
    const swapped = await swapSubForLink().then(
      () => true,
      (err: unknown) => {
        if (process.platform === 'win32' && code(err) === 'EPERM') return false;
        throw err;
      },
    );
    await created.handle.writeFile('stays inside', 'utf8');
    await created.handle.close();
    expect(await fs.readdir(outside)).toEqual([]);
    const landed = path.join(root, swapped ? 'sub-old' : 'sub', 'out.csv');
    expect(await fs.readFile(landed, 'utf8')).toBe('stays inside');
  });
});
