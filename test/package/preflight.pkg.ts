/**
 * Guards on the check that stands between this repository and the public.
 *
 * A preflight that quietly passes is worse than none, because people then trust
 * it. So each refusal is proved here on a throwaway copy of a releasable project,
 * and the scanner is proved on the disguises real paths actually wear.
 *
 * Sample secrets and home directories are assembled at run time. Written out
 * whole, they would be flagged by the very scan these tests exercise.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

interface Finding {
  line: number;
  kind: string;
  detail: string;
}
interface ScanModule {
  scanText(text: string, identity?: RegExp): Finding[];
  identityPattern(terms: string[]): RegExp | undefined;
  mask(value: string): string;
}
interface PreflightModule {
  changelogSection(text: string, version: string): string | undefined;
}

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');
const script = path.join(repoRoot, 'scripts', 'preflight-release.mjs');

const load = async <T>(file: string) =>
  (await import(pathToFileURL(path.join(repoRoot, 'scripts', file)).href)) as T;

const { scanText, identityPattern, mask } = await load<ScanModule>('lib/scan.mjs');
const { changelogSection } = await load<PreflightModule>('preflight-release.mjs');

const person = ['jo', 'rdan'].join('');

function kinds(text: string): string[] {
  return scanText(text).map((finding) => finding.kind);
}

describe('finding personal home directories', () => {
  it.each([
    ['a Windows path', `C:\\Users\\${person}\\project`],
    ['a JSON-escaped Windows path', `"C:\\\\Users\\\\${person}\\\\project"`],
    ['forward slashes', `C:/Users/${person}/project`],
    ['a lower-case drive', `c:\\users\\${person}\\x`],
    ['a percent-encoded file URI', `file:///c%3A/Users/${person}/x`],
    ['a fully encoded path', `c%3A%5CUsers%5C${person}%5Cx`],
    ['a macOS path', `/Users/${person}/project`],
    ['a macOS file URI', `file:///Users/${person}/x`],
    ['a Linux path', `/home/${person}/project`],
    ['a Git Bash path', `/c/Users/${person}/project`],
    ['a WSL path', `/mnt/c/Users/${person}/project`],
    ['an 8.3 short name', `C:\\Users\\${person.toUpperCase()}~1\\AppData`],
  ])('catches %s', (_name, text) => {
    expect(kinds(text)).toContain('path');
  });

  it.each([
    ['a documented placeholder', 'C:\\Users\\user\\project and /home/dev/x and /Users/you/y'],
    ['the Raspberry Pi default user', '/home/pi/project'],
    ['the Homebrew prefix on Linux', '/home/linuxbrew/.linuxbrew/bin'],
    ['an angle-bracket template', 'C:\\Users\\<name> and /home/<name>'],
    ['a shell variable', '/home/$USER/x and C:\\Users\\%USERNAME%\\x'],
    ['a website path', 'https://example.com/home/page and https://api.github.com/users/octocat'],
  ])('leaves %s alone', (_name, text) => {
    expect(kinds(text)).toEqual([]);
  });
});

describe('finding secrets', () => {
  it.each([
    ['AWS', `AKIA${'A'.repeat(16)}`],
    ['GitHub', `ghp_${'a'.repeat(36)}`],
    ['GitHub fine-grained', `github_pat_${'a'.repeat(40)}`],
    ['npm', `npm_${'a'.repeat(36)}`],
    ['npm auth line', `//registry.npmjs.org/:_authToken=${'a'.repeat(20)}`],
    ['Anthropic', `sk-ant-${'a'.repeat(30)}`],
    ['private key', `-----BEGIN ${'RSA PRIVATE'} KEY-----`],
  ])('catches a %s credential', (_name, text) => {
    expect(kinds(text)).toContain('secret');
  });

  it('does not treat an environment reference as a leaked token', () => {
    const line = ['//registry.npmjs.org/:_auth', 'Token=', '$', '{NODE_AUTH_TOKEN}'].join('');
    expect(kinds(line)).toEqual([]);
  });

  it('never repeats a secret in what it reports, because CI logs are public', () => {
    const secret = `ghp_${'b'.repeat(36)}`;
    const reported = JSON.stringify(scanText(`token: ${secret}`));
    expect(reported).not.toContain(secret);
  });
});

describe('finding names', () => {
  it('matches a whole name in any case, but not inside a longer word', () => {
    const identity = identityPattern([person]);
    expect(scanText(`Written by ${person.toUpperCase()}.`, identity)).toHaveLength(1);
    expect(scanText(`the ${person}ian rule`, identity)).toHaveLength(0);
  });

  it('masks a name when reporting it', () => {
    expect(mask(person)).toBe(`${person[0]}***`);
  });

  it('keeps no real name in the scanner: identities are collected at run time', () => {
    const source = fs.readFileSync(path.join(repoRoot, 'scripts', 'lib', 'scan.mjs'), 'utf8');
    expect(source).toContain("['config', 'user.name']");
    expect(source).toContain('EMBEDDED_MCP_PREFLIGHT_DENY');
  });
});

describe('reading the changelog', () => {
  const text = [
    '## [Unreleased]',
    '',
    '## [1.2.0] - 2026-01-02',
    '',
    '- Added a thing.',
    '',
    '## [1.1.0] - 2026-01-01',
    '',
    '- Older.',
    '',
    '[1.2.0]: https://example.com/compare',
  ].join('\n');

  it('returns only the section for that version', () => {
    expect(changelogSection(text, '1.2.0')).toBe('- Added a thing.');
  });

  it('stops at the link references at the end of the file', () => {
    expect(changelogSection(text, '1.1.0')).toBe('- Older.');
  });

  it('does not confuse a version with one that merely contains it', () => {
    expect(changelogSection(text, '1.2')).toBeUndefined();
  });

  it('treats a heading with no notes as no entry', () => {
    expect(changelogSection(text, 'Unreleased')).toBe('');
  });
});

describe('refusing to release', () => {
  let root: string;

  const owner = 'example-org';
  const releasable = {
    name: 'embedded-mcp',
    version: '1.2.3',
    repository: { type: 'git', url: `git+https://github.com/${owner}/embedded-mcp.git` },
    homepage: `https://github.com/${owner}/embedded-mcp#readme`,
    bugs: { url: `https://github.com/${owner}/embedded-mcp/issues` },
    mcpName: `io.github.${owner}/embedded-mcp`,
  };
  const manifestFile = 'packaging/mcpb/manifest.json';
  const manifest = {
    version: '1.2.3',
    author: { name: 'embedded-mcp contributors' },
    repository: { type: 'git', url: `https://github.com/${owner}/embedded-mcp.git` },
    support: `https://github.com/${owner}/embedded-mcp/issues`,
  };
  // One entry per field preflight reads, spelled as the MCPB schema has it.
  const leftOverOwner: [string, Record<string, unknown>][] = [
    ['repository', { repository: { url: 'https://github.com/OWNER/embedded-mcp.git' } }],
    ['repository', { repository: 'https://github.com/OWNER/embedded-mcp.git' }],
    ['homepage', { homepage: 'https://github.com/OWNER/embedded-mcp#readme' }],
    ['documentation', { documentation: 'https://OWNER.github.io/embedded-mcp' }],
    ['support', { support: 'https://github.com/OWNER/embedded-mcp/issues' }],
    ['author.name', { author: { name: 'OWNER' } }],
    ['author.email', { author: { name: 'x', email: 'OWNER@users.noreply.github.com' } }],
    ['author.url', { author: { name: 'x', url: 'https://github.com/OWNER' } }],
    ['privacy_policies[1]', { privacy_policies: ['https://a.example', 'https://OWNER.example'] }],
  ];
  const withoutRepository = { version: manifest.version, support: manifest.support };

  function write(file: string, content: unknown): void {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(
      target,
      typeof content === 'string' ? content : JSON.stringify(content, null, 2),
    );
  }

  function preflight(...args: string[]): { status: number | null; output: string } {
    const result = spawnSync(process.execPath, [script, '--root', root, ...args], {
      encoding: 'utf8',
      env: { ...process.env, EMBEDDED_MCP_PREFLIGHT_DENY: '' },
    });
    return { status: result.status, output: `${result.stdout}${result.stderr}` };
  }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'embedded-mcp-preflight-'));
    write('package.json', releasable);
    write('server.json', {
      name: releasable.mcpName,
      description: 'A short description.',
      version: '1.2.3',
      packages: [{ identifier: 'embedded-mcp', version: '1.2.3' }],
    });
    write(manifestFile, manifest);
    write('CHANGELOG.md', '## [1.2.3] - 2026-01-01\n\n- A change.\n');
    write('bin/embedded-mcp.js', "#!/usr/bin/env node\nimport '../dist/index.js';\n");
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('passes a project with everything in place', () => {
    const { status, output } = preflight();
    expect(output).toContain('Preflight passed');
    expect(status).toBe(0);
  });

  it('refuses when package.json has no repository, and says so loudly', () => {
    const { repository: _dropped, ...rest } = releasable;
    write('package.json', rest);
    const { status, output } = preflight();
    expect(status).toBe(1);
    expect(output).toContain('REFUSED [repository]');
  });

  it('refuses a server.json that still has the owner placeholder', () => {
    write('server.json', {
      name: 'io.github.OWNER/embedded-mcp',
      version: '1.2.3',
      packages: [],
    });
    const { status, output } = preflight();
    expect(status).toBe(1);
    expect(output).toContain('placeholder');
  });

  it.each(leftOverOwner)(
    'refuses a manifest whose %s still has the owner placeholder',
    (field, change) => {
      write(manifestFile, { ...manifest, ...change });
      const { status, output } = preflight();
      expect(status).toBe(1);
      expect(output).toContain(
        `REFUSED [repository] ${manifestFile} "${field}" still has the OWNER placeholder`,
      );
    },
  );

  it.each([
    ['no repository at all', withoutRepository],
    ['a repository with no url', { ...withoutRepository, repository: { type: 'git' } }],
  ])('refuses a manifest with %s', (_name, content) => {
    write(manifestFile, content);
    const { status, output } = preflight();
    expect(status).toBe(1);
    expect(output).toContain(`REFUSED [repository] ${manifestFile} has no "repository"`);
  });

  it.each([
    ['a Cyrillic look-alike owner', 'https://github.com/\u0430cme/embedded-mcp.git'],
    ['a percent-encoded owner', 'https://github.com/%61cme/embedded-mcp.git'],
    ['a host that only ends in github.com', 'https://notgithub.com/acme/embedded-mcp.git'],
    ['a subdomain of github.com', 'https://evil.github.com/acme/embedded-mcp.git'],
    ['an owner with a trailing hyphen', 'https://github.com/acme-/embedded-mcp.git'],
  ])('refuses %s, in package.json and the manifest alike', (_name, url) => {
    write(manifestFile, { ...manifest, repository: { type: 'git', url } });
    expect(preflight().output).toContain(`${manifestFile} "repository" is not a real GitHub URL`);

    write(manifestFile, manifest);
    write('package.json', { ...releasable, repository: { type: 'git', url } });
    const { status, output } = preflight();
    expect(status).toBe(1);
    expect(output).toContain('package.json "repository" is not a real GitHub URL');
  });

  it('accepts the spellings of a real address that a repository field uses', () => {
    for (const url of [
      'git+https://github.com/acme-tools/embedded-mcp.git',
      'https://github.com/acme-tools/embedded-mcp',
      'git@github.com:acme-tools/embedded-mcp.git',
    ]) {
      write(manifestFile, { ...manifest, repository: { type: 'git', url } });
      expect(preflight().output).not.toContain('is not a real GitHub URL');
    }
  });

  it.each([
    ['repository.url', { repository: { url: 'https://github.com/OWNER/embedded-mcp' } }],
    ['websiteUrl', { websiteUrl: 'https://OWNER.example' }],
  ])('refuses a server.json whose %s still has the owner placeholder', (field, extra) => {
    write('server.json', { name: releasable.mcpName, version: '1.2.3', packages: [], ...extra });
    const { status, output } = preflight();
    expect(status).toBe(1);
    expect(output).toContain(`REFUSED [registry] server.json "${field}" still has the OWNER`);
  });

  it('refuses a manifest repository that is not a GitHub URL, as it does for package.json', () => {
    write(manifestFile, { ...manifest, repository: { type: 'git', url: 'https://example.com/x' } });
    const { status, output } = preflight();
    expect(status).toBe(1);
    expect(output).toContain('is not a real GitHub URL: https://example.com/x');
  });

  it('passes a filled-in manifest without a word about it', () => {
    const { status, output } = preflight();
    expect(status).toBe(0);
    expect(output).not.toContain(manifestFile);
  });

  it('matches the manifest placeholder in capitals only, exactly as it does in server.json', () => {
    const repository = { type: 'git', url: 'https://github.com/owner-tools/embedded-mcp.git' };
    write(manifestFile, { ...manifest, repository });
    expect(preflight().status).toBe(0);
  });

  it('leaves prose alone: only the fields that can name the owner are read', () => {
    write(manifestFile, { ...manifest, long_description: 'Set OWNER in your environment.' });
    expect(preflight().status).toBe(0);
  });

  it('refuses when mcpName is missing', () => {
    const { mcpName: _dropped, ...rest } = releasable;
    write('package.json', rest);
    expect(preflight().status).toBe(1);
  });

  it('refuses a registry namespace that belongs to a different owner', () => {
    const mcpName = 'io.github.someone-else/embedded-mcp';
    write('package.json', { ...releasable, mcpName });
    write('server.json', { name: mcpName, version: '1.2.3', packages: [] });
    expect(preflight().output).toContain('does not match the repository owner');
  });

  it.each([
    ['server.json', { name: releasable.mcpName, version: '1.2.4', packages: [] }],
    ['packaging/mcpb/manifest.json', { version: '1.2.4' }],
  ])('refuses when %s disagrees on the version', (file, content) => {
    write(file, content);
    const { status, output } = preflight();
    expect(status).toBe(1);
    expect(output).toContain('REFUSED [version]');
  });

  it('refuses when a server.json package entry disagrees on the version', () => {
    write('server.json', {
      name: releasable.mcpName,
      version: '1.2.3',
      packages: [{ identifier: 'embedded-mcp', version: '1.2.2' }],
    });
    expect(preflight().status).toBe(1);
  });

  it('refuses a tag that does not match the version', () => {
    expect(preflight('--tag', 'v9.9.9').status).toBe(1);
    expect(preflight('--tag', 'v1.2.3').status).toBe(0);
  });

  it('refuses a changelog with no entry for this version', () => {
    write('CHANGELOG.md', '## [1.2.2] - 2026-01-01\n\n- Old.\n');
    expect(preflight().output).toContain('no entry');
  });

  it('refuses a changelog that still has the integrator marker', () => {
    write('CHANGELOG.md', '<!-- TODO(integrator) -->\n## [1.2.3]\n\n- A change.\n');
    expect(preflight().status).toBe(1);
  });

  it('refuses a personal home directory in any file', () => {
    write('docs/notes.md', `See C:\\Users\\${person}\\project.`);
    const { status, output } = preflight();
    expect(status).toBe(1);
    expect(output).toContain('docs/notes.md:1');
    expect(output).not.toContain(person);
  });

  it('refuses a name passed in the deny list, without printing it', () => {
    write('docs/notes.md', `Maintained by ${person}.`);
    const result = spawnSync(process.execPath, [script, '--root', root], {
      encoding: 'utf8',
      env: { ...process.env, EMBEDDED_MCP_PREFLIGHT_DENY: person },
    });
    expect(result.status).toBe(1);
    expect(result.stdout).not.toContain(person);
  });

  it('refuses a secret in any file', () => {
    write('src/config.ts', `const token = 'ghp_${'c'.repeat(36)}';`);
    expect(preflight().output).toContain('GitHub token');
  });

  it('refuses a launcher with a CRLF shebang, which breaks on POSIX', () => {
    write('bin/embedded-mcp.js', "#!/usr/bin/env node\r\nimport '../dist/index.js';\r\n");
    expect(preflight().output).toContain('REFUSED [bin]');
  });

  it('writes the release notes from the changelog once everything passes', () => {
    const notes = path.join(root, 'notes.md');
    expect(preflight('--notes-out', notes).status).toBe(0);
    expect(fs.readFileSync(notes, 'utf8').trim()).toBe('- A change.');
  });

  describe('with --ci', () => {
    it('warns about decisions a contributor cannot make, rather than failing', () => {
      const { repository: _a, mcpName: _b, ...rest } = releasable;
      write('package.json', rest);
      write('CHANGELOG.md', '## [Unreleased]\n');
      const { status, output } = preflight('--ci');
      expect(status).toBe(0);
      expect(output).toContain('warning [repository]');
    });

    it.each(leftOverOwner)(
      'warns about a manifest %s placeholder, because the owner is undecided',
      (field, change) => {
        write(manifestFile, { ...manifest, ...change });
        const { status, output } = preflight('--ci');
        expect(status).toBe(0);
        expect(output).toContain(
          `warning [repository] ${manifestFile} "${field}" still has the OWNER placeholder`,
        );
      },
    );

    it('warns about a manifest with no repository, rather than failing', () => {
      write(manifestFile, withoutRepository);
      const { status, output } = preflight('--ci');
      expect(status).toBe(0);
      expect(output).toContain(`warning [repository] ${manifestFile} has no "repository"`);
    });

    it('still fails on a leak, a secret or version drift', () => {
      write('docs/notes.md', `/home/${person}/x`);
      expect(preflight('--ci').status).toBe(1);
      fs.rmSync(path.join(root, 'docs/notes.md'));
      write('packaging/mcpb/manifest.json', { version: '0.0.1' });
      expect(preflight('--ci').status).toBe(1);
    });
  });
});
