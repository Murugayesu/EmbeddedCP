/**
 * Installations on the platforms this machine is not: EIM's Linux and macOS
 * layouts, injected through `path.posix`.
 *
 * Nothing here has seen a real Linux or macOS install. `activate_idf_v5.5.5.sh`
 * is EIM's own template with its placeholders filled in by hand, and the expected
 * paths come from EIM's source: see test/fixtures/esp-idf/5.5.5/linux/README.md.
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildChildEnv, parseShellActivation } from '../../../../src/adapters/espidf/env.js';
import { EnvCache, EnvCaptureError } from '../../../../src/adapters/espidf/env-cache.js';
import type { IdfInstall } from '../../../../src/adapters/espidf/install.js';
import { findIdfInstalls, parseEimRegistry } from '../../../../src/adapters/espidf/install.js';
import { idfPythonSpec } from '../../../../src/adapters/espidf/specs.js';
import { silentLogger } from '../../../../src/core/logging.js';
import type { PlatformId } from '../../../../src/core/os/platform.js';
import { buildOsInfo } from '../../../../src/core/os/platform.js';
import type { ResolvedExecutable } from '../../../../src/core/process/runner.js';
import { FakeProcessRunner } from '../../../helpers/fake-runner.js';
import { MemoryFs, windowsEimLayout } from './helpers.js';

const activation = readFileSync(
  new URL('../../../fixtures/esp-idf/5.5.5/linux/activate_idf_v5.5.5.sh', import.meta.url),
  'utf8',
);

const posix = (platform: PlatformId = 'linux', env: NodeJS.ProcessEnv = {}) =>
  buildOsInfo(platform, { homeDir: '/home/user', env });

const VERSION_CMAKE =
  'set(IDF_VERSION_MAJOR 5)\nset(IDF_VERSION_MINOR 5)\nset(IDF_VERSION_PATCH 5)\n';

/** A directory listing the in-memory tree can answer, for the version folders. */
class ListingFs extends MemoryFs {
  constructor(private readonly dirs: Record<string, string[]>) {
    super(null);
  }

  override async list(dir: string): Promise<string[]> {
    return this.dirs[dir] ?? [];
  }
}

describe("EIM's POSIX activation script", () => {
  const parsed = parseShellActivation(activation);

  it('reads the variables from the heredoc they actually live in', () => {
    expect(parsed.vars).toMatchObject({
      IDF_PATH: '/home/user/.espressif/v5.5.5/esp-idf',
      IDF_TOOLS_PATH: '/home/user/.espressif/tools',
      ESP_ROM_ELF_DIR: '/home/user/.espressif/tools/esp-rom-elfs/20241011/',
      IDF_PYTHON_ENV_PATH: '/home/user/.espressif/tools/python/v5.5.5/venv',
      IDF_CCACHE_ENABLE: '1',
    });
  });

  it('keeps the colons inside a value', () => {
    expect(parsed.vars.IDF_COMPONENT_LOCAL_STORAGE_URL).toBe('file:///home/user/.espressif/tools');
  });

  it('reads PATH from inside the add_to_path function', () => {
    expect(parsed.pathEntries).toContain(
      '/home/user/.espressif/tools/xtensa-esp-elf/esp-14.2.0_20260121/xtensa-esp-elf/bin',
    );
    expect(parsed.pathEntries.every((p) => p.startsWith('/'))).toBe(true);
  });

  it('does not count the version variables it computes at run time as a problem', () => {
    expect(parsed.warnings).toEqual([]);
    expect(parsed.vars.ESP_IDF_VERSION).toBeUndefined();
  });

  it('skips a heredoc value the script would expand', () => {
    const text = "get_env_var_pairs() {\ncat << 'EOF'\nIDF_PATH:/opt/idf\nBAD:$HOME/x\nEOF\n}\n";
    const result = parseShellActivation(text);
    expect(result.vars).toEqual({ IDF_PATH: '/opt/idf' });
    expect(result.warnings).toHaveLength(1);
  });

  it('still reads plain export lines from a hand-written script', () => {
    const result = parseShellActivation(
      'export IDF_PATH="/opt/idf"\nexport PATH="/opt/bin:$PATH"\n',
    );
    expect(result.vars).toEqual({ IDF_PATH: '/opt/idf' });
    expect(result.pathEntries).toEqual(['/opt/bin']);
  });
});

