/**
 * The two guarantees a real incident paid for.
 *
 * During development `pio run -t upload` with no port auto-detected a CH340 board
 * on a machine believed to have none attached, and replaced its firmware. And a
 * plain `pio run` on a project with `targets = fuses` got as far as generating
 * fuses; only an unrelated error stopped it. So: PlatformIO never chooses the
 * device, and a project's `targets` line can never decide what runs.
 *
 * Everything here asserts on the argument vectors a tool produced and on which
 * calls did not happen, against a scripted subprocess.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildArgv, uploadArgv } from '../../../../src/adapters/platformio/argv.js';
import {
  assertSafeTargets,
  parseProjectConfig,
} from '../../../../src/adapters/platformio/config.js';
import type { ProtocolInfo } from '../../../../src/adapters/platformio/target.js';
import { decideTarget, PROBE_PROTOCOLS } from '../../../../src/adapters/platformio/target.js';
import {
  baseRunner,
  call,
  configJson,
  createHarness,
  envSection,
  FakeEnumerator,
  fixture,
  isUpload,
  runCalls,
  stubPio,
  tempDir,
  uploadCalls,
} from './helpers.js';

let root: string;
let pioPath: string;
let project: string;

beforeAll(async () => {
  root = await tempDir('embedded-mcp-pio-safety-');
  pioPath = await stubPio(root);
  project = path.join(root, 'proj');
  await fs.mkdir(project);
});

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

const okBuild = { stdout: fixture('run-uno-success.stdout.txt') };

function harnessFor(config: string, upload = { stdout: '' }) {
  const runner = baseRunner(config).on('pio', ['run', '-d', project, '-e']).reply(okBuild);
  const h = createHarness({ pioPath, projectRoots: [root], runner });
  const run = runner.run.bind(runner);
  // Scripted here because the rule above matches both build and upload.
  runner.run = async (cmd, args, options) => {
    if (isUpload([...args]))
      runner.calls.push({ command: cmd, args: [...args], options: options ?? {} });
    return isUpload([...args])
      ? { ...(await run(cmd, ['--version'], options)), ...upload, code: 0, stderr: '' }
      : run(cmd, args, options);
  };
  return h;
}

const uno = (extra: Record<string, unknown> = {}) =>
  configJson(envSection('uno', { platform: 'atmelavr', board: 'uno', ...extra }));

describe('PlatformIO never chooses the device', () => {
  it('refuses a serial upload with no port, and runs no upload at all', async () => {
    const h = harnessFor(uno({ upload_protocol: 'arduino' }));
    const { envelope } = await call(h, 'pio_upload', { dir: project });

    expect(envelope.ok).toBe(false);
    expect(envelope.error?.code).toBe('PORT_NOT_FOUND');
    expect(envelope.error?.message).toContain('never lets PlatformIO pick');
    expect(uploadCalls(h)).toEqual([]);
    expect(h.ports.calls).toEqual([]);
  });

  it('refuses when the protocol is unknown even after the build installed the platform', async () => {
    const h = harnessFor(uno());
    const { envelope } = await call(h, 'pio_upload', { dir: project });

    expect(envelope.error?.code).toBe('PORT_NOT_FOUND');
    expect(uploadCalls(h)).toEqual([]);
  });

  it('names the attached ports in the refusal without choosing one', async () => {
    const runner = baseRunner(uno({ upload_protocol: 'arduino' }));
    const h = createHarness({
      pioPath,
      projectRoots: [root],
      runner,
      enumerator: new FakeEnumerator([
        {
          path: 'COM13',
          key: 'com13',
          friendlyName: 'USB-SERIAL CH340 (COM13)',
          likelyBoard: true,
          driver: { status: 'ok' },
          source: ['serialport'],
        },
      ]),
    });
    const { envelope } = await call(h, 'pio_upload', { dir: project });
    expect(envelope.error?.remediation?.join(' ')).toContain('COM13');
    expect(uploadCalls(h)).toEqual([]);
  });

  it('does not treat the upload_port in platformio.ini as a statement about this desk', async () => {
    const h = harnessFor(uno({ upload_protocol: 'arduino', upload_port: 'COM7' }));
    const { envelope } = await call(h, 'pio_upload', { dir: project });

    expect(envelope.error?.code).toBe('PORT_NOT_FOUND');
    expect(envelope.error?.remediation?.join(' ')).toContain('COM7');
    expect(uploadCalls(h)).toEqual([]);
  });

  it('always puts an explicit port on the command line, overriding a project wildcard', async () => {
    const h = harnessFor(uno({ upload_protocol: 'arduino', upload_port: 'COM*' }));
    const { envelope } = await call(h, 'pio_upload', { dir: project, port: 'COM250' });

    expect(envelope.ok).toBe(true);
    expect(uploadCalls(h)).toEqual([uploadArgv(project, 'uno', 'COM250')]);
  });

  it.each(['COM*', '/dev/ttyUSB?', '/dev/tty[A]', '--upload-port=COM1', '-t', ' '])(
    'refuses %j as a port',
    async (port) => {
      const h = harnessFor(uno({ upload_protocol: 'arduino' }));
      const { envelope } = await call(h, 'pio_upload', { dir: project, port });
      expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
      expect(uploadCalls(h)).toEqual([]);
    },
  );

  it('flashes through a probe the project states, with no port on the command line', async () => {
    const h = harnessFor(
      configJson(envSection('nucleo', { board: 'nucleo_f401re', upload_protocol: 'stlink' })),
    );
    const { envelope } = await call(h, 'pio_upload', { dir: project });

    expect(envelope.ok).toBe(true);
    expect(uploadCalls(h)).toEqual([uploadArgv(project, 'nucleo')]);
    expect(h.ports.calls[0]?.port).toBe('pio-probe:stlink');
  });

  it('does not treat a board default as a statement that a probe is wired up', () => {
    const env = parseProjectConfig(uno()).environments[0];
    if (!env) throw new Error('no environment');
    const info: ProtocolInfo = { protocol: 'stlink', source: 'board-manifest', available: [] };

    expect(decideTarget({ env, info })).toBeUndefined();
    // A port does not help: stlink would ignore it, so it would not be what gets written.
    expect(decideTarget({ env, info, port: 'COM7' })).toBeUndefined();
    expect(decideTarget({ env, info, probe: 'stlink' })).toEqual({
      kind: 'probe',
      protocol: 'stlink',
    });
  });

  it('refuses a probe statement that the project contradicts', async () => {
    const h = harnessFor(uno({ upload_protocol: 'arduino' }));
    const { envelope } = await call(h, 'pio_upload', { dir: project, probe: 'stlink' });
    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
    expect(uploadCalls(h)).toEqual([]);
  });

  it.each([
    'mbed',
    'blackmagic',
    'serial',
    'hid',
    'dfu',
    'picotool',
    'esptool',
    'custom',
    'future-tool',
  ])('requires a port for %s, which is not a known probe path', async (protocol) => {
    expect(PROBE_PROTOCOLS.has(protocol)).toBe(false);
    const h = harnessFor(uno({ upload_protocol: protocol }));
    const { envelope } = await call(h, 'pio_upload', { dir: project });
    expect(envelope.error?.code).toBe('PORT_NOT_FOUND');
    expect(uploadCalls(h)).toEqual([]);
  });

  it('a dry run with no target writes nothing and says the real run would refuse', async () => {
    const h = harnessFor(uno({ upload_protocol: 'arduino' }));
    const { envelope, summary } = await call(h, 'pio_upload', { dir: project, dryRun: true });

    expect(envelope.ok).toBe(true);
    expect(envelope.data?.executed).toBe(false);
    expect(summary).toContain('would refuse');
    expect(runCalls(h)).toEqual([]);
    expect(h.ports.calls).toEqual([]);
  });

  it('no argv ever carries a target a tool argument chose', () => {
    expect(buildArgv('/p', 'e').slice(-2)).toEqual(['-t', 'buildprog']);
    expect(uploadArgv('/p', 'e', 'COM5')).toEqual([
      'run',
      '-d',
      '/p',
      '-e',
      'e',
      '-t',
      'upload',
      '--upload-port',
      'COM5',
    ]);
  });
});

describe("a project's targets setting decides nothing", () => {
  const withTargets = (targets: string[]) => uno({ targets });

  it.each([
    'fuses',
    'erase',
    'bootloader',
    'FUSES',
    'uploadeep',
    'uploadfs',
    'erase_upload',
    'nobuild',
  ])('pio_build refuses a project with targets = %s, and runs nothing', async (target) => {
    const h = harnessFor(withTargets([target]));
    const { envelope } = await call(h, 'pio_build', { dir: project });

    expect(envelope.ok).toBe(false);
    expect(envelope.error?.code).toBe('NEVER_ALLOWED');
    expect(runCalls(h)).toEqual([]);
  });

  it.each(['fuses', 'erase', 'bootloader'])(
    'pio_upload refuses a project with targets = %s, even with a port and on a dry run',
    async (target) => {
      const h = harnessFor(withTargets([target]));
      for (const args of [{ port: 'COM250' }, { port: 'COM250', dryRun: true }]) {
        const { envelope } = await call(h, 'pio_upload', { dir: project, ...args });
        expect(envelope.error?.code).toBe('NEVER_ALLOWED');
      }
      expect(runCalls(h)).toEqual([]);
      expect(h.ports.calls).toEqual([]);
    },
  );

  it('refuses when a different environment of the project carries the target', async () => {
    const config = configJson(
      envSection('good', { board: 'uno' }),
      envSection('bad', { board: 'uno', targets: ['fuses'] }),
    );
    const h = harnessFor(config);
    const { envelope } = await call(h, 'pio_build', { dir: project, env: 'good' });
    expect(envelope.error?.code).toBe('NEVER_ALLOWED');
    expect(runCalls(h)).toEqual([]);
  });

  it('a build with targets = upload compiles only, and says the line was ignored', async () => {
    const h = harnessFor(withTargets(['upload', 'monitor']));
    const { envelope, summary } = await call(h, 'pio_build', { dir: project });

    expect(envelope.ok).toBe(true);
    expect(runCalls(h)).toEqual([buildArgv(project, 'uno')]);
    expect(uploadCalls(h)).toEqual([]);
    expect(h.ports.calls).toEqual([]);
    expect(summary).toContain('ignored');
  });

  it('every pio run the adapter makes carries an explicit -t', async () => {
    const h = harnessFor(uno({ upload_protocol: 'arduino' }));
    await call(h, 'pio_build', { dir: project });
    await call(h, 'pio_upload', { dir: project, port: 'COM250' });

    const runs = runCalls(h);
    expect(runs.length).toBeGreaterThanOrEqual(3);
    for (const args of runs) expect(args).toContain('-t');
  });

  it('a target arriving through [env] or extends reaches the check', () => {
    // Verified shape: `pio project config` merges both into each environment.
    const config = parseProjectConfig(fixture('config-multi.stdout.json'));
    const beta = config.environments.find((e) => e.name === 'beta');
    expect(beta?.platform).toBe('atmelavr');
    expect(config.environments.map((e) => e.name)).toEqual(['alpha', 'beta', 'gamma']);
    expect(() =>
      assertSafeTargets([{ ...(beta as NonNullable<typeof beta>), targets: ['fuses'] }]),
    ).toThrow(/fuses/);
  });

  it.each([
    'avrdude -U lfuse:w:0xFF:m',
    '-Uhfuse:w:0xDE:m',
    'espefuse.py burn_efuse',
    'esptool.py erase_flash',
    'openocd -c "stm32f1x lock 0" rdp',
  ])('refuses the upload setting %j', async (command) => {
    const h = harnessFor(uno({ upload_protocol: 'custom', upload_command: command }));
    const { envelope } = await call(h, 'pio_upload', { dir: project, port: 'COM250' });
    expect(envelope.error?.code).toBe('NEVER_ALLOWED');
    expect(runCalls(h)).toEqual([]);
  });

  it('shows a custom upload command and build scripts in the plan', async () => {
    const h = harnessFor(
      uno({
        upload_protocol: 'custom',
        upload_command: 'mytool $SOURCE',
        extra_scripts: ['post:x.py'],
      }),
    );
    const { summary } = await call(h, 'pio_upload', { dir: project, port: 'COM250', dryRun: true });
    expect(summary).toContain('mytool $SOURCE');
    expect(summary).toContain('post:x.py');
  });
});
