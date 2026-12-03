/**
 * The esp_* tools end to end through the real registrar, with the subprocess
 * replaced by recorded output. Projects and build directories are real
 * temporary folders, because the path guard resolves them on disk. The device
 * tools (flash, erase, chip info, port choice) are in device.test.ts.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeProcessRunner } from '../../../helpers/fake-runner.js';
import type { InstallLayout } from './helpers.js';
import { call, callsTo, fakeEnumerator, idfFixture } from './helpers.js';
import type { SetupOptions, ToolWorld } from './tool-harness.js';
import { createWorld, destroyWorld, idfArgsFor, setupTools } from './tool-harness.js';

let w: ToolWorld;
let root: string;
let project: string;
let build: string;
let python: string;
let stubs: string;

beforeAll(async () => {
  w = await createWorld('espidf-tools-');
  ({ root, project, build, python, stubs } = w);
});

afterAll(async () => {
  await destroyWorld(w);
});

const setup = (options: SetupOptions = {}) => setupTools(w, options);

const idfArgs = (layout: InstallLayout, ...rest: string[]) => idfArgsFor(w, layout, ...rest);

describe('the tool surface', () => {
  it('registers seven esp_ tools with names clients accept', () => {
    const h = setup();
    const names = [...h.tools.keys()].sort();
    expect(names).toEqual([
      'esp_build',
      'esp_chip_info',
      'esp_decode_backtrace',
      'esp_doctor',
      'esp_erase_flash',
      'esp_flash',
      'esp_set_target',
    ]);
    for (const name of names) expect(name).toMatch(/^[a-z0-9_]{1,40}$/);
  });

  it('offers dryRun on flash, dryRun and confirm on erase, confirm on set-target', () => {
    const h = setup();
    const props = (name: string) =>
      Object.keys(
        (h.tools.get(name)?.config.inputSchema as { shape?: object } | undefined)?.shape ?? {},
      );
    expect(props('esp_flash')).toContain('dryRun');
    expect(props('esp_erase_flash')).toEqual(expect.arrayContaining(['dryRun', 'confirm']));
    expect(props('esp_set_target')).toContain('confirm');
    expect(props('esp_chip_info')).not.toContain('dryRun');
  });

  it('does not claim chip_info or build are read-only, since one resets the chip and one writes files', () => {
    const h = setup();
    expect(h.tools.get('esp_chip_info')?.config.annotations?.readOnlyHint).toBe(false);
    expect(h.tools.get('esp_build')?.config.annotations?.readOnlyHint).toBe(false);
    expect(h.tools.get('esp_erase_flash')?.config.annotations?.destructiveHint).toBe(true);
  });
});

describe('esp_build', () => {
  it('builds with the captured environment and reports sizes, memory and images', async () => {
    const runner = new FakeProcessRunner();
    const h = setup({ runner, env: { MSYSTEM: 'MINGW64' } });
    runner
      .on(python, idfArgs(h.layout, 'build'))
      .reply({
        stdout: idfFixture('build-hello-world.stdout.txt'),
        stderr: idfFixture('build-hello-world.stderr.txt'),
      })
      .on(python, idfArgs(h.layout, 'size'))
      .reply({ stdout: '' });
    await fs.writeFile(path.join(build, 'embedded-mcp-size.json'), idfFixture('size.json2.json'));
    await fs.writeFile(
      path.join(build, 'project_description.json'),
      JSON.stringify({ target: 'esp32' }),
    );

    const { envelope, summary } = await call(h, 'esp_build', { project });

    expect(envelope.ok).toBe(true);
    expect(envelope.data?.success).toBe(true);
    expect(envelope.data?.target).toBe('esp32');
    expect(envelope.data?.sizes).toHaveLength(2);
    expect(envelope.data?.images).toEqual([
      { offset: '0x1000', file: path.join(build, 'bootloader', 'bootloader.bin'), bytes: 0x6610 },
      { offset: '0x10000', file: path.join(build, 'hello_world.bin'), bytes: 0x21660 },
      {
        offset: '0x8000',
        file: path.join(build, 'partition_table', 'partition-table.bin'),
        bytes: 0xc00,
      },
    ]);
    expect(summary).toContain('Built hello_world for esp32');
    expect(summary).toContain('DRAM: 11908 of 180736 bytes used');

    const buildCall = callsTo(runner, python).find((c) => c.args.includes('build'));
    expect(buildCall?.options.env?.MSYSTEM).toBeUndefined();
    expect(buildCall?.options.env?.IDF_PATH).toBe(h.layout.idfPath);
    expect(buildCall?.options.env?.PATH?.split(h.ctx.os.delimiter)[0]).toBe(
      path.join(h.layout.toolsPath, 'cmake', '3.30.2', 'bin'),
    );
    await expect(fs.stat(path.join(build, 'embedded-mcp-size.json'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('returns a failed build as success: false with located diagnostics, not an error', async () => {
    const runner = new FakeProcessRunner();
    const h = setup({ runner });
    runner.on(python, idfArgs(h.layout, 'build')).reply({
      code: 2,
      stdout: idfFixture('build-broken-compile.stdout.txt'),
      stderr: idfFixture('build-broken-compile.stderr.txt'),
    });

    const { envelope, summary } = await call(h, 'esp_build', { project, memoryReport: false });

    expect(envelope.ok).toBe(true);
    expect(envelope.data?.success).toBe(false);
    expect(envelope.data?.errors).toBe(2);
    expect(summary).toContain("hello_world_main.c:57:16: 'undeclared_value' undeclared");
    expect(callsTo(runner, python).some((c) => c.args.includes('size'))).toBe(false);
  });

  it('turns the Windows path-length failure into advice to shorten the build directory', async () => {
    const runner = new FakeProcessRunner();
    const h = setup({ runner });
    runner.on(python, idfArgs(h.layout, 'build')).reply({
      code: 2,
      stdout: idfFixture('build-long-path.stdout.txt'),
      stderr: idfFixture('build-long-path.stderr.txt'),
    });
    const { envelope } = await call(h, 'esp_build', { project });
    const remediation = envelope.data?.remediation as string[];
    if (h.ctx.os.platform === 'win32') expect(remediation[0]).toContain('path-length limit');
    expect(
      ((envelope.data?.diagnostics ?? []) as Array<{ code?: string }>).some(
        (d) => d.code === 'LONG_PATH',
      ),
    ).toBe(true);
  });

  it('refuses a folder that is not an ESP-IDF project', async () => {
    const h = setup();
    const notIdf = path.join(root, 'sketch');
    await fs.mkdir(notIdf, { recursive: true });
    await fs.writeFile(path.join(notIdf, 'CMakeLists.txt'), 'project(x)\n');
    const { envelope } = await call(h, 'esp_build', { project: notIdf });
    expect(envelope.error?.code).toBe('UNSUPPORTED_PROJECT');
  });

  it('refuses a project outside the allowed roots before running anything', async () => {
    const h = setup();
    const { envelope } = await call(h, 'esp_build', { project: stubs });
    expect(envelope.error?.code).toBe('PATH_NOT_ALLOWED');
    expect(h.runner.calls).toEqual([]);
  });
});

describe('esp_set_target', () => {
  it('needs confirm, because it replaces sdkconfig', async () => {
    const h = setup();
    const { envelope } = await call(h, 'esp_set_target', { project, target: 'esp32s3' });
    expect(envelope.error?.code).toBe('CONFIRMATION_REQUIRED');
    expect(h.runner.calls).toEqual([]);
  });

  it('backs up sdkconfig and runs set-target once confirmed', async () => {
    const runner = new FakeProcessRunner();
    const h = setup({ runner });
    runner
      .on(python, idfArgs(h.layout, 'set-target'))
      .reply({ stdout: 'Set Target to: esp32s3, new sdkconfig will be created.\n' });
    await fs.writeFile(path.join(project, 'sdkconfig'), 'CONFIG_IDF_TARGET="esp32"\n');

    const { envelope, summary } = await call(h, 'esp_set_target', {
      project,
      target: 'esp32s3',
      confirm: true,
    });

    expect(envelope.data?.success).toBe(true);
    expect(await fs.readFile(path.join(project, 'sdkconfig.embedded-mcp.bak'), 'utf8')).toContain(
      'esp32',
    );
    expect(summary).toContain('now builds for esp32s3');
  });

  it('keeps an earlier backup and reports a new backup path on the next run', async () => {
    const runner = new FakeProcessRunner();
    const h = setup({ runner });
    runner
      .on(python, idfArgs(h.layout, 'set-target'))
      .reply({ stdout: 'Set Target to: esp32s3\n' });
    const oldBackup = path.join(project, 'sdkconfig.embedded-mcp.bak');
    await fs.writeFile(oldBackup, 'first configuration\n');
    await fs.writeFile(path.join(project, 'sdkconfig'), 'second configuration\n');

    const { envelope } = await call(h, 'esp_set_target', {
      project,
      target: 'esp32s3',
      confirm: true,
    });

    const newBackup = envelope.data?.previousSdkconfigBackedUp as string;
    expect(envelope.data?.success).toBe(true);
    expect(newBackup).not.toBe(oldBackup);
    expect(await fs.readFile(oldBackup, 'utf8')).toBe('first configuration\n');
    expect(await fs.readFile(newBackup, 'utf8')).toBe('second configuration\n');
  });

  it('rejects a target name that is not a chip', async () => {
    const h = setup();
    const { envelope } = await call(h, 'esp_set_target', {
      project,
      target: 'esp32; rm -rf',
      confirm: true,
    });
    expect(envelope.ok).toBe(false);
    expect(h.runner.calls).toEqual([]);
  });

  it('refuses to back up a symlinked sdkconfig', async (ctx) => {
    const h = setup();
    const secret = path.join(root, 'secret-sdkconfig');
    await fs.writeFile(secret, 'SECRET="1"\n');
    const sdkconfig = path.join(project, 'sdkconfig');
    await fs.rm(sdkconfig, { force: true });
    try {
      await fs.symlink(secret, sdkconfig, 'file');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EPERM') {
        ctx.skip('This host cannot create file symlinks without extra rights.');
      }
      throw err;
    }

    const beforeBackups = (await fs.readdir(project)).filter((n) =>
      n.startsWith('sdkconfig.embedded-mcp.bak'),
    );
    const { envelope } = await call(h, 'esp_set_target', {
      project,
      target: 'esp32s3',
      confirm: true,
    });
    expect(envelope.error?.code).toBe('PATH_NOT_ALLOWED');
    expect(h.runner.calls.some((c) => c.args.includes('set-target'))).toBe(false);
    const afterBackups = (await fs.readdir(project)).filter((n) =>
      n.startsWith('sdkconfig.embedded-mcp.bak'),
    );
    expect(afterBackups).toEqual(beforeBackups);
  });
});

describe('esp_doctor', () => {
  it('reuses a failed USB probe and reports incomplete board discovery', async () => {
    const enumerator = fakeEnumerator([]);
    let listRefresh: boolean | undefined;
    let strandedRefresh: boolean | undefined;
    enumerator.list = async (options) => {
      listRefresh = options?.refresh;
      return [];
    };
    enumerator.devicesWithoutPorts = async (options) => {
      strandedRefresh = options?.refresh;
      return [];
    };
    enumerator.probeIssue = () => 'PnP service unavailable';
    const runner = new FakeProcessRunner();
    const h = setup({ runner, enumerator });
    runner
      .on(python, [path.join(h.layout.idfPath, 'tools', 'idf.py'), '--version'])
      .reply({ stdout: idfFixture('idf-version.stdout.txt') });

    const { envelope } = await call(h, 'esp_doctor', { refresh: true });
    const checks = envelope.data?.checks as Array<{
      id: string;
      status: string;
      summary: string;
      detail?: string;
    }>;
    const boards = checks.find((item) => item.id === 'esp-boards');
    expect(listRefresh).toBe(true);
    expect(strandedRefresh).toBeUndefined();
    expect(boards?.status).toBe('warn');
    expect(boards?.summary).toContain('probe is unavailable');
    expect(boards?.detail).toContain('PnP service unavailable');
  });

  it('walks from installation to a connected board, running idf.py for real', async () => {
    const runner = new FakeProcessRunner();
    const h = setup({ runner, env: { MSYSTEM: 'MINGW64' } });
    runner
      .on(python, [path.join(h.layout.idfPath, 'tools', 'idf.py'), '--version'])
      .reply({ stdout: idfFixture('idf-version.stdout.txt') });
    const { envelope, summary } = await call(h, 'esp_doctor', {});
    const checks = envelope.data?.checks as Array<{ id: string; status: string; detail?: string }>;
    expect(checks.map((c) => [c.id, c.status])).toEqual([
      ['espidf-install', 'ok'],
      ['espidf-python', 'ok'],
      ['espidf-env', 'ok'],
      ['espidf-run', 'ok'],
      ['esptool', 'ok'],
      ['espidf-roots', 'ok'],
      ['esp-boards', 'ok'],
    ]);
    expect(checks.find((c) => c.id === 'espidf-env')?.detail).toContain('MSYS');
    expect(summary).toContain('idf.py --version: v5.5.5');
  });
});
