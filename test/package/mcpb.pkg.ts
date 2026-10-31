/**
 * Guards on the MCPB bundle's contract with its host, and on how the bundle is made.
 *
 * The host fills in the manifest's placeholders, and a mistake here fails quietly
 * on the user's machine. The worst case is a project folder that never reaches
 * the server: it then allows nothing, and every build is refused for a reason
 * that has nothing to do with what the user did.
 *
 * The build script reaches the server, so it only runs in the release job. What it
 * decides without running anything is proved here. Importing it starts no build.
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ADAPTER_IDS } from '../../src/core/config/schema.js';

interface UserConfigEntry {
  type: string;
  required?: boolean;
  multiple?: boolean;
  default?: unknown;
  description: string;
}
interface Manifest {
  manifest_version: string;
  name: string;
  version: string;
  repository?: unknown;
  server: {
    entry_point: string;
    mcp_config: {
      args: string[];
      env: Record<string, string>;
      platform_overrides: Record<string, { env: Record<string, string> }>;
    };
  };
  user_config: Record<string, UserConfigEntry>;
}

interface BuildMcpbModule {
  binTarget(bin: unknown, command: string): string;
  checksumLine(sha256: string, file: string): string;
}

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const buildScript = path.join(repoRoot, 'scripts', 'build-mcpb.mjs');
const { binTarget, checksumLine } = (await import(
  pathToFileURL(buildScript).href
)) as BuildMcpbModule;

const MCPB_PACKAGE = '@anthropic-ai/mcpb';

async function readManifest(): Promise<Manifest> {
  const text = await fs.readFile(path.join(repoRoot, 'packaging/mcpb/manifest.json'), 'utf8');
  return JSON.parse(text) as Manifest;
}

/** MCPB's own syntax, which only looks like a JavaScript template. */
function placeholder(name: string): string {
  return ['$', '{', name, '}'].join('');
}

function userConfigKeys(value: string): string[] {
  return [...value.matchAll(/\$\{user_config\.([^}]+)\}/g)].flatMap((m) => m[1] ?? []);
}

/** Splits the way loadConfig does, so these tests share its real behaviour. */
function roots(value: string, delimiter: string): string[] {
  return value.split(delimiter).filter(Boolean);
}

describe('the MCPB manifest', () => {
  it('uses a manifest version whose schema does not need newer hosts', async () => {
    expect((await readManifest()).manifest_version).toBe('0.3');
  });

  it('launches from dist/, the one path where the entry point starts itself', async () => {
    // Anywhere else the module loads, does nothing and exits 0, so the server
    // would silently fail to start inside the user's host.
    const { server } = await readManifest();
    expect(server.entry_point).toBe('dist/index.js');
    expect(server.mcp_config.args).toEqual([`${placeholder('__dirname')}/dist/index.js`]);
  });

  it('only reads env variables the server actually understands', async () => {
    const { server } = await readManifest();
    const loader = await fs.readFile(path.join(repoRoot, 'src/core/config/load.ts'), 'utf8');
    for (const name of Object.keys(server.mcp_config.env)) {
      expect(loader).toContain(`'${name}'`);
    }
  });

  it('makes every placeholder refer to a declared setting', async () => {
    const { server, user_config } = await readManifest();
    const windows = server.mcp_config.platform_overrides.win32?.env ?? {};
    const values = [...Object.values(server.mcp_config.env), ...Object.values(windows)];
    for (const key of values.flatMap(userConfigKeys)) {
      expect(Object.keys(user_config)).toContain(key);
    }
  });

  it('never maps a multiple-selection setting into an env value', async () => {
    // The host cannot substitute an array inside a string. It logs a warning and
    // leaves the literal placeholder, which loadConfig reads as "not answered",
    // so the user would pick folders and the server would allow none of them.
    const { server, user_config } = await readManifest();
    for (const key of Object.values(server.mcp_config.env).flatMap(userConfigKeys)) {
      expect(user_config[key]?.multiple).not.toBe(true);
    }
  });

  it('requires one project folder and suggests none, so no folder is allowed by default', async () => {
    const { user_config } = await readManifest();
    expect(user_config.project_root?.type).toBe('directory');
    expect(user_config.project_root?.required).toBe(true);
    expect(user_config.project_root?.default).toBeUndefined();
  });

  it('defaults optional settings, because the host leaves an unset one as a literal', async () => {
    const { server, user_config } = await readManifest();
    for (const key of Object.values(server.mcp_config.env).flatMap(userConfigKeys)) {
      const entry = user_config[key];
      if (!entry?.required) expect(entry?.default).toBeDefined();
    }
  });

  it('joins project folders with each platform own delimiter', async () => {
    const { server } = await readManifest();
    const posix = server.mcp_config.env.EMBEDDED_MCP_PROJECT_ROOTS;
    const windows = server.mcp_config.platform_overrides.win32?.env.EMBEDDED_MCP_PROJECT_ROOTS;
    const fill = (template: string | undefined, root: string, more: string) =>
      (template ?? '')
        .replace(placeholder('user_config.project_root'), root)
        .replace(placeholder('user_config.more_project_roots'), more);

    expect(roots(fill(posix, '/work/fw', ''), ':')).toEqual(['/work/fw']);
    expect(roots(fill(posix, '/work/fw', '/a:/b'), ':')).toEqual(['/work/fw', '/a', '/b']);
    // A drive letter's colon is why Windows cannot share the POSIX template.
    expect(roots(fill(windows, 'C:\\fw', ''), ';')).toEqual(['C:\\fw']);
    expect(roots(fill(windows, 'C:\\fw', 'D:\\a;E:\\b'), ';')).toEqual([
      'C:\\fw',
      'D:\\a',
      'E:\\b',
    ]);
  });

  it('tells users about every adapter id', async () => {
    const { user_config } = await readManifest();
    for (const id of ADAPTER_IDS) {
      expect(user_config.adapters?.description).toContain(id);
    }
  });
});

