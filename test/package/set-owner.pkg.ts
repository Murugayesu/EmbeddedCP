/**
 * `scripts/set-owner.mjs`, run for real against a copy of this repository's files.
 *
 * The copy holds the real manifests rather than made-up ones, so a line the script
 * anchors on cannot be renamed without a test noticing. Each test gets its own git
 * repository, because refusing a dirty tree and summarising a diff both need one.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanGitEnv, runGit } from '../helpers/git-env.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

interface SetOwnerModule {
  ownerProblem(owner: unknown): string | undefined;
  repoProblem(repo: unknown): string | undefined;
  fillDocument(text: string, owner: string, repo?: string): string;
}

const { ownerProblem, repoProblem, fillDocument } = (await import(
  pathToFileURL(path.join(repoRoot, 'scripts/set-owner.mjs')).href
)) as SetOwnerModule;

const COPIED = [
  'package.json',
  'server.json',
  'packaging/mcpb/manifest.json',
  'CHANGELOG.md',
  'README.md',
  'LICENSE',
  '.github/RELEASING.md',
  'bin/embedded-mcp.js',
  'scripts/set-owner.mjs',
  'scripts/preflight-release.mjs',
  'scripts/lib',
];

let tree: string;

function git(...args: string[]): string {
  const run = runGit(tree, [
    '-c',
    'user.name=fixture',
    '-c',
    'user.email=fixture@users.noreply.github.com',
    ...args,
  ]);
  if (run.status !== 0) throw new Error(`git ${args.join(' ')}: ${run.stderr}`);
  return run.stdout;
}

function setOwner(...args: string[]) {
  const run = spawnSync(process.execPath, ['scripts/set-owner.mjs', ...args], {
    cwd: tree,
    encoding: 'utf8',
    env: cleanGitEnv(),
  });
  return { code: run.status, out: `${run.stdout}${run.stderr}` };
}

const read = (file: string) => fs.readFileSync(path.join(tree, file), 'utf8');
const json = (file: string) => JSON.parse(read(file)) as Record<string, unknown>;

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(path.join(tree, file)), { recursive: true });
  fs.writeFileSync(path.join(tree, file), text);
}

function commitAll(): void {
  git('add', '-A');
  git('commit', '-q', '--no-gpg-sign', '-m', 'fixture');
}

/**
 * Puts the copy back to its state before an owner was chosen. This repository
 * gets its real owner on push day, and these tests have to keep passing after
 * that, in CI and for every contributor.
 */
function clearOwner(): void {
  const strip = (file: string, keys: string[]) => {
    const data = json(file);
    for (const key of keys) delete data[key];
    return data;
  };
  // The repository may have another name than the package (`set-owner --repo`), so
  // the addresses to undo are read from the manifest rather than assumed.
  const url = (json('package.json').repository as { url?: string } | undefined)?.url ?? '';
  const [, owner, repo] =
    /github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?$/.exec(url) ?? [];
  // The owner may also be named as the author, and to the copy's preflight, which
  // runs as another owner, that name is a stranger's.
  const anonymous = 'embedded-mcp contributors';
  const pkg = strip('package.json', ['repository', 'homepage', 'bugs', 'mcpName']);
  pkg.author = anonymous;
  write('package.json', `${JSON.stringify(pkg, null, 2)}\n`);
  const server = strip('server.json', ['repository']);
  server.name = 'io.github.OWNER/embedded-mcp';
  write('server.json', `${JSON.stringify(server, null, 2)}\n`);
  const manifest = strip('packaging/mcpb/manifest.json', ['repository', 'support']);
  manifest.author = { name: anonymous };
  write('packaging/mcpb/manifest.json', `${JSON.stringify(manifest, null, 2)}\n`);
  write(
    'LICENSE',
    read('LICENSE').replace(/^Copyright \(c\) (\d{4}) .*$/m, `Copyright (c) $1 ${anonymous}`),
  );

  let releasing = read('.github/RELEASING.md');
  if (owner && repo) {
    releasing = releasing
      .replaceAll(`github.com/${owner}/${repo}`, 'github.com/OWNER/embedded-mcp')
      .replaceAll(`io.github.${owner}/`, 'io.github.OWNER/')
      .replaceAll(`${owner}/${repo}`, '<owner>/embedded-mcp')
      // An owner is letters, digits and hyphens, so it needs no escaping here.
      .replace(new RegExp(`\\b${owner}\\b`, 'g'), '<owner>');
  }
  write('.github/RELEASING.md', releasing);
}

