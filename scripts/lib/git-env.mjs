/**
 * Running git against the repository named by its working directory, and no other.
 *
 * `git rebase --exec` and hooks export variables such as `GIT_DIR`, and git obeys
 * those over its working directory. A script told to look at one tree would then
 * read, or a test write to, a different repository. From a linked worktree even a
 * `git init` sets `core.bare` in the config every checkout shares.
 */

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
export function cleanGitEnv(base = process.env) {
  const env = { ...base };
  for (const name of GIT_LOCATION_VARIABLES) delete env[name];
  return env;
}
