/**
 * The guard that keeps tests out of the project's own repository.
 *
 * Every test here points `GIT_DIR` at a decoy, never at the real repository, so a
 * failure can only ever damage a temporary directory.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  assertOutsideProject,
  cleanGitEnv,
  GIT_LOCATION_VARIABLES,
  runGit,
} from '../../helpers/git-env.js';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

let work: string;
let decoy: string;
let temp: string;

const decoyGitDir = () => path.join(decoy, '.git');
const decoyConfig = () => fs.readFileSync(path.join(decoyGitDir(), 'config'), 'utf8');

beforeEach(() => {
  work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'embedded-mcp-git-env-')));
  decoy = path.join(work, 'decoy');
  temp = path.join(work, 'temp');
  fs.mkdirSync(decoy);
  fs.mkdirSync(temp);
  expect(spawnSync('git', ['init', '-q'], { cwd: decoy, env: cleanGitEnv() }).status).toBe(0);
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(work, { recursive: true, force: true });
});

/**
 * A linked worktree of the decoy, returning its git directory. This is the case
 * that does the damage: `git rebase --exec` exports `GIT_DIR` alone, and `git init`
 * under a worktree's `GIT_DIR` writes `core.bare = true` to the main repository's
 * config, which every checkout shares. An ordinary `GIT_DIR` does not do that.
 */
function linkedWorktree(): string {
  const identity = ['-c', 'user.name=x', '-c', 'user.email=x@users.noreply.github.com'];
  const inDecoy = (...args: string[]) =>
    spawnSync('git', [...identity, ...args], { cwd: decoy, encoding: 'utf8', env: cleanGitEnv() });
  expect(inDecoy('commit', '-q', '--allow-empty', '--no-gpg-sign', '-m', 'base').status).toBe(0);
  const added = path.join(work, 'linked');
  expect(inDecoy('worktree', 'add', '-q', added, '-b', 'linked').status).toBe(0);
  return spawnSync('git', ['rev-parse', '--absolute-git-dir'], {
    cwd: added,
    encoding: 'utf8',
    env: cleanGitEnv(),
  }).stdout.trim();
}

describe('running git from a test', () => {
  it('never inherits GIT_DIR, so git init lands in the temporary directory', () => {
    const gitDir = linkedWorktree();
    const before = decoyConfig();
    vi.stubEnv('GIT_DIR', gitDir);

    const run = runGit(temp, ['init', '-q']);

    expect(run.status, run.stderr).toBe(0);
    expect(fs.existsSync(path.join(temp, '.git', 'config'))).toBe(true);
    expect(decoyConfig()).toBe(before);
  });

  it('shows the danger: unguarded, that command makes the repository bare', () => {
    // Proves the test above can fail, by doing to a decoy what it guards against.
    const gitDir = linkedWorktree();
    expect(decoyConfig()).toContain('bare = false');

    const unsafe = spawnSync('git', ['init', '-q'], {
      cwd: temp,
      env: { ...cleanGitEnv(), GIT_DIR: gitDir },
    });

    expect(unsafe.status).toBe(0);
    expect(fs.existsSync(path.join(temp, '.git'))).toBe(false);
    expect(decoyConfig()).toContain('bare = true');
  });

  it('strips GIT_DIR from an environment a caller passes in, too', () => {
    const run = runGit(temp, ['rev-parse', '--is-inside-work-tree'], {
      ...process.env,
      GIT_DIR: decoyGitDir(),
    });
    expect(run.stderr).toContain('not a git repository');
  });

  it('removes every variable git itself says locates a repository', () => {
    const listed = spawnSync('git', ['rev-parse', '--local-env-vars'], { encoding: 'utf8' });
    const honoured = listed.stdout.trim().split('\n');
    expect([...GIT_LOCATION_VARIABLES].sort()).toEqual([...honoured].sort());
    const dirty = Object.fromEntries(honoured.map((name) => [name, 'x']));
    expect(cleanGitEnv({ ...dirty, PATH: '/bin' })).toEqual({ PATH: '/bin' });
  });

  it('refuses the project and anything inside it, before git starts', () => {
    expect(() => runGit(projectRoot, ['init', '-q'])).toThrow('Refusing to run git');
    expect(() => assertOutsideProject(path.join(projectRoot, 'test'))).toThrow('Refusing');
    expect(() => assertOutsideProject(temp)).not.toThrow();
  });
});

describe('the whole test run', () => {
  it('starts with no git location variable, whatever launched it', () => {
    // vitest.config.ts removes them, which covers scripts that tests spawn.
    const present = GIT_LOCATION_VARIABLES.filter((name) => process.env[name] !== undefined);
    expect(present).toEqual([]);
  });
});
