/**
 * Finding ESP-IDF on a machine whose MCP host has no IDF variables set, and
 * turning it into a runnable setup. Windows layouts are tested from any host
 * through an injected win32 `OsInfo` and an in-memory filesystem holding the
 * registry and activation script recorded from a real EIM install.
 */

import fs from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { findIdfInstalls, parseEimRegistry } from '../../../../src/adapters/espidf/install.js';
import { IdfRuntime } from '../../../../src/adapters/espidf/runtime.js';
import type { AdapterContext } from '../../../../src/adapters/types.js';
import { ConfigSchema } from '../../../../src/core/config/schema.js';
import { silentLogger } from '../../../../src/core/logging.js';
import { buildOsInfo } from '../../../../src/core/os/platform.js';
import { ToolchainLocator } from '../../../../src/core/toolchain/locator.js';
import { FakeProcessRunner } from '../../../helpers/fake-runner.js';
import { idfFixture, MemoryFs, makeStub, tempDir, windowsEimLayout } from './helpers.js';

const win = (env: NodeJS.ProcessEnv = {}) => buildOsInfo('win32', { env });

describe('EIM registry', () => {
  it('reads the recorded eim_idf.json and marks the selected installation', () => {
    const parsed = parseEimRegistry(idfFixture('eim_idf.json'));
    expect(parsed?.selectedId).toBe('esp-idf-41d33afbed1e482f84765f24f056066d');
    expect(parsed?.entries).toEqual([
      {
        name: 'v5.5.5',
        path: 'C:\\esp\\v5.5.5\\esp-idf',
        toolsPath: 'C:\\Espressif\\tools',
        python: 'C:\\Espressif\\tools\\python\\v5.5.5\\venv\\Scripts\\python.exe',
        activationScript: 'C:\\Espressif\\tools\\Microsoft.v5.5.5.PowerShell_profile.ps1',
        selected: true,
      },
    ]);
  });

  it('rejects a file of another shape rather than trusting it', () => {
    expect(parseEimRegistry('{"idfInstalled": {"a": 1}}')).toBeUndefined();
    expect(parseEimRegistry('not json')).toBeUndefined();
    expect(parseEimRegistry('{"idfInstalled": [{"name": 5}]}')?.entries).toEqual([]);
  });

  it('puts the selected entry first even when an older one is listed before it', () => {
    const parsed = parseEimRegistry(
      JSON.stringify({
        idfInstalled: [
          { id: 'a', name: 'v5.4.1', path: 'C:\\esp\\v5.4.1\\esp-idf' },
          { id: 'b', name: 'v5.3.2', path: 'C:\\esp\\v5.3.2\\esp-idf' },
        ],
        idfSelectedId: 'b',
      }),
    );
    expect(parsed?.entries.map((e) => e.name)).toEqual(['v5.3.2', 'v5.4.1']);
  });
});

describe('finding installations on Windows with nothing set in the environment', () => {
  it('finds EIM through C:\\Espressif\\tools\\eim_idf.json and reads the version from cmake', async () => {
    const files = new MemoryFs(null);
    windowsEimLayout(files);
    const search = await findIdfInstalls(win(), files);
    expect(search.installs).toHaveLength(1);
    expect(search.installs[0]).toMatchObject({
      source: 'eim',
      idfPath: 'C:\\esp\\v5.5.5\\esp-idf',
      version: '5.5.5',
      selected: true,
    });
    expect(search.steps).toContainEqual({
      where: 'IDF_PATH',
      outcome: 'missing',
      detail: 'not set in this environment',
    });
  });

  it('prefers IDF_PATH from the host over the registry, and the configured idf.py over both', async () => {
    const files = new MemoryFs(null);
    windowsEimLayout(files);
    files.set('D:\\idf\\tools\\idf.py', '').set('E:\\other\\tools\\idf.py', '');

    const fromEnv = await findIdfInstalls(win({ IDF_PATH: 'D:\\idf' }), files);
    expect(fromEnv.installs.find((i) => i.selected)?.idfPath).toBe('D:\\idf');

    const fromConfig = await findIdfInstalls(
      win({ IDF_PATH: 'D:\\idf' }),
      files,
      'E:\\other\\tools\\idf.py',
    );
    expect(fromConfig.installs.find((i) => i.selected)?.idfPath).toBe('E:\\other');
    expect(fromConfig.installs).toHaveLength(3);
  });

  it('records a registry entry whose checkout is gone as invalid instead of using it', async () => {
    const files = new MemoryFs(null);
    files.set('C:\\Espressif\\tools\\eim_idf.json', idfFixture('eim_idf.json'));
    const search = await findIdfInstalls(win(), files);
    expect(search.installs).toEqual([]);
    expect(search.steps.some((s) => s.outcome === 'invalid' && s.detail?.includes('idf.py'))).toBe(
      true,
    );
  });

  it('ignores an unsubstituted MCPB placeholder in IDF_PATH', async () => {
    const files = new MemoryFs(null);
    // What MCPB leaves behind when a user_config value is never filled in.
    const placeholder = ['$', '{user_config.idf_path}'].join('');
    const search = await findIdfInstalls(win({ IDF_PATH: placeholder }), files);
    expect(search.steps[0]).toMatchObject({ where: 'IDF_PATH', outcome: 'missing' });
  });
});

