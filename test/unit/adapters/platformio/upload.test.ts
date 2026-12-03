/**
 * pio_upload against scripted output, with the real coordinator where a serial
 * monitor is involved. Outcomes the adapter has never seen for real use the
 * hand-written fixtures listed in the fixture README, or are marked [R].
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { readBoardManifest } from '../../../../src/adapters/platformio/target.js';
import { ConfigSchema } from '../../../../src/core/config/schema.js';
import { silentLogger } from '../../../../src/core/logging.js';
import { buildOsInfo } from '../../../../src/core/os/platform.js';
import { PortCoordinator } from '../../../../src/core/ports/coordinator.js';
import { FakeSerialBackend } from '../../../../src/core/serial/backends/fake.js';
import { SerialSessionManager } from '../../../../src/core/serial/manager.js';
import type { FakeReply } from '../../../helpers/fake-runner.js';
import {
  call,
  configJson,
  createHarness,
  envSection,
  fixture,
  isUpload,
  runCalls,
  scriptedRunner,
  stubPio,
  tempDir,
  UNO_CONFIG,
  uploadCalls,
} from './helpers.js';

let root: string;
let pioPath: string;
let project: string;
const live: SerialSessionManager[] = [];

beforeAll(async () => {
  root = await tempDir('embedded-mcp-pio-upload-');
  pioPath = await stubPio(root);
  project = path.join(root, 'proj');
  await fs.mkdir(path.join(project, '.pio', 'build', 'uno'), { recursive: true });
  await fs.writeFile(path.join(project, '.pio', 'build', 'uno', 'firmware.hex'), ':00');
});

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

afterEach(async () => {
  await Promise.all(live.splice(0).map((s) => s.closeAll()));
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

const unoSerial = configJson(
  envSection('uno', { platform: 'atmelavr', board: 'uno', upload_protocol: 'arduino' }),
);

describe('pio_upload', () => {
  it('builds without the lease, then uploads under it, and releases it', async () => {
    const h = harness(unoSerial, success, {
      stdout: fixture('upload-success.handwritten.stdout.txt'),
    });
    const order: string[] = [];
    const run = h.runner.run.bind(h.runner);
    h.runner.run = async (cmd, args, options) => {
      if (args[0] === 'run')
        order.push(`${isUpload([...args]) ? 'upload' : 'build'}:${h.ports.calls.length}`);
      return run(cmd, args, options);
    };

    const { envelope, summary } = await call(h, 'pio_upload', { dir: project, port: 'COM250' });

    expect(envelope.ok).toBe(true);
    expect(order).toEqual(['build:0', 'upload:1']);
    expect(h.ports.calls).toHaveLength(1);
    expect(h.ports.calls[0]).toMatchObject({ port: 'COM250', purpose: 'flash', released: true });
    expect(summary).toContain('built from the current sources');
  });

  it('writes nothing when the build fails', async () => {
    const h = harness(unoSerial, compileError);
    const { envelope } = await call(h, 'pio_upload', { dir: project, port: 'COM250' });

    expect(envelope.error?.code).toBe('BUILD_FAILED');
    expect(envelope.error?.message).toContain("expected ';' before '}' token");
    expect(((envelope.error?.details?.diagnostics ?? []) as unknown[]).length).toBeGreaterThan(0);
    expect(uploadCalls(h)).toEqual([]);
    expect(h.ports.calls).toEqual([]);
  });

  it('reports a source broken between the build and the upload as a build failure', async () => {
    const h = harness(unoSerial, success, {
      code: 1,
      stdout: fixture('upload-after-compile-error.stdout.txt'),
      stderr: fixture('upload-after-compile-error.stderr.txt'),
    });
    const { envelope } = await call(h, 'pio_upload', { dir: project, port: 'COM250' });
    expect(envelope.error?.code).toBe('BUILD_FAILED');
    expect(h.ports.calls[0]?.released).toBe(true);
  });

  it('turns a port that does not exist into PORT_NOT_FOUND, from a real capture', async () => {
    const h = harness(unoSerial, success, {
      code: 1,
      stdout: fixture('upload-nonexistent-port.stdout.txt'),
      stderr: fixture('upload-nonexistent-port.stderr.txt'),
    });
    const { envelope } = await call(h, 'pio_upload', { dir: project, port: 'COM250' });
    expect(envelope.error?.code).toBe('PORT_NOT_FOUND');
    expect(envelope.error?.message).toContain('COM250');
    expect(h.ports.calls[0]?.released).toBe(true);
  });

  it.each([
    [
      'could not open port',
      'PORT_BUSY_EXTERNAL',
      "*** [upload] could not open port 'COM5': PermissionError(13, 'Access is denied.', None, 5)",
    ],
    ['no bootloader', 'FLASH_FAILED', 'avrdude: stk500_recv(): programmer is not responding'],
    [
      'esptool',
      'BOOT_MODE',
      'A fatal error occurred: Failed to connect to ESP32: No serial data received.',
    ],
    ['picotool', 'BOOT_MODE', 'No accessible RP2040 devices in BOOTSEL mode were found.'],
    ['st-link', 'PROBE_NOT_FOUND', 'Error: open failed'],
    ['target', 'TARGET_NOT_FOUND', 'Error: init mode failed (unable to connect to the target)'],
    ['usb permission', 'PERMISSION_DENIED', 'LIBUSB_ERROR_ACCESS'],
    ['anything else', 'FLASH_FAILED', 'something new went wrong'],
  ])('classifies %s from the uploader output [R]', async (_name, code, line) => {
    const h = harness(unoSerial, success, {
      code: 1,
      stdout: 'Configuring upload protocol...\n',
      stderr: `${line}\n`,
    });
    const { envelope } = await call(h, 'pio_upload', { dir: project, port: 'COM5' });
    expect(envelope.error?.code).toBe(code);
    expect(envelope.error?.remediation?.length).toBeGreaterThan(0);
  });

  it('never infers the environment of a multi-environment project', async () => {
    const config = configJson(
      ['platformio', [['default_envs', ['a']]]],
      envSection('a', { board: 'uno', upload_protocol: 'arduino' }),
      envSection('b', { board: 'esp32dev', upload_protocol: 'esptool' }),
    );
    const h = harness(config);
    const { envelope } = await call(h, 'pio_upload', { dir: project, port: 'COM5' });
    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
    expect(runCalls(h)).toEqual([]);
  });

  it('a dry run shows both commands and leaves everything alone', async () => {
    const h = harness(unoSerial);
    const { envelope, summary } = await call(h, 'pio_upload', {
      dir: project,
      port: 'COM250',
      dryRun: true,
    });
    expect(envelope.data?.executed).toBe(false);
    expect(envelope.data?.target).toEqual({ kind: 'port', port: 'COM250' });
    expect(summary).toContain('--upload-port COM250');
    expect(runCalls(h)).toEqual([]);
    expect(h.ports.calls).toEqual([]);
  });

  describe('of an ESP-IDF build', () => {
    const espidf = configJson(
      envSection('esp', {
        platform: 'espressif32',
        board: 'esp32dev',
        framework: 'espidf',
        upload_protocol: 'esptool',
      }),
    );
    const uploaded = { stdout: fixture('upload-success.handwritten.stdout.txt') };
    let count = 0;

    async function espProject(sdkconfig?: string): Promise<string> {
      const dir = path.join(root, `esp${++count}`);
      const build = path.join(dir, '.pio', 'build', 'esp');
      await fs.mkdir(path.join(build, 'config'), { recursive: true });
      await fs.writeFile(path.join(build, 'firmware.bin'), Buffer.alloc(16));
      if (sdkconfig !== undefined) {
        await fs.writeFile(path.join(build, 'config', 'sdkconfig.json'), sdkconfig);
      }
      return dir;
    }

    // The first boot of such a build burns eFuses for good, as esp_flash refuses too.
    it('refuses a build that turns on flash encryption, before taking the port', async () => {
      const dir = await espProject('{"SECURE_FLASH_ENC_ENABLED": true}');
      const h = harness(espidf, success, uploaded);
      const { envelope } = await call(h, 'pio_upload', { dir, port: 'COM250', confirm: true });
      expect(envelope.error?.code).toBe('NEVER_ALLOWED');
      expect(envelope.error?.message).toContain('SECURE_FLASH_ENC_ENABLED');
      expect(uploadCalls(h)).toEqual([]);
      expect(h.ports.calls).toEqual([]);
    });

    it('refuses a build whose configuration is missing, since it cannot be checked', async () => {
      const dir = await espProject();
      const h = harness(espidf, success, uploaded);
      const { envelope } = await call(h, 'pio_upload', { dir, port: 'COM250' });
      expect(envelope.error?.code).toBe('ARTIFACT_INVALID');
      expect(envelope.error?.remediation).toContain('Rebuild with pio_build, then upload again.');
      expect(uploadCalls(h)).toEqual([]);
    });

    it('uploads a build with none of those options on', async () => {
      const dir = await espProject('{"IDF_TARGET": "esp32", "SECURE_BOOT": false}');
      const h = harness(espidf, success, uploaded);
      const { envelope } = await call(h, 'pio_upload', { dir, port: 'COM250' });
      expect(envelope.ok).toBe(true);
      expect(uploadCalls(h)).toHaveLength(1);
    });

    it('says in a dry run that the configuration is checked after the build', async () => {
      const dir = await espProject();
      const h = harness(espidf);
      const { envelope } = await call(h, 'pio_upload', { dir, port: 'COM250', dryRun: true });
      expect(envelope.data?.notes).toContainEqual(expect.stringContaining('ESP-IDF build'));
      expect(runCalls(h)).toEqual([]);
    });
  });

  it('reads the default protocol from the installed platform', async () => {
    const core = path.join(root, 'core');
    const boards = path.join(core, 'platforms', 'ststm32', 'boards');
    await fs.mkdir(boards, { recursive: true });
    await fs.writeFile(
      path.join(boards, 'nucleo_f401re.json'),
      JSON.stringify({ upload: { protocol: 'stlink', protocols: ['stlink', 'jlink'] } }),
    );
    const config = configJson(
      envSection('n', { platform: 'platformio/ststm32@19.0.0', board: 'nucleo_f401re' }),
    );
    const h = createHarness({
      pioPath,
      projectRoots: [root],
      runner: scriptedRunner(config, success),
      env: { PLATFORMIO_CORE_DIR: core },
    });

    const refused = await call(h, 'pio_upload', { dir: project });
    expect(refused.envelope.error?.code).toBe('PORT_NOT_FOUND');
    expect(refused.envelope.error?.remediation?.join(' ')).toContain('probe: "stlink"');

    const stated = await call(h, 'pio_upload', { dir: project, probe: 'stlink' });
    expect(stated.envelope.ok).toBe(true);
    expect(uploadCalls(h)[0]).not.toContain('--upload-port');
  });

  it('refuses a board id with path separators or traversal in readBoardManifest and pio_upload', async () => {
    const os = buildOsInfo('win32');
    for (const bad of ['../../outside', 'foo/bar', 'foo\\bar', '..']) {
      await expect(readBoardManifest(os, { project, board: bad })).rejects.toMatchObject({
        code: 'INVALID_ARGUMENT',
      });
    }

    const badConfig = configJson(
      envSection('n', { platform: 'atmelavr', board: '../../outside', upload_protocol: 'arduino' }),
    );
    const h = harness(badConfig);
    const { envelope } = await call(h, 'pio_upload', { dir: project, port: 'COM250' });
    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
  });

  describe('with a real coordinator and a monitor open', () => {
    function withMonitor(upload: FakeReply, config = unoSerial) {
      const h = harness(config, success, upload);
      const sessions = new SerialSessionManager({
        config: ConfigSchema.parse({}),
        logger: silentLogger(),
        backends: [new FakeSerialBackend()],
        sleep: async () => {},
      });
      live.push(sessions);
      const coordinator = new PortCoordinator({
        logger: silentLogger(),
        os: buildOsInfo('win32'),
        sessions,
      });
      h.ctx.serial = sessions;
      h.ctx.ports = coordinator;

      const during: string[] = [];
      const run = h.runner.run.bind(h.runner);
      h.runner.run = async (cmd, args, options) => {
        if (isUpload([...args])) during.push(...sessions.list().map((s) => s.state));
        return run(cmd, args, options);
      };
      return { h, sessions, coordinator, during };
    }

    it('suspends it for the upload only, then resumes it', async () => {
      const { h, sessions, coordinator, during } = withMonitor({ stdout: '' });
      const monitor = await sessions.open('COM250', { baud: 115_200 });

      const { envelope, summary } = await call(h, 'pio_upload', { dir: project, port: 'com250' });

      expect(envelope.ok).toBe(true);
      expect(during).toEqual(['suspended']);
      expect(sessions.list()[0]?.state).toBe('open');
      expect(envelope.data?.suspendedSessions).toEqual([
        { sessionId: monitor.sessionId, stateAfter: 'open' },
      ]);
      expect(summary).toContain('paused and is open again');
      expect(coordinator.status()).toEqual([]);
    });

    it('gives it back when the upload fails', async () => {
      const { h, sessions, coordinator } = withMonitor({
        code: 1,
        stdout: 'Configuring upload protocol...\n',
        stderr: 'avrdude: stk500_recv(): programmer is not responding\n',
      });
      await sessions.open('COM250', { baud: 115_200 });
      const { envelope } = await call(h, 'pio_upload', { dir: project, port: 'COM250' });
      expect(envelope.ok).toBe(false);
      expect(sessions.list()[0]?.state).toBe('open');
      expect(coordinator.status()).toEqual([]);
    });

    it('holds a named VCP while writing through a probe', async () => {
      const config = configJson(
        envSection('n', { board: 'nucleo_f401re', upload_protocol: 'stlink' }),
      );
      const { h, sessions, during } = withMonitor({ stdout: '' }, config);
      await sessions.open('COM250', { baud: 115_200 });

      await call(h, 'pio_upload', { dir: project, port: 'COM250' });

      expect(during).toEqual(['suspended']);
      expect(uploadCalls(h)[0]).not.toContain('--upload-port');
      expect(sessions.list()[0]?.state).toBe('open');
    });

    it('a dry run leaves it running', async () => {
      const { h, sessions } = withMonitor({ stdout: '' });
      await sessions.open('COM250', { baud: 115_200 });
      await call(h, 'pio_upload', { dir: project, port: 'COM250', dryRun: true });
      expect(sessions.list()[0]?.state).toBe('open');
    });
  });
});