describe('the mcpb CLI', () => {
  const installed = path.join(repoRoot, 'node_modules', ...MCPB_PACKAGE.split('/'));

  async function pinned() {
    const pkg = JSON.parse(await fs.readFile(path.join(repoRoot, 'package.json'), 'utf8')) as {
      devDependencies: Record<string, string>;
    };
    const lock = JSON.parse(
      await fs.readFile(path.join(repoRoot, 'package-lock.json'), 'utf8'),
    ) as {
      packages: Record<string, { version: string; dev?: boolean; hasInstallScript?: boolean }>;
    };
    return {
      declared: pkg.devDependencies[MCPB_PACKAGE],
      locked: lock.packages[`node_modules/${MCPB_PACKAGE}`],
    };
  }

  it('finds the entry point whichever way a package writes its bin field', () => {
    // The string is what the installed package has, and the object is what the
    // lockfile shows for the same package.
    expect(binTarget('dist/cli/cli.js', 'mcpb')).toBe('dist/cli/cli.js');
    expect(binTarget({ mcpb: 'dist/cli/cli.js' }, 'mcpb')).toBe('dist/cli/cli.js');
  });

  it('refuses a package that has no such command, rather than running the wrong file', () => {
    expect(() => binTarget({ other: 'x.js' }, 'mcpb')).toThrow(/no "mcpb" command/);
    expect(() => binTarget(undefined, 'mcpb')).toThrow(/no "mcpb" command/);
  });

  it('is pinned to one exact version, so nothing moves it without a lockfile change', async () => {
    const { declared, locked } = await pinned();
    expect(declared).toMatch(/^\d+\.\d+\.\d+$/);
    expect(locked?.version).toBe(declared);
  });

  it('stays out of what users get, and brings no install script', async () => {
    const { locked } = await pinned();
    // The bundle's dependencies come from `npm ci --omit=dev`.
    expect(locked?.dev).toBe(true);
    expect(locked?.hasInstallScript).toBeUndefined();
  });

  it('runs from node_modules through this Node, the way the build script starts it', async () => {
    const { locked } = await pinned();
    const manifest = JSON.parse(
      await fs.readFile(path.join(installed, 'package.json'), 'utf8'),
    ) as {
      bin: unknown;
    };
    const entry = path.join(installed, binTarget(manifest.bin, 'mcpb'));
    const result = spawnSync(process.execPath, [entry, '--version'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe(locked?.version);
  });

  it('is never fetched by npx, which would ignore the lockfile', async () => {
    const script = await fs.readFile(buildScript, 'utf8');
    expect(script).not.toMatch(/\bnpx\(/);
    expect(script).not.toContain(`${MCPB_PACKAGE}@`);
  });
});

describe('the SHA256SUMS file', () => {
  const digest = createHash('sha256').update('not really a bundle').digest('hex');
  const bundle = path.join('some', 'folder', 'embedded-mcp-1.2.3.mcpb');

  it('is one LF-terminated line of a hash, two spaces and a name', () => {
    expect(checksumLine(digest, bundle)).toBe(`${digest}  embedded-mcp-1.2.3.mcpb\n`);
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
  });

  it('drops the folder, so the check works wherever the two files were saved', () => {
    expect(checksumLine(digest, bundle)).not.toMatch(/[/\\]/);
  });
});

describe('server.json', () => {
  it('keeps within the limit the registry enforces on descriptions', async () => {
    const text = await fs.readFile(path.join(repoRoot, 'server.json'), 'utf8');
    const server = JSON.parse(text) as { description: string };
    expect(server.description.length).toBeLessThanOrEqual(100);
  });
});