describe('which owners are accepted', () => {
  it.each(['a', 'acme', 'Acme-Tools', 'a1-b2-c3', 'x'.repeat(39)])('accepts %s', (owner) => {
    expect(ownerProblem(owner)).toBeUndefined();
  });

  it.each([
    ['nothing', ''],
    ['a leading hyphen, which would read as a flag', '-acme'],
    ['a trailing hyphen', 'acme-'],
    ['a doubled hyphen', 'ac--me'],
    ['an underscore', 'ac_me'],
    ['a dot', 'ac.me'],
    ['a slash, as in owner/repo', 'acme/embedded-mcp'],
    ['a space', 'ac me'],
    ['forty characters', 'x'.repeat(40)],
    ['a line break', 'acme\n'],
  ])('refuses %s', (_name, owner) => {
    expect(ownerProblem(owner)).toContain('1 to 39');
  });

  it('refuses a name preflight would read as the placeholder for ever', () => {
    expect(ownerProblem('ACMEOWNERS')).toContain('lower case');
    expect(ownerProblem('acmeowners')).toBeUndefined();
  });
});

describe('which repository names are accepted', () => {
  it.each(['embedded-mcp', 'EmbeddedCP', 'a', 'x.y_z-1'])('accepts %s', (repo) => {
    expect(repoProblem(repo)).toBeUndefined();
  });

  it.each([
    ['nothing', ''],
    ['an owner/repo pair', 'acme/embedded-mcp'],
    ['a space', 'embedded mcp'],
    ['the parent folder', '..'],
    ['a .git suffix, which provenance would not match', 'EmbeddedCP.git'],
  ])('refuses %s', (_name, repo) => {
    expect(repoProblem(repo)).toBeDefined();
  });
});

describe('filling a document', () => {
  it('replaces every placeholder form that is an address', () => {
    expect(
      fillDocument(
        'github.com/OWNER/x io.github.OWNER/x <owner>/embedded-mcp https://github.com/<owner>/x',
        'acme',
      ),
    ).toBe('github.com/acme/x io.github.acme/x acme/embedded-mcp https://github.com/acme/x');
  });

  it('names a repository not called embedded-mcp, and keeps the registry name', () => {
    expect(
      fillDocument(
        'github.com/OWNER/embedded-mcp/issues io.github.OWNER/embedded-mcp ' +
          'gh repo view <owner>/embedded-mcp io.github.<owner>/embedded-mcp',
        'acme',
        'AcmeBoards',
      ),
    ).toBe(
      'github.com/acme/AcmeBoards/issues io.github.acme/embedded-mcp ' +
        'gh repo view acme/AcmeBoards io.github.acme/embedded-mcp',
    );
  });

  it('leaves the word alone when it is prose and not an address', () => {
    const prose = 'Preflight refuses the word OWNER, and CODEOWNERS is a GitHub file.';
    expect(fillDocument(prose, 'acme')).toBe(prose);
  });
});

