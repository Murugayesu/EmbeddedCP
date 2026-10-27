/**
 * The allowed-root check.
 *
 * The symlink case is the reason this resolves both sides: a link planted inside
 * an allowed root is the cheapest way to make a naive prefix check hand out the
 * whole filesystem. On Windows the link is a directory junction, which an
 * unprivileged user can create and `fs.realpath` follows the same way.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resolveInsideRoots } from '../../../../src/adapters/arduino/paths.js';
import { isEmbeddedError } from '../../../../src/core/errors.js';
import { makeDirLink } from '../../../helpers/dir-link.js';
import { tempDir } from './helpers.js';

let root: string;
let outside: string;
let sketch: string;
let escapeLink: string;

beforeAll(async () => {
  root = await tempDir('embedded-mcp-roots-');
  outside = await tempDir('embedded-mcp-outside-');
  sketch = path.join(root, 'Blink');
  await fs.mkdir(sketch, { recursive: true });
  await fs.writeFile(path.join(sketch, 'Blink.ino'), 'void setup(){} void loop(){}\n');
  await fs.writeFile(path.join(outside, 'secret.txt'), 'private\n');

  escapeLink = path.join(root, 'escape');
  await makeDirLink(outside, escapeLink);
});

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
  await fs.rm(outside, { recursive: true, force: true });
});

async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  await expect(promise).rejects.toSatisfy(
    (err: unknown) => isEmbeddedError(err) && err.code === code,
  );
}

describe('resolveInsideRoots', () => {
  it('accepts a path inside a root and returns it resolved', async () => {
    await expect(resolveInsideRoots(sketch, [root], { label: 'sketch' })).resolves.toBe(sketch);
  });

  it('accepts the root itself', async () => {
    await expect(resolveInsideRoots(root, [root], { label: 'sketch' })).resolves.toBe(root);
  });

  it('rejects a path outside every root with PATH_NOT_ALLOWED', async () => {
    await expectCode(resolveInsideRoots(outside, [root], { label: 'sketch' }), 'PATH_NOT_ALLOWED');
  });

  it('rejects traversal out of a root', async () => {
    await expectCode(
      resolveInsideRoots(path.join(root, '..', path.basename(outside)), [root], {
        label: 'sketch',
      }),
      'PATH_NOT_ALLOWED',
    );
  });

  it('rejects a symlink that escapes the root, even though its path is inside', async () => {
    const throughLink = path.join(escapeLink, 'secret.txt');
    expect(throughLink.startsWith(root)).toBe(true);
    await expectCode(
      resolveInsideRoots(throughLink, [root], { label: 'sketch' }),
      'PATH_NOT_ALLOWED',
    );
  });

  it('fails with NO_ALLOWED_ROOTS when nothing is configured, and says how to fix it', async () => {
    await expect(resolveInsideRoots(sketch, [], { label: 'sketch' })).rejects.toSatisfy(
      (err: unknown) =>
        isEmbeddedError(err, 'NO_ALLOWED_ROOTS') &&
        (err.remediation ?? []).some((step) => step.includes('EMBEDDED_MCP_PROJECT_ROOTS')),
    );
  });

  it('fails with PROJECT_NOT_FOUND for a path that must exist but does not', async () => {
    await expectCode(
      resolveInsideRoots(path.join(root, 'NoSuchSketch'), [root], { label: 'sketch' }),
      'PROJECT_NOT_FOUND',
    );
  });

  it('allows a path that does not exist yet when it is about to be created', async () => {
    const buildPath = path.join(root, 'build', 'uno');
    await expect(
      resolveInsideRoots(buildPath, [root], { label: 'buildPath', mustExist: false }),
    ).resolves.toBe(buildPath);
  });

  it('still contains a not-yet-created path to the roots', async () => {
    await expectCode(
      resolveInsideRoots(path.join(outside, 'build'), [root], {
        label: 'buildPath',
        mustExist: false,
      }),
      'PATH_NOT_ALLOWED',
    );
  });

  it('rejects a null byte before touching the filesystem', async () => {
    await expectCode(
      resolveInsideRoots(`${sketch}\0.ino`, [root], { label: 'sketch' }),
      'INVALID_ARGUMENT',
    );
  });
});
