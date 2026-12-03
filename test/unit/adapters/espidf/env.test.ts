/**
 * Capturing ESP-IDF's environment without running a shell.
 *
 * Parsers run against the activation script and export output recorded from a
 * real EIM 2.0 / ESP-IDF 5.5.5 install on Windows; the Windows behaviour is
 * exercised from any host through an injected win32 `OsInfo`.
 */

import { describe, expect, it } from 'vitest';
import {
  buildChildEnv,
  MSYS_VARIABLES,
  parseExportKeyValue,
  parsePowerShellActivation,
  parseShellActivation,
} from '../../../../src/adapters/espidf/env.js';
import { EnvCache, exportVars } from '../../../../src/adapters/espidf/env-cache.js';
import type { IdfInstall } from '../../../../src/adapters/espidf/install.js';
import { silentLogger } from '../../../../src/core/logging.js';
import { buildOsInfo } from '../../../../src/core/os/platform.js';
import { markResolved } from '../../../../src/core/process/runner.js';
import { FakeProcessRunner } from '../../../helpers/fake-runner.js';
import { idfFixture, MemoryFs, windowsEimLayout } from './helpers.js';

const win = buildOsInfo('win32');

describe('reading the EIM PowerShell activation script as data', () => {
  const parsed = parsePowerShellActivation(idfFixture('Microsoft.v5.5.5.PowerShell_profile.ps1'));

  it('takes every literal from the $env_var_pairs table', () => {
    expect(parsed.vars).toEqual({
      IDF_TOOLS_PATH: 'C:\\Espressif\\tools',
      IDF_COMPONENT_LOCAL_STORAGE_URL: 'file://C:\\Espressif\\tools',
      IDF_PATH: 'C:\\esp\\v5.5.5\\esp-idf',
      ESP_ROM_ELF_DIR: 'C:\\Espressif\\tools\\esp-rom-elfs\\20241011/',
      OPENOCD_SCRIPTS:
        'C:\\Espressif\\tools\\openocd-esp32\\v0.12.0-esp32-20260424/openocd-esp32/share/openocd/scripts',
      IDF_PYTHON_ENV_PATH: 'C:\\Espressif\\tools\\python\\v5.5.5\\venv',
      IDF_CCACHE_ENABLE: '1',
    });
    expect(parsed.warnings).toEqual([]);
  });

  it('reads the toolchain PATH entries and drops the trailing $env:PATH placeholder', () => {
    expect(parsed.pathEntries).toHaveLength(17);
    expect(parsed.pathEntries[0]).toBe(
      'C:\\Espressif\\tools\\ccache\\4.12.1\\ccache-4.12.1-windows-x86_64',
    );
    expect(parsed.pathEntries).toContain('C:\\Espressif\\tools\\cmake\\3.30.2\\bin');
    expect(parsed.pathEntries).toContain(
      'C:\\Espressif\\tools\\xtensa-esp-elf\\esp-14.2.0_20260121\\xtensa-esp-elf\\bin',
    );
    expect(parsed.pathEntries[parsed.pathEntries.length - 1]).toBe(
      'C:\\Espressif\\tools\\python\\v5.5.5\\venv\\Scripts',
    );
    expect(parsed.pathEntries.some((p) => p.includes('$'))).toBe(false);
  });

  it('skips an interpolated value instead of passing PowerShell syntax to a child', () => {
    const result = parsePowerShellActivation(
      '$env_var_pairs = @{\n    "IDF_PATH" = "C:\\idf"\n    "HOME_COPY" = "$env:USERPROFILE"\n}\n$env:PATH = "C:\\a;$env:PATH"\n',
    );
    expect(result.vars).toEqual({ IDF_PATH: 'C:\\idf' });
    expect(result.warnings[0]).toContain('HOME_COPY');
    expect(result.pathEntries).toEqual(['C:\\a']);
  });
});

describe('reading idf_tools.py export --format key-value', () => {
  it('parses the output recorded with IDF_TOOLS_PATH at the parent of the EIM tools directory', () => {
    const parsed = parseExportKeyValue(
      idfFixture('idf-tools-export-eim-parent-root.stdout.txt'),
      ';',
    );
    expect(parsed.vars.OPENOCD_SCRIPTS).toContain('openocd-esp32');
    expect(parsed.vars.ESP_IDF_VERSION).toBe('5.5');
    expect(parsed.vars.IDF_DEACTIVATE_FILE_PATH).toBeUndefined();
    expect(parsed.pathEntries).toContain('C:\\Espressif\\tools\\cmake\\3.30.2\\bin');
    expect(parsed.pathEntries).not.toContain('%PATH%');
  });

  it('strips the POSIX $PATH placeholder too', () => {
    expect(
      parseExportKeyValue('PATH=/a/bin:/b/bin:$PATH\nIDF_PATH=/idf\n', ':').pathEntries,
    ).toEqual(['/a/bin', '/b/bin']);
  });

  it('records that the export fails on an EIM install pointed at its own tools directory', () => {
    // The reason exportVars() points IDF_TOOLS_PATH at the parent.
    expect(idfFixture('idf-tools-export-eim.stderr.txt')).toContain(
      'tool xtensa-esp-elf-gdb has no installed versions',
    );
  });
});

