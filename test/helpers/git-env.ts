/**
 * Running git from a test without reaching the repository the tests live in.
 *
 * `git rebase --exec` and hooks export variables such as `GIT_DIR`, and git obeys
 * those over its working directory. A test that makes a temporary repository would
 * then commit to the project's own, and from a linked worktree its `git init` sets
 * `core.bare` in the config every checkout shares. Both have happened. So the
 * variables are removed for every test run in `vitest.config.ts`, and again here for
 * each command, and git is refused anywhere inside the project.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const projectRoot = fs.realpathSync.native(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..'),
);

interface GitEnvModule {
  GIT_LOCATION_VARIABLES: string[];
  cleanGitEnv(base?: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
}

export const { GIT_LOCATION_VARIABLES, cleanGitEnv } = (await import(
  pathToFileURL(path.join(projectRoot, 'scripts/lib/git-env.mjs')).href
)) as GitEnvModule;

/** Throws unless `cwd` is outside the project, so a wrong path fails loudly. */
export function assertOutsideProject(cwd: string): void {
  // The native form, which returns the case on disk: on APFS and NTFS a path spelled
  // in another case names the same directory and would pass a plain comparison.
  const real = fs.realpathSync.native(cwd);
  if (real === projectRoot || real.startsWith(`${projectRoot}${path.sep}`)) {
    throw new Error(`Refusing to run git in the project itself: ${real}`);
  }
}

/** Runs git in a temporary repository, and nowhere else. */
export function runGit(cwd: string, args: string[], env?: NodeJS.ProcessEnv) {
  assertOutsideProject(cwd);
  return spawnSync('git', args, { cwd, encoding: 'utf8', env: cleanGitEnv(env) });
}
