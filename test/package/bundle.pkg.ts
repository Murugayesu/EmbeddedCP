/**
 * Guards on the artefact people actually install.
 *
 * These catch the packaging mistakes that unit tests cannot see: a native
 * module accidentally bundled, a missing platform binary, or a stdout write
 * that would corrupt the protocol stream.
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

const run = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');
const distEntry = path.join(repoRoot, 'dist', 'index.js');

async function readDist(): Promise<string> {
  return fs.readFile(distEntry, 'utf8');
}

describe('the built bundle', () => {
  it('exists and starts with a shebang so it can be executed directly', async () => {
    const text = await readDist();
    expect(text.startsWith('#!/usr/bin/env node')).toBe(true);
  });

  it('leaves the native serial module external', async () => {
    // Bundling it makes esbuild emit a require shim that throws at runtime with
    // "Dynamic require of \"stream\" is not supported", and the only symptom is
    // that serial ports silently stop working.
    const text = await readDist();
    expect(text).toMatch(/["']serialport["']/);
    expect(text).not.toContain('Dynamic require of');
  });

  it('bundles the SDK rather than requiring it at runtime', async () => {
    const text = await readDist();
    expect(text).not.toMatch(/from\s*["']@modelcontextprotocol\/server["']/);
  });

  it('reports its version and exits cleanly', async () => {
    const { stdout } = await run(process.execPath, [distEntry, '--version']);
    expect(stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('runs the doctor and emits valid JSON on stdout, with logs on stderr', async () => {
    const { stdout } = await run(process.execPath, [distEntry, '--doctor', '--json'], {
      env: { ...process.env, EMBEDDED_MCP_LOG_LEVEL: 'debug' },
    });
    // Any stray log line on stdout would break this parse, which is the same
    // failure mode that would break the protocol stream.
    const parsed = JSON.parse(stdout) as { server: { version: string }; reports: unknown[] };
    expect(parsed.server.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(Array.isArray(parsed.reports)).toBe(true);
  });

  it('rejects an unknown flag rather than starting up', async () => {
    await expect(run(process.execPath, [distEntry, '--nonsense'])).rejects.toMatchObject({
      code: 2,
    });
  });
});

describe('package metadata', () => {
  it('declares the files an install needs and nothing else', async () => {
    const pkg = JSON.parse(await fs.readFile(path.join(repoRoot, 'package.json'), 'utf8')) as {
      files: string[];
      bin: Record<string, string>;
      engines: { node: string };
      optionalDependencies: Record<string, string>;
    };
    expect(pkg.files).toContain('dist');
    expect(pkg.files).toContain('bin');
    expect(pkg.bin['embedded-mcp']).toBe('bin/embedded-mcp.js');
    expect(pkg.engines.node).toMatch(/22/);
    // The native module must stay optional so an install never hard-fails on a
    // platform without a prebuilt binary.
    expect(pkg.optionalDependencies.serialport).toBeDefined();
  });

  it('does not pin a platform in .npmrc, which would break other systems', async () => {
    const npmrc = await fs.readFile(path.join(repoRoot, '.npmrc'), 'utf8');
    // Empty values reset an inherited setting; a concrete value would force
    // every platform-specific binary to resolve for the wrong system.
    // The character class excludes newlines: \s would span to the next line.
    expect(npmrc).toMatch(/^os=[ \t]*$/m);
    expect(npmrc).not.toMatch(/^os=[ \t]*\S/m);
    expect(npmrc).not.toMatch(/^cpu=[ \t]*\S/m);
  });

  it('ships a prebuilt serial binding for both target platforms', async () => {
    const prebuilds = path.join(
      repoRoot,
      'node_modules',
      '@serialport',
      'bindings-cpp',
      'prebuilds',
    );
    const entries = await fs.readdir(prebuilds).catch(() => [] as string[]);
    if (entries.length === 0) return; // optional dependency not installed
    expect(entries).toContain('darwin-x64+arm64');
    expect(entries).toContain('win32-x64');
  });
});