describe('the export strategy on an EIM install', () => {
  it('points IDF_TOOLS_PATH at the parent of the tools directory, where idf_tools.py looks', () => {
    const install: IdfInstall = {
      source: 'eim',
      name: 'v5.5.5',
      idfPath: 'C:\\esp\\v5.5.5\\esp-idf',
      toolsPath: 'C:\\Espressif\\tools',
      python: 'C:\\Espressif\\tools\\python\\v5.5.5\\venv\\Scripts\\python.exe',
      selected: true,
    };
    expect(exportVars(win, install)).toEqual({
      IDF_PATH: 'C:\\esp\\v5.5.5\\esp-idf',
      IDF_TOOLS_PATH: 'C:\\Espressif',
      IDF_PYTHON_ENV_PATH: 'C:\\Espressif\\tools\\python\\v5.5.5\\venv',
    });
  });

  it('leaves a classic IDF_TOOLS_PATH alone', () => {
    const install: IdfInstall = {
      source: 'env',
      name: 'IDF_PATH',
      idfPath: '/home/u/esp/esp-idf',
      toolsPath: '/home/u/.espressif',
      selected: true,
    };
    expect(exportVars(buildOsInfo('linux'), install).IDF_TOOLS_PATH).toBe('/home/u/.espressif');
  });
});

describe('the environment handed to an ESP-IDF child', () => {
  const captured = {
    vars: { IDF_PATH: 'C:\\idf', IDF_TOOLS_PATH: 'C:\\Espressif\\tools' },
    pathEntries: ['C:\\tools\\cmake\\bin'],
  };

  it('removes every MSYS marker, because idf.py exits 0 doing nothing when MSYSTEM is set', () => {
    // Recorded: under MSYSTEM, idf.py prints a warning and exits 0 without running.
    expect(idfFixture('idf-version-under-msystem.exit.txt').trim()).toBe('0');
    expect(idfFixture('idf-version-under-msystem.stdout.txt')).not.toContain('ESP-IDF v5.5.5');

    const host = Object.fromEntries(MSYS_VARIABLES.map((v) => [v, 'x']));
    const env = buildChildEnv(
      win,
      { ...host, MSYSTEM: 'MINGW64', SYSTEMROOT: 'C:\\Windows' },
      captured,
    );
    for (const v of MSYS_VARIABLES) expect(env[v]).toBeUndefined();
    expect(env.SYSTEMROOT).toBe('C:\\Windows');
  });

  it('removes MSYS markers whatever their case on Windows', () => {
    const env = buildChildEnv(win, { Msystem: 'MINGW64' }, captured);
    expect(Object.keys(env).some((k) => k.toUpperCase() === 'MSYSTEM')).toBe(false);
  });

  it('folds Path and PATH into one variable with the captured entries first', () => {
    const env = buildChildEnv(
      win,
      { Path: 'C:\\Windows\\system32;C:\\tools\\cmake\\bin' },
      captured,
    );
    expect(Object.keys(env).filter((k) => k.toUpperCase() === 'PATH')).toEqual(['PATH']);
    expect(env.PATH).toBe('C:\\tools\\cmake\\bin;C:\\Windows\\system32');
  });

  it('replaces a stale IDF_PATH and drops PYTHONHOME from the host', () => {
    const env = buildChildEnv(
      win,
      { IDF_PATH: 'D:\\old-idf', PYTHONHOME: 'C:\\Python39', PYTHONPATH: 'x' },
      captured,
    );
    expect(env.IDF_PATH).toBe('C:\\idf');
    expect(env.PYTHONHOME).toBeUndefined();
    expect(env.PYTHONPATH).toBeUndefined();
  });
});

describe('a POSIX activation script', () => {
  it('reads export lines and the PATH prefix', () => {
    const parsed = parseShellActivation(
      'export IDF_PATH="/home/u/esp/v5.5.5/esp-idf"\nexport PATH="/home/u/.espressif/tools/cmake/bin:$PATH"\nexport X="$HOME/y"\n',
    );
    expect(parsed.vars).toEqual({ IDF_PATH: '/home/u/esp/v5.5.5/esp-idf' });
    expect(parsed.pathEntries).toEqual(['/home/u/.espressif/tools/cmake/bin']);
    expect(parsed.warnings[0]).toContain('X');
  });
});