describe('the runtime on a Windows host started from Git Bash', () => {
  let dir: string;
  let python: string;

  beforeAll(async () => {
    dir = await tempDir('espidf-runtime-');
    python = await makeStub(dir, 'python.exe');
  });
  afterAll(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  const context = (runner: FakeProcessRunner): AdapterContext => {
    const os = win({
      MSYSTEM: 'MINGW64',
      MSYS: 'disable_pcon',
      Path: 'C:\\Windows\\system32',
      SYSTEMROOT: 'C:\\Windows',
    });
    const config = ConfigSchema.parse({ toolPaths: { python } });
    const logger = silentLogger();
    return {
      os,
      config,
      logger,
      runner,
      locator: new ToolchainLocator({ os, runner, logger, overrides: config.toolPaths }),
      cacheDir: '',
    } as unknown as AdapterContext;
  };

  it('captures the environment from the activation script and runs idf.py without MSYS markers', async () => {
    const files = new MemoryFs(null);
    windowsEimLayout(files);
    const runner = new FakeProcessRunner()
      .on('python.exe', ['--version'])
      .reply({ stdout: 'Python 3.11.15\n' })
      .on('python.exe', ['C:\\esp\\v5.5.5\\esp-idf\\tools\\idf.py', '--version'])
      .reply({ stdout: idfFixture('idf-version.stdout.txt') });
    const runtime = new IdfRuntime(context(runner), files);

    const setup = await runtime.require();
    expect(setup.env.source).toBe('activation-script');
    expect(setup.childEnv.MSYSTEM).toBeUndefined();
    expect(setup.childEnv.MSYS).toBeUndefined();
    expect(setup.childEnv.IDF_PATH).toBe('C:\\esp\\v5.5.5\\esp-idf');
    expect(setup.childEnv.PATH?.split(';')[0]).toBe(
      'C:\\Espressif\\tools\\ccache\\4.12.1\\ccache-4.12.1-windows-x86_64',
    );
    expect(setup.childEnv.PATH?.endsWith('C:\\Windows\\system32')).toBe(true);

    const run = await runtime.runIdf(setup, ['--version'], { timeoutMs: 1000 });
    expect(run.stdout).toContain('ESP-IDF v5.5.5');
    const last = runner.calls[runner.calls.length - 1];
    expect(last?.command).toBe(python);
    expect(last?.args).toEqual(['C:\\esp\\v5.5.5\\esp-idf\\tools\\idf.py', '--version']);
    expect(last?.options.env?.MSYSTEM).toBeUndefined();
    // No shell, no activation script execution: the only processes are the probes and idf.py.
    expect(runner.calls.every((c) => c.command === python)).toBe(true);
  });

  it('explains a missing installation with where it looked', async () => {
    const runtime = new IdfRuntime(context(new FakeProcessRunner()), new MemoryFs(null));
    await expect(runtime.require()).rejects.toMatchObject({
      code: 'TOOLCHAIN_NOT_FOUND',
      details: { looked: expect.arrayContaining(['C:\\Espressif\\tools\\eim_idf.json: missing']) },
    });
  });

  it('reports an installation whose Python is gone as ENV_NOT_READY, naming the registered path', async () => {
    const files = new MemoryFs(null);
    windowsEimLayout(files);
    const ctx = context(new FakeProcessRunner());
    ctx.config = ConfigSchema.parse({});
    // No override: only the registered and versioned paths remain. Even where
    // they exist on the test host, the fake runner fails every version probe.
    ctx.locator = new ToolchainLocator({
      os: ctx.os,
      runner: ctx.runner,
      logger: ctx.logger,
      overrides: {},
    });
    const probe = await new IdfRuntime(ctx, files).probe();
    expect(probe.python).toBeUndefined();
    expect(probe.problem?.code).toBe('ENV_NOT_READY');
    expect(probe.problem?.remediation?.[0]).toContain('python.exe');
  });
});
