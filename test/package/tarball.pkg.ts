/**
 * Guards on what the tarball smoke test decides before it installs anything.
 *
 * That script needs a built package and starts the server, so it only runs in CI
 * and on release. A broken rule there would pass quietly, or test the wrong file,
 * so the rules are proved here on recorded listings and throwaway files. Nothing
 * here builds, installs or starts the server.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

interface Listing {
  filename: string;
  size: number;
  unpackedSize: number;
  files: { path: string }[];
}
interface Host {
  fs: { existsSync(file: string): boolean; readdirSync(folder: string): string[] };
  path: path.PlatformPath;
}
interface TarballModule {
  FORBIDDEN: RegExp[];
  REQUIRED: string[];
  parsePackOutput(out: string): Listing;
  checkListing(info: Listing): Listing;
  findTarball(args: string[], host?: Host): string;
}
interface NpmModule {
  npm(args: string[], options: { cwd: string; env?: NodeJS.ProcessEnv }): string;
}

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');
const moduleFile = path.join(repoRoot, 'scripts', 'lib', 'tarball.mjs');

const { REQUIRED, checkListing, findTarball, parsePackOutput } = (await import(
  pathToFileURL(moduleFile).href
)) as TarballModule;
const { npm } = (await import(
  pathToFileURL(path.join(repoRoot, 'scripts', 'lib', 'npm.mjs')).href
)) as NpmModule;

function listing(names: string[]): Listing {
  return {
    filename: 'embedded-mcp-1.2.3.tgz',
    size: 1000,
    unpackedSize: 4000,
    files: names.map((name) => ({ path: name })),
  };
}

describe('checking what the tarball holds', () => {
  it('passes a listing with everything required and nothing forbidden', () => {
    const clean = listing([...REQUIRED, 'dist/chunk-ABC.js', 'CHANGELOG.md']);
    expect(checkListing(clean)).toBe(clean);
  });

  it.each([
    ['source', 'src/index.ts'],
    ['tests', 'test/unit/a.test.ts'],
    ['scripts', 'scripts/preflight-release.mjs'],
    ['agent settings', '.claude/settings.json'],
    ['workflows', '.github/workflows/ci.yml'],
    ['a source map', 'dist/index.js.map'],
    ['an env file', '.env'],
    ['an env file in a subfolder', 'dist/.env.local'],
  ])('refuses a tarball that ships %s, naming the file', (_name, file) => {
    expect(() => checkListing(listing([...REQUIRED, file]))).toThrow(`The tarball ships ${file}`);
  });

  it.each(['dist/test/x.js', 'dist/src-map.js', 'docs/scripts/x.md'])(
    'anchors the folder rules, so %s is not mistaken for a repository folder',
    (file) => {
      expect(() => checkListing(listing([...REQUIRED, file]))).not.toThrow();
    },
  );

  it.each(REQUIRED)(
    'refuses a tarball missing %s, because a user would have no way to get it',
    (file) => {
      const names = REQUIRED.filter((name) => name !== file);
      expect(() => checkListing(listing(names))).toThrow(`The tarball is missing ${file}`);
    },
  );

  it('names every missing file at once, so a release needs one fix and not several', () => {
    expect(() => checkListing(listing(['package.json']))).toThrow(
      'bin/embedded-mcp.js, dist/index.js',
    );
  });
});

describe('reading what npm printed', () => {
  const json = JSON.stringify([listing(REQUIRED)], null, 2);
  // Shaped like tsup, which is what `prepack` prints on stdout ahead of the JSON.
  const noise = [
    '',
    '> embedded-mcp@1.2.3 prepack',
    '> npm run build',
    '',
    '\u001b[34mCLI\u001b[39m Building entry: src/index.ts',
    '\u001b[32mESM\u001b[39m \u001b[1mdist/index.js\u001b[22m \u001b[32m1.10 MB\u001b[39m',
    '[tsup] a bracket that opens a line without being the JSON',
    '',
  ].join('\n');

  it('reads a listing with nothing ahead of it', () => {
    expect(parsePackOutput(json)).toEqual(listing(REQUIRED));
  });

  it('skips build output, including colour codes whose brackets look like JSON', () => {
    expect(parsePackOutput(`${noise}${json}\n`)).toEqual(listing(REQUIRED));
  });

  it('skips build output that arrives with Windows line endings', () => {
    const windows = `${noise}${json}\n`.replaceAll('\n', '\r\n');
    expect(parsePackOutput(windows)).toEqual(listing(REQUIRED));
  });

  it('throws on output with no listing, rather than passing an empty tarball', () => {
    expect(() => parsePackOutput('Build failed\n')).toThrow();
  });
});

describe('finding the tarball', () => {
  let folder: string;

  const touch = (name: string): string => {
    const file = path.join(folder, name);
    fs.writeFileSync(file, '');
    return file;
  };

  beforeEach(() => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'embedded-mcp-tarball-'));
  });

  afterEach(() => {
    fs.rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it('takes a single name', () => {
    const file = touch('embedded-mcp-1.2.3.tgz');
    expect(findTarball([file])).toBe(file);
  });

  it('expands a glob that a Windows shell left alone, when it matches one file', () => {
    const file = touch('embedded-mcp-1.2.3.tgz');
    touch('other-1.2.3.tgz');
    expect(findTarball([path.join(folder, 'embedded-mcp-*.tgz')])).toBe(file);
  });

  it('refuses a glob matching two files, rather than test a leftover from an earlier run', () => {
    touch('embedded-mcp-1.2.2.tgz');
    touch('embedded-mcp-1.2.3.tgz');
    expect(() => findTarball([path.join(folder, 'embedded-mcp-*.tgz')])).toThrow('gave 2');
  });

  it('refuses two names, which is how bash hands over the same glob', () => {
    const names = [touch('embedded-mcp-1.2.2.tgz'), touch('embedded-mcp-1.2.3.tgz')];
    expect(() => findTarball(names)).toThrow('gave 2');
  });

  it('refuses a name that does not exist', () => {
    expect(() => findTarball([path.join(folder, 'absent.tgz')])).toThrow('gave 0');
  });

  it('refuses a glob that matches nothing', () => {
    expect(() => findTarball([path.join(folder, 'embedded-mcp-*.tgz')])).toThrow('gave 0');
  });

  it('refuses an empty argument list, which is what an empty --tarball leaves', () => {
    expect(() => findTarball([])).toThrow('--tarball needs exactly one file, but [] gave 0.');
  });

  it('matches regex characters in a real file name literally', () => {
    const file = touch('embedded-mcp-1.2.3+rc(1).tgz');
    touch('embedded-mcp-1x2x3+rc(1).tgz');
    expect(findTarball([path.join(folder, 'embedded-mcp-1.2.3+rc(1)*.tgz')])).toBe(file);
  });

  describe('with a Windows path', () => {
    const drive = 'D:\\work (x64)\\out+1';
    const windows = (names: string[]): Host => ({
      path: path.win32,
      fs: {
        existsSync: (file) => names.some((name) => path.win32.join(drive, name) === file),
        readdirSync: (dir) => (dir === drive ? names : []),
      },
    });

    it('finds a file whose folder and name both hold regex characters', () => {
      const name = 'embedded-mcp-1.2.3+rc(1)-x64.tgz';
      const found = findTarball([`${drive}\\embedded-mcp-1.2.3+rc(1)-*.tgz`], windows([name]));
      expect(found).toBe(`${drive}\\${name}`);
    });

    it.each([
      ['a dot, which a regex reads as any character', 'embedded-mcp-1x2x3+rc(1)-x64.tgz'],
      ['a plus, which a regex reads as repetition', 'embedded-mcp-1.2.33rc(1)-x64.tgz'],
      ['brackets, which a regex reads as a group', 'embedded-mcp-1.2.3+rc1-x64.tgz'],
    ])('does not let %s match a different file', (_name, decoy) => {
      expect(() =>
        findTarball([`${drive}\\embedded-mcp-1.2.3+rc(1)-*.tgz`], windows([decoy])),
      ).toThrow('gave 0');
    });

    it('splits on either slash, as a Windows shell may pass both', () => {
      const name = 'embedded-mcp-1.2.3.tgz';
      const glob = 'D:/work (x64)/out+1/embedded-mcp-*.tgz';
      expect(findTarball([glob], windows([name]))).toBe(`${drive}\\${name}`);
    });
  });
});

describe('the module and the script around it', () => {
  let work: string;

  beforeEach(() => {
    work = fs.mkdtempSync(path.join(os.tmpdir(), 'embedded-mcp-tarball-'));
  });

  afterEach(() => {
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it('does nothing on import, unlike the script it came from', () => {
    const source = `await import(${JSON.stringify(pathToFileURL(moduleFile).href)});`;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
      cwd: work,
      encoding: 'utf8',
    });
    expect(result.status).toBe(0);
    expect(`${result.stdout}${result.stderr}`).toBe('');
    expect(fs.readdirSync(work)).toEqual([]);
  });

  it('is what the smoke test runs: a missing tarball stops there, before any install', () => {
    // Stopping at this refusal is the point: it proves the script's imports link
    // without ever reaching the install, the doctor or the serial binding.
    const absent = path.join(work, 'absent.tgz');
    const script = path.join(repoRoot, 'scripts', 'smoke-tarball.mjs');
    const result = spawnSync(process.execPath, [script, '--tarball', absent], {
      cwd: work,
      encoding: 'utf8',
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('--tarball needs exactly one file');
  });

  it('reads the listing real npm prints for a tarball, without building it', () => {
    // npm otherwise asks the registry whether it is out of date.
    const offline = { ...process.env, npm_config_update_notifier: 'false' };
    const project = path.join(work, 'project');
    for (const file of [...REQUIRED, 'src/index.ts']) {
      fs.mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
      fs.writeFileSync(path.join(project, file), '');
    }
    // A build would fail here, so a run that started one could not pass quietly.
    fs.writeFileSync(
      path.join(project, 'package.json'),
      JSON.stringify({
        name: 'throwaway',
        version: '1.2.3',
        files: ['bin', 'dist', 'src'],
        scripts: { prepack: 'exit 1' },
      }),
    );
    npm(['pack', '--ignore-scripts', '--pack-destination', work], { cwd: project, env: offline });
    const tarball = path.join(work, 'throwaway-1.2.3.tgz');

    const out = npm(['pack', tarball, '--dry-run', '--json', '--ignore-scripts'], {
      cwd: work,
      env: offline,
    });

    const info = parsePackOutput(out);
    expect(info.filename).toBe('throwaway-1.2.3.tgz');
    expect(info.size).toBeGreaterThan(0);
    expect(info.unpackedSize).toBeGreaterThan(0);
    expect(() => checkListing(info)).toThrow('The tarball ships src/index.ts');
  });
});
