/**
 * The containment test underneath every path a tool accepts.
 *
 * Its two failure directions are not equal. Refusing a legitimate child is an
 * annoyance; accepting a path outside the root is an escape. These pin both, for
 * win32 from any host via `path.win32`, since a separator or drive-letter rule
 * that is right on one platform is the classic way the other one breaks.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isInside, resolveInsideRoots } from '../../../../src/adapters/arduino/paths.js';
import { tempDir } from './helpers.js';

describe('isInside on win32', () => {
  const w = path.win32;

  it('accepts a child whose name begins with two dots', () => {
    expect(isInside('C:\\proj\\..foo', 'C:\\proj', w)).toBe(true);
    expect(isInside('C:\\proj\\..foo\\Blink', 'C:\\proj', w)).toBe(true);
    expect(isInside('C:\\proj\\...', 'C:\\proj', w)).toBe(true);
  });

  it('accepts the root itself, including a different-case drive letter', () => {
    expect(isInside('C:\\proj', 'C:\\proj', w)).toBe(true);
    expect(isInside('c:\\proj', 'C:\\proj', w)).toBe(true);
  });

  it('treats the drive letter case-insensitively for a child', () => {
    expect(isInside('c:\\proj\\Blink', 'C:\\proj', w)).toBe(true);
    expect(isInside('C:\\proj\\Blink', 'c:\\proj', w)).toBe(true);
  });

  it('refuses the parent and anything reached through it', () => {
    expect(isInside('C:\\', 'C:\\proj', w)).toBe(false);
    expect(isInside('C:\\other', 'C:\\proj', w)).toBe(false);
  });

  it('refuses a sibling that merely shares the root as a prefix', () => {
    expect(isInside('C:\\project', 'C:\\proj', w)).toBe(false);
    expect(isInside('C:\\proj..foo', 'C:\\proj', w)).toBe(false);
  });

  it('refuses a different drive, where no relative path exists', () => {
    expect(isInside('D:\\proj\\Blink', 'C:\\proj', w)).toBe(false);
    expect(isInside('d:\\proj', 'C:\\proj', w)).toBe(false);
  });

  it('refuses a UNC share from a drive root and the reverse', () => {
    expect(isInside('\\\\server\\share\\proj', 'C:\\proj', w)).toBe(false);
    expect(isInside('C:\\proj', '\\\\server\\share\\proj', w)).toBe(false);
  });

  it('accepts a child of a UNC root', () => {
    expect(isInside('\\\\server\\share\\proj\\Blink', '\\\\server\\share\\proj', w)).toBe(true);
  });
});

describe('isInside on posix', () => {
  const p = path.posix;

  it('accepts a child whose name begins with two dots', () => {
    expect(isInside('/home/u/proj/..foo', '/home/u/proj', p)).toBe(true);
  });

  it('accepts the root and refuses its parent and siblings', () => {
    expect(isInside('/home/u/proj', '/home/u/proj', p)).toBe(true);
    expect(isInside('/home/u', '/home/u/proj', p)).toBe(false);
    expect(isInside('/home/u/project', '/home/u/proj', p)).toBe(false);
  });

  it('is case-sensitive, as the filesystem usually is', () => {
    expect(isInside('/home/u/Proj/x', '/home/u/proj', p)).toBe(false);
  });
});

describe('resolveInsideRoots with a real ..-prefixed folder', () => {
  let root: string;

  beforeAll(async () => {
    root = await tempDir('embedded-mcp-is-inside-');
    await fs.mkdir(path.join(root, '..foo', 'Blink'), { recursive: true });
  });

  afterAll(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('accepts a sketch inside a folder named ..foo', async () => {
    const sketch = path.join(root, '..foo', 'Blink');
    await expect(resolveInsideRoots(sketch, [root], { label: 'sketch' })).resolves.toBe(sketch);
  });
});
