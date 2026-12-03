import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../../../src/core/config/load.js';
import { buildOsInfo, lockDir } from '../../../../src/core/os/platform.js';

const osFor = (env: NodeJS.ProcessEnv) =>
  buildOsInfo('darwin', {
    homeDir: '/Users/dev',
    env,
  });

describe('a lock directory that is not absolute', () => {
  it('is dropped with a warning, wherever it was set, so locks stay shared', async () => {
    const env = { EMBEDDED_MCP_LOCK_DIR: 'relative/locks' };
    const { config, warnings } = await loadConfig(osFor(env));
    expect(config.lockDir).toBe(lockDir(osFor(env)));
    expect(config.lockDir).not.toContain('relative');
    expect(warnings.join(' ')).toContain('must be an absolute path');
  });

  it('warns about nothing when the directory is absolute', async () => {
    const { config, warnings } = await loadConfig(
      osFor({ EMBEDDED_MCP_LOCK_DIR: '/shared/locks' }),
    );
    expect(config.lockDir).toBe('/shared/locks');
    expect(warnings).toEqual([]);
  });
});

describe('configuration precedence', () => {
  it('rejects an explicitly selected missing file from CLI or environment', async () => {
    const missing = path.join(
      os.tmpdir(),
      `embedded-mcp-missing-${process.pid}-${Date.now()}.json`,
    );
    await expect(loadConfig(osFor({}), { configFile: missing })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    await expect(loadConfig(osFor({ EMBEDDED_MCP_CONFIG: missing }))).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
  });

  it('rejects unknown top-level and nested file settings', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'embedded-mcp-config-'));
    const configFile = path.join(dir, 'config.json');
    try {
      for (const data of [{ projetRoots: ['/a'] }, { safety: { confim: 'never' } }]) {
        await fs.writeFile(configFile, JSON.stringify(data));
        await expect(loadConfig(osFor({}), { configFile })).rejects.toMatchObject({
          code: 'INVALID_ARGUMENT',
        });
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('falls back to sane defaults with no settings at all', async () => {
    const { config } = await loadConfig(osFor({}));
    expect(config.logLevel).toBe('info');
    expect(config.defaults.baud).toBe(115_200);
    expect(config.safety.confirm).toBe('destructive');
    expect(config.safety.allowMassErase).toBe(false);
    expect(config.projectRoots).toEqual([]);
  });

  it('reads project roots from the environment, split on the path separator', async () => {
    const { config } = await loadConfig(osFor({ EMBEDDED_MCP_PROJECT_ROOTS: '/a:/b' }));
    expect(config.projectRoots).toEqual(['/a', '/b']);
  });

  it('lets command-line flags beat the environment', async () => {
    const { config } = await loadConfig(osFor({ EMBEDDED_MCP_PROJECT_ROOTS: '/from-env' }), {
      projectRoots: ['/from-cli'],
    });
    expect(config.projectRoots).toEqual(['/from-cli']);
  });

  it('treats an unanswered MCPB placeholder as unset rather than a real path', async () => {
    // Bundle hosts substitute an unset optional value as the literal
    // placeholder or an empty string. Taking either at face value produces a
    // baffling "no such file" error later.
    const { config } = await loadConfig(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: this literal is exactly what an MCP bundle host substitutes for an unanswered setting.
      osFor({ ARDUINO_CLI_PATH: '${user_config.arduino_cli_path}', OPENOCD_PATH: '   ' }),
    );
    expect(config.toolPaths['arduino-cli']).toBeUndefined();
    expect(config.toolPaths.openocd).toBeUndefined();
  });

  it('refuses a mistyped adapter rather than enabling every adapter', async () => {
    await expect(loadConfig(osFor({ EMBEDDED_MCP_ADAPTERS: 'arduino,espidff' }))).rejects.toThrow();
    await expect(loadConfig(osFor({ EMBEDDED_MCP_ADAPTERS: 'typo' }))).rejects.toThrow();
  });

  it('narrows to the adapters named, including the newer ones', async () => {
    const { config } = await loadConfig(osFor({ EMBEDDED_MCP_ADAPTERS: 'arduino, pico' }));
    expect(config.adapters).toEqual(['arduino', 'pico']);
  });

  it('accepts an explicit tool path from the environment', async () => {
    const { config } = await loadConfig(osFor({ ARDUINO_CLI_PATH: '/opt/custom/arduino-cli' }));
    expect(config.toolPaths['arduino-cli']).toBe('/opt/custom/arduino-cli');
  });

  it('does not map IDF_PATH (an SDK root) to toolPaths["idf.py"]', async () => {
    const { config, sources } = await loadConfig(osFor({ IDF_PATH: '/opt/esp/esp-idf' }));
    expect(config.toolPaths['idf.py']).toBeUndefined();
    expect(sources.envKeys).not.toContain('IDF_PATH');
  });

  it('ignores an unrecognised value rather than failing to start', async () => {
    const { config } = await loadConfig(osFor({ EMBEDDED_MCP_SERIAL_BACKEND: 'telepathy' }));
    expect(config.serial.backend).toBe('auto');
  });

  it('parses booleans in the spellings people actually use', async () => {
    for (const raw of ['1', 'true', 'yes', 'on']) {
      const { config } = await loadConfig(osFor({ EMBEDDED_MCP_ALLOW_MASS_ERASE: raw }));
      expect(config.safety.allowMassErase, raw).toBe(true);
    }
    for (const raw of ['0', 'false', 'no']) {
      const { config } = await loadConfig(osFor({ EMBEDDED_MCP_ALLOW_MASS_ERASE: raw }));
      expect(config.safety.allowMassErase, raw).toBe(false);
    }
  });

  it('records which environment variables were used, for the doctor', async () => {
    const { sources } = await loadConfig(
      osFor({ EMBEDDED_MCP_PROJECT_ROOTS: '/a', ARDUINO_CLI_PATH: '/x/arduino-cli' }),
    );
    expect(sources.envKeys).toContain('EMBEDDED_MCP_PROJECT_ROOTS');
    expect(sources.envKeys).toContain('ARDUINO_CLI_PATH');
  });

  it('always resolves a cache and lock directory', async () => {
    const { config } = await loadConfig(osFor({}));
    expect(config.cacheDir).toContain('embedded-mcp');
    expect(config.lockDir).toContain('embedded-mcp');
  });
});
