/**
 * Creating a directory link on any host, for tests of the allowed-root check.
 *
 * Those tests need a link inside a root that resolves outside it. A POSIX
 * symlink is the natural way to plant one, but on Windows `fs.symlink` needs
 * administrator rights or Developer Mode and fails with EPERM for an ordinary
 * user, which is how CI and most contributors run. A directory junction needs no
 * privilege and `fs.realpath` follows it like a symlink, so it exercises the same
 * escape. Junctions can only point at directories, which is why this helper
 * takes a directory and nothing else.
 */

import fs from 'node:fs/promises';
import path from 'node:path';

/** Makes `link` resolve to the directory `target`: a symlink on POSIX, a junction on Windows. */
export async function makeDirLink(target: string, link: string): Promise<void> {
  // A relative symlink target is read from the link's own directory, but Node
  // resolves a relative junction target against the working directory. Requiring
  // an absolute target keeps the two branches meaning the same thing.
  if (!path.isAbsolute(target)) {
    throw new Error(`makeDirLink needs an absolute target, got ${target}`);
  }
  if (process.platform === 'win32') {
    await fs.symlink(target, link, 'junction');
    return;
  }
  await fs.symlink(target, link);
}
