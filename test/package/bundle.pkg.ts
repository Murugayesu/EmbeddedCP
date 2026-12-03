/**
 * Guards on the artefact people actually install.
 *
 * These catch the packaging mistakes that unit tests cannot see: a native
 * module accidentally bundled, a missing platform binary, or a stdout write
 * that would corrupt the protocol stream.
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { describe, expect, it, onTestFinished } from 'vitest';

const run = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');
const distEntry = path.join(repoRoot, 'dist', 'index.js');

const { doctorEnv } = (await import(
  pathToFileURL(path.join(repoRoot, 'scripts/lib/verify-install.mjs')).href
)) as { doctorEnv(home: string): NodeJS.ProcessEnv };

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
    const { stdout: short } = await run(process.execPath, [distEntry, '-v']);
    expect(short.trim()).toBe(stdout.trim());
  });

  it('prints help text for --help and -h and exits cleanly', async () => {
    const { stdout: long } = await run(process.execPath, [distEntry, '--help']);
    expect(long).toContain('embedded-mcp');
    expect(long).toContain('--doctor');
    const { stdout: short } = await run(process.execPath, [distEntry, '-h']);
    expect(short).toBe(long);
  });

  it('runs the doctor in text mode without crashing', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'embedded-mcp-doctor-text-'));
    onTestFinished(() =>
      fs.rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }),
    );
    const { stdout } = await run(process.execPath, [distEntry, '--doctor'], {
      cwd: home,
      env: doctorEnv(home),
    });
    expect(stdout).toContain('embedded-mcp');
  });

  it('runs the doctor and emits valid JSON on stdout, with logs on stderr', async () => {
    // Everyone runs this test, some with a board in use, so it must find no
    // toolchain to probe. What it proves is about stdout, not about what is installed.
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'embedded-mcp-doctor-'));
    onTestFinished(() =>
      fs.rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }),
    );
    const { stdout } = await run(process.execPath, [distEntry, '--doctor', '--json'], {
      cwd: home,
      env: { ...doctorEnv(home), EMBEDDED_MCP_LOG_LEVEL: 'debug' },
    }).catch((err: { code?: unknown; signal?: unknown; stdout?: string; stderr?: string }) => {
      throw new Error(
        `doctor exited code=${String(err.code)} signal=${String(err.signal)}\nstderr=${err.stderr}\nstdout=${err.stdout}`,
      );
    });
    // Any stray log line on stdout would break this parse, which is the same
    // failure mode that would break the protocol stream.
    const parsed = JSON.parse(stdout) as {
      server: { version: string };
      reports: unknown[];
      toolchains: { id: string; found: boolean }[];
    };
    expect(parsed.server.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(Array.isArray(parsed.reports)).toBe(true);
    expect(parsed.toolchains.filter((tool) => tool.found)).toEqual([]);
  });

  it('rejects an unknown flag or invalid --log-level rather than starting up', async () => {
    await expect(run(process.execPath, [distEntry, '--nonsense'])).rejects.toMatchObject({
      code: 2,
    });
    await expect(
      run(process.execPath, [distEntry, '--log-level', 'verbose']),
    ).rejects.toMatchObject({
      code: 2,
    });
    await expect(run(process.execPath, [distEntry, '--allowed-root'])).rejects.toMatchObject({
      code: 2,
    });
  });

  it('starts and serves doctor/port_list in degraded mode when serialport is absent', async () => {
    const isolated = await fs.mkdtemp(path.join(os.tmpdir(), 'embedded-mcp-no-serial-'));
    onTestFinished(() =>
      fs.rm(isolated, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }),
    );
    await fs.cp(path.join(repoRoot, 'dist'), path.join(isolated, 'dist'), { recursive: true });
    await fs.copyFile(path.join(repoRoot, 'package.json'), path.join(isolated, 'package.json'));

    const isolatedEntry = path.join(isolated, 'dist', 'index.js');
    const { stdout } = await run(process.execPath, [isolatedEntry, '--doctor', '--json'], {
      cwd: isolated,
      env: doctorEnv(isolated),
    });
    const doctor = JSON.parse(stdout) as { server: { version: string }; toolchains: unknown[] };
    expect(doctor.server.version).toMatch(/^\d+\.\d+\.\d+/);

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [isolatedEntry, '--allowed-root', isolated],
      cwd: isolated,
      env: { ...doctorEnv(isolated), EMBEDDED_MCP_LOG_LEVEL: 'error' },
    });
    const client = new Client({ name: 'degraded-mode-test', version: '0.0.0' });
    await client.connect(transport);
    try {
      const result = await client.callTool({ name: 'port_list', arguments: {} });
      expect(result.isError).not.toBe(true);
    } finally {
      await client.close();
    }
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

  it('ships a prebuilt serial binding for every platform CI and the bundle promise', async () => {
    const prebuilds = path.join(
      repoRoot,
      'node_modules',
      '@serialport',
      'bindings-cpp',
      'prebuilds',
    );
    const entries = await fs.readdir(prebuilds).catch(() => [] as string[]);
    if (entries.length === 0) return; // optional dependency not installed
    expect(entries).toEqual(
      expect.arrayContaining([
        'darwin-x64+arm64',
        'linux-arm64',
        'linux-x64',
        'win32-arm64',
        'win32-x64',
      ]),
    );
  });

  it('keeps the launcher runnable on POSIX: a node shebang and LF line endings', async () => {
    const launcher = await fs.readFile(path.join(repoRoot, 'bin', 'embedded-mcp.js'), 'utf8');
    expect(launcher.startsWith('#!/usr/bin/env node\n')).toBe(true);
    expect(launcher).not.toContain('\r');
  });

  it('has no runtime dependencies besides the optional serial binding', async () => {
    // The SDK and zod are compiled into the bundle, which is deliberate: a
    // dependency added here would be installed, but silently unused.
    const pkg = JSON.parse(await fs.readFile(path.join(repoRoot, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
    };
    expect(pkg.dependencies ?? {}).toEqual({});
  });
});

describe('line endings', () => {
  it('keeps captured fixtures byte-exact and everything else LF', async () => {
    const attributes = await fs.readFile(path.join(repoRoot, '.gitattributes'), 'utf8');
    const rules = attributes.split('\n').filter((line) => line && !line.startsWith('#'));
    expect(rules[0]).toBe('* text=auto eol=lf');
    // Last match wins per attribute, so this only protects fixtures from the
    // rules above it if it stays at the end.
    expect(rules.at(-1)).toBe('test/fixtures/** -text');
  });
});

describe('third-party notices', () => {
  it('ships the licence of everything compiled into the bundle', async () => {
    const notices = await fs.readFile(
      path.join(repoRoot, 'dist', 'THIRD-PARTY-NOTICES.md'),
      'utf8',
    );
    // fast-uri is BSD-3-Clause, whose notice must travel with the binary form.
    for (const name of ['@modelcontextprotocol/server', 'zod', 'ajv', 'fast-uri']) {
      expect(notices).toContain(`## ${name} `);
    }
  });
});
