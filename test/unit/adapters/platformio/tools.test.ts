/**
 * The four tools against scripted PlatformIO output, recorded where it could be.
 * Upload outcomes use the hand-written fixtures listed in the fixture README.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildArgv, initArgv } from '../../../../src/adapters/platformio/argv.js';
import { platformioAdapter } from '../../../../src/adapters/platformio/index.js';
import type { FakeReply } from '../../../helpers/fake-runner.js';
import { FakeProcessRunner } from '../../../helpers/fake-runner.js';
import {
  baseRunner,
  call,
  configJson,
  createHarness,
  envSection,
  fixture,
  runCalls,
  scriptedRunner,
  stubPio,
  tempDir,
  UNO_CONFIG,
} from './helpers.js';

let root: string;
let pioPath: string;
let project: string;

beforeAll(async () => {
  root = await tempDir('embedded-mcp-pio-tools-');
  pioPath = await stubPio(root);
  project = path.join(root, 'proj');
  await fs.mkdir(path.join(project, '.pio', 'build', 'uno'), { recursive: true });
  await fs.writeFile(path.join(project, '.pio', 'build', 'uno', 'firmware.hex'), ':00');
  await fs.writeFile(path.join(project, '.pio', 'build', 'uno', 'firmware.elf'), 'ELF');
});

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

const success: FakeReply = { stdout: fixture('run-uno-success.stdout.txt') };
const compileError: FakeReply = {
  code: 1,
  stdout: fixture('build-syntax-error.stdout.txt'),
  stderr: fixture('build-syntax-error.stderr.txt'),
};

function harness(config = UNO_CONFIG, build = success, upload?: FakeReply) {
  return createHarness({
    pioPath,
    projectRoots: [root],
    runner: scriptedRunner(config, build, upload),
  });
}

describe('adapter shape', () => {
  it('registers exactly the four tools, with their tiers enforced', async () => {
    const h = harness();
    expect([...h.tools.keys()].sort()).toEqual([
      'pio_boards',
      'pio_build',
      'pio_init',
      'pio_upload',
    ]);
    expect(platformioAdapter.id).toBe('platformio');
    expect(platformioAdapter.toolPrefixes).toEqual(['pio_']);

    const { envelope } = await call(h, 'pio_init', { board: 'uno', dir: project });
    expect(envelope.error?.code).toBe('CONFIRMATION_REQUIRED');
  });

  it('passes the environment through, with the machine-friendly settings on top', async () => {
    const h = createHarness({
      pioPath,
      projectRoots: [root],
      runner: scriptedRunner(UNO_CONFIG, success),
      env: { PLATFORMIO_CORE_DIR: 'C:\\pio' },
    });
    await call(h, 'pio_build', { dir: project });
    const env = h.runner.calls.find((c) => c.args[0] === 'run')?.options.env;
    expect(env).toMatchObject({
      PLATFORMIO_CORE_DIR: 'C:\\pio',
      PLATFORMIO_DISABLE_PROGRESSBAR: 'true',
      PLATFORMIO_SETTING_ENABLE_TELEMETRY: 'false',
    });
  });

  it('answers with install steps when PlatformIO is missing, rather than crashing', async () => {
    const h = createHarness({ projectRoots: [root], runner: new FakeProcessRunner() });
    const { envelope } = await call(h, 'pio_build', { dir: project });
    expect(envelope.error?.code).toBe('TOOLCHAIN_NOT_FOUND');
    expect(envelope.error?.remediation?.join(' ')).toContain('platformio');
  });
});

describe('pio_boards', () => {
  const listing = fixture('boards-esp32dev.stdout.json');

  function boards(stdout = listing) {
    const runner = baseRunner().on('pio', ['boards']).reply({ stdout });
    return createHarness({ pioPath, runner });
  }

  it('keeps only what choosing a board needs, and ranks the exact id first', async () => {
    const h = boards();
    const { envelope } = await call(h, 'pio_boards', { query: 'esp32dev' });
    const list = envelope.data?.boards as Array<Record<string, unknown>>;

    expect(list[0]).toMatchObject({
      id: 'esp32dev',
      platform: 'espressif32',
      mcu: 'ESP32',
      frequencyMHz: 240,
      flashBytes: 4194304,
      ramBytes: 327680,
    });
    expect(list[0]).not.toHaveProperty('url');
    expect(list[0]).not.toHaveProperty('connectivity');
  });

  it('caps a large listing and reports how many matched', async () => {
    const many = JSON.stringify(
      Array.from({ length: 300 }, (_, i) => ({ id: `b${i}`, name: 'x', platform: 'p' })),
    );
    const { envelope, summary } = await call(boards(many), 'pio_boards', { limit: 5 });
    expect(envelope.data?.matched).toBe(300);
    expect(envelope.data?.truncated).toBe(true);
    expect(envelope.data?.boards).toHaveLength(5);
    expect(summary).toContain('300 boards match');
  });

  it('matches every word against the board, which the CLI cannot do', async () => {
    const list = JSON.stringify([
      { id: 'nucleo_f401re', name: 'ST Nucleo F401RE', platform: 'ststm32' },
      { id: 'nucleo_l432kc', name: 'ST Nucleo L432KC', platform: 'ststm32' },
    ]);
    const h = boards(list);
    const { envelope } = await call(h, 'pio_boards', { query: 'nucleo f401' });
    expect(((envelope.data?.boards ?? []) as Array<{ id: string }>).map((b) => b.id)).toEqual([
      'nucleo_f401re',
    ]);
    expect(h.runner.lastArgs()).toEqual(['boards', '--json-output', '--', 'nucleo']);
  });

  it('keeps a query that looks like a flag behind the separator', async () => {
    const h = boards('[]');
    await call(h, 'pio_boards', { query: '--installed' });
    expect(h.runner.lastArgs()).toEqual(['boards', '--json-output', '--', '--installed']);
  });
});

describe('pio_init', () => {
  it('creates the folder and runs init with the resolved path', async () => {
    const dir = path.join(root, 'new', 'deep');
    const h = harness();
    const { envelope } = await call(h, 'pio_init', { board: 'uno', dir, confirm: true });

    expect(envelope.ok).toBe(true);
    expect(envelope.data?.environments).toEqual(['uno']);
    await expect(fs.stat(dir)).resolves.toBeTruthy();
    expect(h.runner.calls.map((c) => c.args)).toContainEqual(initArgv('uno', dir));
  });

  it.each(['-O', '--board=x', 'a b', 'uno;x', ''])('refuses the board id %j', async (board) => {
    const h = harness();
    const { envelope } = await call(h, 'pio_init', { board, dir: project, confirm: true });
    expect(envelope.ok).toBe(false);
    expect(h.runner.calls.filter((c) => c.args[0] === 'project' && c.args[1] === 'init')).toEqual(
      [],
    );
  });

  it('refuses a folder outside the project roots', async () => {
    const h = harness();
    const outside = path.join(path.dirname(root), 'elsewhere');
    const { envelope } = await call(h, 'pio_init', { board: 'uno', dir: outside, confirm: true });
    expect(envelope.error?.code).toBe('PATH_NOT_ALLOWED');
  });

  async function failingInit(reply: FakeReply) {
    const runner = baseRunner().on('pio', ['project', 'init']).reply(reply);
    return createHarness({
      pioPath: await stubPio(root, 'win32'),
      projectRoots: [root],
      runner,
      platform: 'win32',
    });
  }

  it('reports an unknown board plainly', async () => {
    const h = await failingInit({ code: 2, stderr: fixture('init-unknown-board.stderr.txt') });
    const { envelope } = await call(h, 'pio_init', {
      board: 'nosuch',
      dir: project,
      confirm: true,
    });
    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
    expect(envelope.error?.message).toContain('nosuch');
  });

  it('explains the Windows path limit behind a failed package install', async () => {
    const h = await failingInit({
      code: 1,
      stdout: fixture('init-longpath.stdout.txt'),
      stderr: fixture('init-longpath.stderr.txt'),
    });
    const { envelope } = await call(h, 'pio_init', { board: 'uno', dir: project, confirm: true });
    expect(envelope.error?.remediation?.join(' ')).toContain('PLATFORMIO_CORE_DIR');
    expect(envelope.error?.message).toContain('Project files may already be in');
    expect(envelope.error?.message).toContain('too long');
  });
});

describe('pio_build', () => {
  it('reports memory, firmware path and the exact command', async () => {
    const { envelope, summary } = await call(harness(), 'pio_build', { dir: project });
    const build = ((envelope.data?.builds ?? []) as Array<Record<string, unknown>>)[0];

    expect(envelope.data?.success).toBe(true);
    expect(build?.flash).toEqual({ usedBytes: 924, totalBytes: 32256, percentUsed: 2.9 });
    expect(build?.ram).toEqual({ usedBytes: 9, totalBytes: 2048, percentUsed: 0.4 });
    expect((build?.firmware as { path?: string } | undefined)?.path).toBe(
      path.join(project, '.pio', 'build', 'uno', 'firmware.hex'),
    );
    expect(summary).toContain('924 of 32256');
  });

  it('refuses a build_dir from platformio.ini that leaves the roots, instead of reading its firmware', async () => {
    const outside = await tempDir('embedded-mcp-pio-outside-');
    try {
      await fs.mkdir(path.join(outside, 'uno'), { recursive: true });
      await fs.writeFile(path.join(outside, 'uno', 'firmware.bin'), 'not ours');
      const config = configJson(
        ['platformio', [['build_dir', outside]]],
        envSection('uno', { platform: 'atmelavr', board: 'uno' }),
      );
      const h = harness(config);
      const { envelope } = await call(h, 'pio_build', { dir: project });
      expect(envelope.error?.code).toBe('PATH_NOT_ALLOWED');
      expect(envelope.error?.message).toContain('build_dir');
      expect(runCalls(h)).toEqual([]);
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it('refuses a project folder whose name the build shell would read as syntax, before pio runs', async () => {
    const odd = path.join(root, process.platform === 'win32' ? 'p&calc&' : 'p;touch x;');
    await fs.mkdir(odd, { recursive: true });
    const h = harness();
    const { envelope } = await call(h, 'pio_build', { dir: odd });
    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
    expect(envelope.error?.hint).toContain('SCons');
    expect(runCalls(h)).toEqual([]);
  });

  it('refuses a build_dir from platformio.ini whose name the build shell would read as syntax', async () => {
    const config = configJson(
      ['platformio', [['build_dir', process.platform === 'win32' ? 'out&calc' : 'out;calc']]],
      envSection('uno', { platform: 'atmelavr', board: 'uno' }),
    );
    const h = harness(config);
    const { envelope } = await call(h, 'pio_build', { dir: project });
    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
    expect(envelope.error?.message).toContain('build_dir');
    expect(runCalls(h)).toEqual([]);
  });

  it('honours a moved build directory when looking for the firmware', async () => {
    const moved = path.join(root, 'moved');
    await fs.mkdir(path.join(moved, 'uno'), { recursive: true });
    await fs.writeFile(path.join(moved, 'uno', 'firmware.bin'), 'x');
    const h = createHarness({
      pioPath,
      projectRoots: [root],
      runner: scriptedRunner(UNO_CONFIG, success),
      env: { PLATFORMIO_BUILD_DIR: moved },
    });
    const { envelope } = await call(h, 'pio_build', { dir: project });
    const build = ((envelope.data?.builds ?? []) as Array<{ firmware?: { path: string } }>)[0];
    expect(build?.firmware?.path).toBe(path.join(moved, 'uno', 'firmware.bin'));
  });

  it('returns a failed build as a result with diagnostics, not an error', async () => {
    const { envelope, summary } = await call(harness(UNO_CONFIG, compileError), 'pio_build', {
      dir: project,
    });
    const build = ((envelope.data?.builds ?? []) as Array<Record<string, unknown>>)[0];

    expect(envelope.ok).toBe(true);
    expect(envelope.data?.success).toBe(false);
    expect(build?.errors).toBe(2);
    expect(build?.firmware).toBeUndefined();
    expect(summary).toContain("expected ';' before '}' token");
  });

  const multi = configJson(
    envSection('a', { board: 'uno' }),
    envSection('b', { board: 'nanoatmega328' }),
    envSection('c', { board: 'esp32dev' }),
  );

  it('will not silently build every environment', async () => {
    const h = harness(multi);
    const { envelope } = await call(h, 'pio_build', { dir: project });

    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
    expect(envelope.error?.details?.environments).toEqual(['a', 'b', 'c']);
    expect(runCalls(h)).toEqual([]);
  });

  it('builds one named environment and says which it skipped', async () => {
    const h = harness(multi);
    const { envelope, summary } = await call(h, 'pio_build', { dir: project, env: 'b' });

    expect(runCalls(h)).toEqual([buildArgv(project, 'b')]);
    expect(envelope.data?.environments).toEqual(['a', 'b', 'c']);
    expect(summary).toContain('Not built: a, c');
  });

  it('builds each environment on request and keeps failures attached to theirs', async () => {
    const h = harness(multi, compileError);
    const { envelope } = await call(h, 'pio_build', { dir: project, allEnvs: true });
    expect(runCalls(h)).toHaveLength(3);
    expect(((envelope.data?.builds ?? []) as unknown[]).length).toBe(3);
  });

  it('follows a single default_envs, as pio run would', async () => {
    const config = configJson(['platformio', [['default_envs', ['b']]]], ...JSON.parse(multi));
    const h = harness(config);
    await call(h, 'pio_build', { dir: project });
    expect(runCalls(h)).toEqual([buildArgv(project, 'b')]);
  });

  it('refuses an environment the project does not have, before any run', async () => {
    const h = harness();
    for (const env of ['nosuch', '-t', '--target=fuses']) {
      const { envelope } = await call(h, 'pio_build', { dir: project, env });
      expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
    }
    expect(runCalls(h)).toEqual([]);
  });

  it('tells apart a folder with no project and a broken platformio.ini', async () => {
    const noIni = baseRunner().on('pio', ['project']).reply({});
    noIni.run = async (cmd, args) => ({
      code: args[0] === 'project' ? 1 : 0,
      signal: null,
      stdout: args[0] === 'project' ? '' : 'PlatformIO Core, version 6.2.0',
      stderr: args[0] === 'project' ? fixture('config-no-ini.stderr.txt') : '',
      truncated: false,
      durationMs: 1,
      timedOut: false,
      cancelled: false,
      command: cmd,
      args: [...args],
      display: '',
    });
    const h = createHarness({ pioPath, projectRoots: [root], runner: noIni });
    const { envelope } = await call(h, 'pio_build', { dir: project });
    expect(envelope.error?.code).toBe('PROJECT_NOT_FOUND');
  });

  it('refuses a project path outside the roots', async () => {
    const h = harness();
    const { envelope } = await call(h, 'pio_build', { dir: path.dirname(root) });
    expect(envelope.error?.code).toBe('PATH_NOT_ALLOWED');
  });
});