describe('caching the captured environment', () => {
  const install = (files: MemoryFs, withScript: boolean): IdfInstall => {
    const layout = windowsEimLayout(files);
    return {
      source: 'eim',
      name: 'v5.5.5',
      idfPath: layout.idfPath,
      toolsPath: layout.toolsPath,
      python: layout.python,
      ...(withScript ? { activationScript: layout.activationScript } : {}),
      version: '5.5.5',
      selected: true,
    };
  };

  it('fills in the version variables the activation script computes at run time', async () => {
    const files = new MemoryFs(null);
    const env = await new EnvCache().capture({
      os: win,
      files,
      install: install(files, true),
      cacheDir: '',
    });
    expect(env.source).toBe('activation-script');
    expect(env.vars.IDF_VERSION).toBe('5.5.5');
    expect(env.vars.ESP_IDF_VERSION).toBe('5.5');
  });

  it('reuses the export until idf_tools.py changes, then runs it again', async () => {
    const files = new MemoryFs(null);
    const runner = new FakeProcessRunner()
      .on('python.exe', ['C:\\esp\\v5.5.5\\esp-idf\\tools\\idf_tools.py', 'export'])
      .reply({ stdout: idfFixture('idf-tools-export-eim-parent-root.stdout.txt') });
    const cache = new EnvCache();
    const options = {
      os: win,
      files,
      install: install(files, false),
      cacheDir: '',
      exporter: {
        runner,
        python: markResolved('C:\\Espressif\\tools\\python\\v5.5.5\\venv\\Scripts\\python.exe'),
        logger: silentLogger(),
      },
    };

    const first = await cache.capture(options);
    await cache.capture(options);
    expect(runner.calls).toHaveLength(1);
    expect(first.source).toBe('idf-tools-export');
    // The export ran against the parent root, and the build env keeps EIM's own value.
    expect(runner.calls[0]?.options.env?.IDF_TOOLS_PATH).toBe('C:\\Espressif');
    expect(first.vars.IDF_TOOLS_PATH).toBe('C:\\Espressif\\tools');

    files.touch('C:\\esp\\v5.5.5\\esp-idf\\tools\\idf_tools.py', 9_000);
    await cache.capture(options);
    expect(runner.calls).toHaveLength(2);
  });

  it('survives a restart through the on-disk cache, keyed on the same mtime', async () => {
    const files = new MemoryFs(null);
    const runner = new FakeProcessRunner()
      .on('python.exe')
      .reply({ stdout: idfFixture('idf-tools-export-eim-parent-root.stdout.txt') });
    const options = {
      os: win,
      files,
      install: install(files, false),
      cacheDir: 'C:\\cache',
      exporter: { runner, python: markResolved('C:\\py\\python.exe'), logger: silentLogger() },
    };
    await new EnvCache().capture(options);
    expect(files.writes).toHaveLength(1);
    const again = await new EnvCache().capture(options);
    expect(runner.calls).toHaveLength(1);
    expect(again.pathEntries).toContain('C:\\Espressif\\tools\\cmake\\3.30.2\\bin');
  });

  it.each([
    { sourceMtimeMs: 1_000, pathEntries: ['C:\\bin'], vars: null },
    { sourceMtimeMs: 1_000, pathEntries: ['C:\\bin'], vars: ['not-an-object'] },
    { sourceMtimeMs: 1_000, pathEntries: ['C:\\bin'], vars: { IDF_PATH: 123 } },
  ])('ignores a disk cache entry with invalid vars (%o) and recaptures', async (corrupt) => {
    const files = new MemoryFs(null);
    const runner = new FakeProcessRunner()
      .on('python.exe')
      .reply({ stdout: idfFixture('idf-tools-export-eim-parent-root.stdout.txt') });
    const options = {
      os: win,
      files,
      install: install(files, false),
      cacheDir: 'C:\\cache',
      exporter: { runner, python: markResolved('C:\\py\\python.exe'), logger: silentLogger() },
    };
    await new EnvCache().capture(options);
    const cacheFile = files.writes[0];
    if (!cacheFile) throw new Error('expected disk cache write');
    files.set(cacheFile, JSON.stringify(corrupt));

    const recaptured = await new EnvCache().capture(options);
    expect(runner.calls).toHaveLength(2);
    expect(recaptured.vars.IDF_TOOLS_PATH).toBe('C:\\Espressif\\tools');
  });

  it('reports a failed export with its stderr instead of an empty environment', async () => {
    const files = new MemoryFs(null);
    const runner = new FakeProcessRunner()
      .on('python.exe')
      .reply({ code: 1, stderr: idfFixture('idf-tools-export-eim.stderr.txt') });
    await expect(
      new EnvCache().capture({
        os: win,
        files,
        install: install(files, false),
        cacheDir: '',
        exporter: { runner, python: markResolved('C:\\py\\python.exe'), logger: silentLogger() },
      }),
    ).rejects.toMatchObject({ detail: expect.stringContaining('has no installed versions') });
  });
});