describe('the EIM registry', () => {
  const registry = (status?: string) =>
    JSON.stringify({
      idfInstalled: [
        {
          id: 'a',
          name: 'v5.5.5',
          path: '/home/user/.espressif/v5.5.5/esp-idf',
          idfToolsPath: '/home/user/.espressif/tools',
          ...(status ? { status } : {}),
        },
      ],
      idfSelectedId: 'a',
      version: '3.0',
    });

  it.each(['in_progress', 'failed', 'being_repaired', 'broken'])('passes over a %s entry', (s) => {
    const parsed = parseEimRegistry(registry(s));
    expect(parsed?.entries).toEqual([]);
    expect(parsed?.skipped).toEqual([{ name: 'v5.5.5', status: s }]);
  });

  it.each([undefined, 'finished'])('uses an entry whose status is %s', (s) => {
    expect(parseEimRegistry(registry(s))?.entries).toHaveLength(1);
  });

  it('says why an interrupted install was not used', async () => {
    const os = posix();
    const file = '/home/user/.espressif/tools/eim_idf.json';
    const files = new MemoryFs(null).set(file, registry('in_progress'));
    const search = await findIdfInstalls(os, files);
    expect(search.installs).toEqual([]);
    expect(search.steps.find((s) => s.detail?.includes('in_progress'))?.outcome).toBe('invalid');
  });
});

describe('finding an installation with no registry', () => {
  const withIdf = (files: MemoryFs, dir: string, sep: string) =>
    files
      .set(`${dir}${sep}tools${sep}idf.py`, '#')
      .set(`${dir}${sep}tools${sep}cmake${sep}version.cmake`, VERSION_CMAKE);

  it.each(['linux', 'darwin'] as const)("finds EIM's default checkout on %s", async (platform) => {
    const files = new ListingFs({ '/home/user/.espressif': ['tools', 'v5.5.5', 'v5.4.1'] });
    withIdf(files, '/home/user/.espressif/v5.5.5/esp-idf', '/');
    withIdf(files, '/home/user/.espressif/v5.4.1/esp-idf', '/');
    const search = await findIdfInstalls(posix(platform), files);
    expect(search.installs.map((i) => i.idfPath)).toEqual([
      '/home/user/.espressif/v5.5.5/esp-idf',
      '/home/user/.espressif/v5.4.1/esp-idf',
    ]);
    expect(search.installs[0]?.selected).toBe(true);
  });

  it('finds the manual checkouts the getting-started guide describes', async () => {
    const files = new ListingFs({ '/home/user/esp': ['esp-idf', 'v5.5', 'projects'] });
    withIdf(files, '/home/user/esp/esp-idf', '/');
    withIdf(files, '/home/user/esp/v5.5/esp-idf', '/');
    const search = await findIdfInstalls(posix(), files);
    expect(search.installs.map((i) => i.idfPath)).toEqual([
      '/home/user/esp/esp-idf',
      '/home/user/esp/v5.5/esp-idf',
    ]);
  });

  it("finds EIM's default checkout on Windows, and the legacy installer's", async () => {
    const os = buildOsInfo('win32', { homeDir: 'C:\\Users\\user', env: {} });
    const files = new ListingFs({
      'C:\\esp': ['v5.5.5'],
      'C:\\Espressif\\frameworks': ['esp-idf-v5.3.1'],
    });
    withIdf(files, 'C:\\esp\\v5.5.5\\esp-idf', '\\');
    withIdf(files, 'C:\\Espressif\\frameworks\\esp-idf-v5.3.1', '\\');
    const search = await findIdfInstalls(os, files);
    expect(search.installs.map((i) => i.idfPath)).toEqual([
      'C:\\esp\\v5.5.5\\esp-idf',
      'C:\\Espressif\\frameworks\\esp-idf-v5.3.1',
    ]);
  });
});

