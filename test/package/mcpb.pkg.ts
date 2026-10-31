/**
 * Guards on the MCPB bundle's contract with its host.
 *
 * The host fills in the manifest's placeholders, and a mistake here fails quietly
 * on the user's machine. The worst case is a project folder that never reaches
 * the server: it then allows nothing, and every build is refused for a reason
 * that has nothing to do with what the user did.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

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

describe('server.json', () => {
  it('keeps within the limit the registry enforces on descriptions', async () => {
    const text = await fs.readFile(path.join(repoRoot, 'server.json'), 'utf8');
    const server = JSON.parse(text) as { description: string };
    expect(server.description.length).toBeLessThanOrEqual(100);
  });
});
