import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const workflow = fs.readFileSync(path.join(repoRoot, '.github/workflows/release.yml'), 'utf8');

function publishScript(): string {
  const start = workflow.indexOf('      - name: Publish to npm with provenance');
  const end = workflow.indexOf('\n  github-release:', start);
  if (start < 0 || end < 0) throw new Error('Release publish step is missing.');
  const match = workflow.slice(start, end).match(/ {8}run: \|\r?\n([\s\S]*)/);
  const body = match?.[1];
  if (!body) throw new Error('Release publish shell script is missing.');
  return body
    .split(/\r?\n/)
    .map((line) => (line.startsWith('          ') ? line.slice(10) : line))
    .join('\n');
}

function integrityVerifier(script: string): string {
  const match = script.match(/<<'NODE'\n([\s\S]*?)^NODE$/m);
  const code = match?.[1];
  if (!code) throw new Error('Release tarball identity verifier is missing.');
  return code;
}

let tempDir: string;
let tarball: string;

beforeAll(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'embedded-mcp-release-'));
  tarball = path.join(tempDir, 'embedded-mcp-0.1.0.tgz');
  fs.writeFileSync(tarball, 'packaged firmware server fixture');
});

afterAll(() => {
  if (tarball && fs.existsSync(tarball)) fs.unlinkSync(tarball);
  if (tempDir && fs.existsSync(tempDir)) fs.rmdirSync(tempDir);
});

function verifyWith(status: number, metadata?: unknown): number | null {
  const expectedUrl = 'https://registry.npmjs.org/embedded-mcp/0.1.0';
  const mockFetch = `globalThis.fetch = async (url) => {
    if (url !== ${JSON.stringify(expectedUrl)}) throw new Error('Wrong registry URL: ' + url);
    return { status: ${status}, ok: ${status >= 200 && status < 300},
      json: async () => (${JSON.stringify(metadata ?? null)}) };
  };\n`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-', tarball, '0.1.0'], {
    input: mockFetch + integrityVerifier(publishScript()),
    encoding: 'utf8',
    timeout: 10_000,
  });
  if (result.error) throw result.error;
  return result.status;
}

describe('release npm tarball identity gate', () => {
  it('keeps the publish step valid Bash on Unix runners', () => {
    if (process.platform === 'win32') return;
    const result = spawnSync('bash', ['-n'], { input: publishScript(), encoding: 'utf8' });
    if (result.error) throw result.error;
    expect(result.status, result.stderr).toBe(0);
  });

  it('publishes only when the exact version is absent', () => {
    expect(verifyWith(404)).toBe(2);
  });

  it('skips an existing version only when its SHA-512 matches the artifact', () => {
    const integrity = `sha512-${createHash('sha512').update(fs.readFileSync(tarball)).digest('base64')}`;
    expect(verifyWith(200, { name: 'embedded-mcp', version: '0.1.0', dist: { integrity } })).toBe(
      0,
    );
    expect(
      verifyWith(200, {
        name: 'embedded-mcp',
        version: '0.1.0',
        dist: { integrity: 'sha512-wrong' },
      }),
    ).toBe(1);
  });

  it('fails closed on wrong metadata or a registry error', () => {
    expect(verifyWith(200, { name: 'embedded-mcp', version: '0.1.1' })).toBe(1);
    expect(verifyWith(503)).toBe(1);
  });
});