describe('the ESP-IDF Python', () => {
  it('uses bin on POSIX and Scripts on Windows, with python3 as a fallback', () => {
    const linux = idfPythonSpec().versionedCandidates?.(posix()) ?? [];
    expect(linux[0]).toMatchObject({
      root: '/home/user/.espressif/tools/python',
      subdir: ['venv', 'bin'],
      binaryNames: ['python', 'python3'],
    });
    const win = buildOsInfo('win32', { homeDir: 'C:\\Users\\user', env: {} });
    const windows = idfPythonSpec().versionedCandidates?.(win) ?? [];
    expect(windows[0]).toMatchObject({ subdir: ['venv', 'Scripts'], binaryNames: ['python.exe'] });
  });

  it('prefers what the installer registered, then an activated venv', () => {
    const os = posix('darwin', { IDF_PYTHON_ENV_PATH: '/home/user/venv' });
    expect(idfPythonSpec('/pinned/python').candidates(os)).toEqual([
      '/pinned/python',
      '/home/user/venv/bin/python',
      '/home/user/venv/bin/python3',
    ]);
  });
});

describe('the environment a child gets', () => {
  it('drops a leftover IDF_TARGET, which would fight the project', () => {
    const env = buildChildEnv(
      posix(),
      { IDF_TARGET: 'esp32s3', PATH: '/usr/bin' },
      {
        vars: {},
        pathEntries: [],
      },
    );
    expect(env.IDF_TARGET).toBeUndefined();
  });

  it('drops esptool defaults, so a dry run shows everything a write will do', () => {
    const env = buildChildEnv(
      posix(),
      { ESPTOOL_FS: '2MB', ESPTOOL_BEFORE: 'no_reset', ESPTOOL_PORT: '/dev/ttyUSB9', HOME: '/h' },
      { vars: {}, pathEntries: [] },
    );
    expect(Object.keys(env).filter((k) => k.startsWith('ESPTOOL'))).toEqual([]);
    expect(env.HOME).toBe('/h');
  });
});

describe('an activation script this server cannot read', () => {
  const capture = (runner: FakeProcessRunner, files: MemoryFs, install: IdfInstall) =>
    new EnvCache().capture({
      os: buildOsInfo('win32', { env: {} }),
      files,
      install,
      cacheDir: '',
      exporter: {
        runner,
        python: 'python.exe' as unknown as ResolvedExecutable,
        logger: silentLogger(),
      },
    });

  const install = (files: MemoryFs): IdfInstall => {
    const layout = windowsEimLayout(files);
    return {
      source: 'eim',
      name: 'v5.5.5',
      idfPath: layout.idfPath,
      toolsPath: layout.toolsPath,
      activationScript: 'C:\\Espressif\\tools\\activate_future_format.bat',
      selected: true,
    };
  };

  it('falls back to idf_tools.py export instead of giving up', async () => {
    const files = new MemoryFs(null);
    const target = install(files);
    files.set(target.activationScript ?? '', '@echo off\r\nset WHATEVER=1\r\n');
    const runner = new FakeProcessRunner().default({
      stdout: 'PATH=C:\\Espressif\\tools\\cmake\\bin;%PATH%\n',
    });
    const env = await capture(runner, files, target);
    expect(env.source).toBe('idf-tools-export');
    expect(env.pathEntries).toEqual(['C:\\Espressif\\tools\\cmake\\bin']);
  });

  it('reports the export failure when both routes fail', async () => {
    const files = new MemoryFs(null);
    const target = install(files);
    files.set(target.activationScript ?? '', 'nonsense');
    const runner = new FakeProcessRunner().default({ code: 1, stderr: 'no tools' });
    await expect(capture(runner, files, target)).rejects.toBeInstanceOf(EnvCaptureError);
  });
});