describe('running it', () => {
  beforeEach(() => {
    tree = fs.mkdtempSync(path.join(os.tmpdir(), 'embedded-mcp-set-owner-'));
    for (const item of COPIED) {
      fs.cpSync(path.join(repoRoot, item), path.join(tree, item), { recursive: true });
    }
    clearOwner();
    git('init', '-q');
    git('add', '-A');
    // Windows has no execute bit to copy, and preflight checks the recorded mode.
    git('update-index', '--chmod=+x', 'bin/embedded-mcp.js');
    git('commit', '-q', '--no-gpg-sign', '-m', 'fixture');
  });

  afterEach(() => {
    fs.rmSync(tree, { recursive: true, force: true, maxRetries: 40, retryDelay: 250 });
  });

  it('fills every field RELEASING.md lists, with the values it lists', () => {
    const result = setOwner('acme');
    expect(result.out).toContain('Set the owner to acme');

    const site = 'https://github.com/acme/embedded-mcp';
    expect(json('package.json')).toMatchObject({
      repository: { type: 'git', url: `git+${site}.git` },
      homepage: `${site}#readme`,
      bugs: { url: `${site}/issues` },
      mcpName: 'io.github.acme/embedded-mcp',
    });
    expect(json('server.json')).toMatchObject({
      name: 'io.github.acme/embedded-mcp',
      repository: { url: site, source: 'github' },
    });
    expect(json('packaging/mcpb/manifest.json')).toMatchObject({
      repository: { type: 'git', url: `${site}.git` },
      support: `${site}/issues`,
    });
  });

  it('points every address at a repository with another name, and keeps the package name', () => {
    const result = setOwner('acme', '--repo', 'AcmeBoards');
    expect(result.out).toContain('repository AcmeBoards');
    expect(result.code).toBe(0);

    const site = 'https://github.com/acme/AcmeBoards';
    expect(json('package.json')).toMatchObject({
      name: 'embedded-mcp',
      repository: { type: 'git', url: `git+${site}.git` },
      mcpName: 'io.github.acme/embedded-mcp',
    });
    expect(json('server.json')).toMatchObject({
      name: 'io.github.acme/embedded-mcp',
      repository: { url: site, source: 'github' },
    });
    expect(json('packaging/mcpb/manifest.json')).toMatchObject({ support: `${site}/issues` });
  });

  it('refuses a bad repository name and writes nothing', () => {
    const result = setOwner('acme', '--repo', 'acme/AcmeBoards');
    expect(result.code).not.toBe(0);
    expect(git('status', '--porcelain')).toBe('');
  });

  it('clears everything preflight refuses about the owner, and exits clean', () => {
    const before = spawnSync(process.execPath, ['scripts/preflight-release.mjs'], {
      cwd: tree,
      encoding: 'utf8',
      env: cleanGitEnv(),
    });
    expect(before.status).toBe(1);

    const result = setOwner('acme');
    expect(result.out).toContain('Nothing is still refused');
    expect(result.code).toBe(0);
  });

  it('leaves no placeholder in the documents it owns', () => {
    setOwner('acme');
    expect(read('.github/RELEASING.md')).not.toContain('OWNER');
    expect(read('.github/RELEASING.md')).not.toContain('<owner>');
    expect(read('server.json')).not.toContain('OWNER');
  });

  it('keeps the changelog as written, because it is a record', () => {
    const before = read('CHANGELOG.md');
    setOwner('acme');
    expect(read('CHANGELOG.md')).toBe(before);
  });

  it('adds only its own lines, so the diff can be read', () => {
    setOwner('acme');
    const removed = git('diff', '--', 'package.json', 'packaging/mcpb/manifest.json')
      .split('\n')
      .filter((line) => line.startsWith('-') && !line.startsWith('---'));
    expect(removed).toEqual([]);
  });

  it('prints a summary of what changed and commits nothing', () => {
    const head = git('rev-parse', 'HEAD');
    const result = setOwner('acme');
    expect(result.out).toContain('server.json');
    expect(result.out).toContain('files changed');
    expect(git('rev-parse', 'HEAD')).toBe(head);
    expect(git('status', '--porcelain')).toContain('server.json');
  });

  it('changes nothing the second time, for the same owner', () => {
    setOwner('acme');
    commitAll();
    const result = setOwner('acme');
    expect(result.out).toContain('already belongs to acme');
    expect(result.code).toBe(0);
    expect(git('status', '--porcelain')).toBe('');
  });

  it('refuses to move a project that already has another owner', () => {
    setOwner('acme');
    commitAll();
    const result = setOwner('rival');
    expect(result.code).toBe(1);
    expect(result.out).toContain('already says');
    expect(read('package.json')).not.toContain('rival');
    expect(git('status', '--porcelain')).toBe('');
  });

  it('writes nothing at all when one file of several is in conflict', () => {
    // package.json is planned first and would succeed, so writing as it went
    // would leave the project half moved.
    const manifest = JSON.parse(read('packaging/mcpb/manifest.json')) as Record<string, unknown>;
    manifest.support = 'https://example.com/help';
    write('packaging/mcpb/manifest.json', `${JSON.stringify(manifest, null, 2)}\n`);
    commitAll();

    const result = setOwner('acme');
    expect(result.code).toBe(1);
    expect(result.out).toContain('"support" already says');
    expect(git('status', '--porcelain')).toBe('');
  });

  it('accepts a value someone already pasted in by hand', () => {
    const pkg = read('package.json').replace(
      '"license": "MIT",',
      '"license": "MIT",\n  "homepage": "https://github.com/OWNER/embedded-mcp#readme",',
    );
    write('package.json', pkg);
    commitAll();
    expect(setOwner('acme').code).toBe(0);
    expect(json('package.json').homepage).toBe('https://github.com/acme/embedded-mcp#readme');
    expect(read('package.json').match(/"homepage"/g)).toHaveLength(1);
  });

  it('refuses a dirty tree, including a new file git has not seen', () => {
    write('notes.txt', 'unfinished');
    const result = setOwner('acme');
    expect(result.code).toBe(1);
    expect(result.out).toContain('uncommitted changes');
    expect(read('server.json')).toContain('OWNER');
  });

  it('refuses outside a git repository', () => {
    fs.rmSync(path.join(tree, '.git'), {
      recursive: true,
      force: true,
      maxRetries: 40,
      retryDelay: 250,
    });
    const result = setOwner('acme');
    expect(result.code).toBe(1);
    expect(result.out).toContain('not a git repository');
    expect(read('server.json')).toContain('OWNER');
  });

  it('works on its own tree when a hook has exported GIT_DIR for another repository', () => {
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'embedded-mcp-elsewhere-'));
    runGit(elsewhere, ['init', '-q']);
    const before = fs.readFileSync(path.join(elsewhere, '.git', 'config'), 'utf8');
    const run = spawnSync(process.execPath, ['scripts/set-owner.mjs', 'acme'], {
      cwd: tree,
      encoding: 'utf8',
      env: { ...process.env, GIT_DIR: path.join(elsewhere, '.git') },
    });
    expect(run.stdout).toContain('Set the owner to acme');
    expect(run.stdout).toContain('files changed');
    expect(json('server.json').name).toBe('io.github.acme/embedded-mcp');
    expect(fs.readFileSync(path.join(elsewhere, '.git', 'config'), 'utf8')).toBe(before);
    fs.rmSync(elsewhere, { recursive: true, force: true, maxRetries: 40, retryDelay: 250 });
  });

  it('refuses a bad owner before touching anything', () => {
    const result = setOwner('ac_me');
    expect(result.code).toBe(1);
    expect(git('status', '--porcelain')).toBe('');
  });

  it('refuses no owner and more than one, with the usage', () => {
    expect(setOwner().out).toContain('Usage');
    expect(setOwner('a', 'b').out).toContain('Usage');
  });

  it('points at a line it left alone, rather than hiding it', () => {
    write('docs/note.md', 'Set OWNER in your shell.\n');
    commitAll();
    const result = setOwner('acme');
    expect(result.out).toContain('docs/note.md:1: Set OWNER in your shell.');
    expect(read('docs/note.md')).toContain('OWNER');
  });

  it('reports what is still refused and exits with preflight failing', () => {
    // A leftover TODO has nothing to do with the owner, so filling the owner in
    // cannot clear it, and a clean exit here would hide it.
    write('CHANGELOG.md', `${read('CHANGELOG.md')}\nTODO(integrator)\n`);
    commitAll();
    const result = setOwner('acme');
    expect(result.code).toBe(1);
    expect(result.out).toContain('REFUSED');
    expect(result.out).toContain('still need dealing with');
    expect(json('package.json').mcpName).toBe('io.github.acme/embedded-mcp');
  });
});
