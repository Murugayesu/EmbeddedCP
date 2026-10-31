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
import { fileURLToPath } from 'node:url';

const projectRoot = fs.realpathSync(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..'),
);

/** What `git rev-parse --local-env-vars` prints: everything that says which repository. */
export const GIT_LOCATION_VARIABLES = [
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_CONFIG',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
  'GIT_OBJECT_DIRECTORY',
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_IMPLICIT_WORK_TREE',
  'GIT_GRAFT_FILE',
  'GIT_INDEX_FILE',
  'GIT_NO_REPLACE_OBJECTS',
  'GIT_REPLACE_REF_BASE',
  'GIT_PREFIX',
  'GIT_SHALLOW_FILE',
  'GIT_COMMON_DIR',
];

/** A copy of `base` in which git can only find a repository from its working directory. */
export function cleanGitEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = { ...base };
  for (const name of GIT_LOCATION_VARIABLES) delete env[name];
  return env;
}

/** Throws unless `cwd` is outside the project, so a wrong path fails loudly. */
export function assertOutsideProject(cwd: string): void {
  const real = fs.realpathSync(cwd);
  if (real === projectRoot || real.startsWith(`${projectRoot}${path.sep}`)) {
    throw new Error(`Refusing to run git in the project itself: ${real}`);
  }
}

/** Runs git in a temporary repository, and nowhere else. */
export function runGit(cwd: string, args: string[], env?: NodeJS.ProcessEnv) {
  assertOutsideProject(cwd);
  return spawnSync('git', args, { cwd, encoding: 'utf8', env: cleanGitEnv(env) });
}
