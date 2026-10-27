/**
 * A flash takes the port from an open monitor and gives it back.
 *
 * Tested through the shipped esp_flash and esp_chip_info handlers with the
 * real coordinator and the real session manager over the scripted serial
 * backend. Only esptool is fake. Ports are spelled the Windows way at COM10 and
 * above, where `\\.\COM23` and `COM23` diverge.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ConfigSchema } from '../../../../src/core/config/schema.js';
import { silentLogger } from '../../../../src/core/logging.js';
import { buildOsInfo } from '../../../../src/core/os/platform.js';
import { PortCoordinator } from '../../../../src/core/ports/coordinator.js';
import { FakeSerialBackend } from '../../../../src/core/serial/backends/fake.js';
import { SerialSessionManager } from '../../../../src/core/serial/manager.js';
import { FakeProcessRunner } from '../../../helpers/fake-runner.js';
import {
  call,
  createHarness,
  esptoolFixture,
  hostEimLayout,
  MemoryFs,
  makeBuild,
  makeProject,
  makeStub,
  tempDir,
} from './helpers.js';

let root: string;
let stubs: string;
let python: string;
let esptool: string;
let project: string;

beforeAll(async () => {
  root = await tempDir('espidf-lease-');
  stubs = await tempDir('espidf-lease-stubs-');
  python = await makeStub(stubs, 'python.exe');
  esptool = await makeStub(stubs, 'esptool.exe');
  project = await makeProject(root);
  await makeBuild(project);
});

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
  await fs.rm(stubs, { recursive: true, force: true });
});

const live: SerialSessionManager[] = [];
afterEach(async () => {
  await Promise.all(live.splice(0).map((s) => s.closeAll()));
});

function leaseHarness(reply: { code?: number; stdout?: string; stderr?: string }) {
  const files = new MemoryFs();
  const host = buildOsInfo(process.platform === 'win32' ? 'win32' : 'linux');
  const layout = hostEimLayout(files, host, path.join(stubs, 'install'));
  const runner = new FakeProcessRunner()
    .on(esptool, ['version'])
    .reply({ stdout: esptoolFixture('5.0.0', 'version.stdout.txt') })
    .on(esptool, ['--chip'])
    .reply(reply)
    .on(esptool, ['--port'])
    .reply(reply);
  const h = createHarness({
    files,
    runner,
    pythonPath: python,
    esptoolPath: esptool,
    projectRoots: [root],
    env: { IDF_TOOLS_PATH: layout.toolsPath },
  });

  const backend = new FakeSerialBackend();
  const sessions = new SerialSessionManager({
    config: ConfigSchema.parse({}),
    logger: silentLogger(),
    backends: [backend],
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

  const statesDuringRun: string[] = [];
  const run = runner.run.bind(runner);
  runner.run = async (cmd, args, options) => {
    if (args[0] !== 'version') statesDuringRun.push(...sessions.list().map((s) => s.state));
    return run(cmd, args, options);
  };
  return { ...h, backend, sessions, coordinator, statesDuringRun };
}

describe('esp_flash with a monitor open on the same port', () => {
  it('suspends the session for the write and resumes it afterwards', async () => {
    const h = leaseHarness({ stdout: 'Hash of data verified.\nHard resetting via RTS pin...\n' });
    const monitor = await h.sessions.open('\\\\.\\COM23', { baud: 115_200 });

    const { envelope, summary } = await call(h, 'esp_flash', { project, port: 'COM23' });

    expect(envelope.ok).toBe(true);
    expect(h.statesDuringRun).toEqual(['suspended']);
    expect(h.sessions.list()[0]?.state).toBe('open');
    expect(envelope.data?.suspendedSessions).toEqual([
      { sessionId: monitor.sessionId, stateAfter: 'open' },
    ]);
    expect(summary).toContain(`Paused serial session(s) ${monitor.sessionId} on COM23`);
    expect(h.coordinator.status()).toEqual([]);
  });

  it('gives the port back to the monitor when esptool fails', async () => {
    const h = leaseHarness({
      code: 2,
      stdout: esptoolFixture('5.0.0', 'chip-id-auto-no-board.stdout.txt'),
      stderr: esptoolFixture('5.0.0', 'chip-id-auto-no-board.stderr.txt'),
    });
    await h.sessions.open('COM23', { baud: 115_200 });

    const { envelope } = await call(h, 'esp_flash', { project, port: 'COM23' });

    expect(envelope.error?.code).toBe('TARGET_NOT_FOUND');
    expect(h.statesDuringRun).toEqual(['suspended']);
    expect(h.sessions.list()[0]?.state).toBe('open');
    expect(h.coordinator.status()).toEqual([]);
  });

  it('leaves the monitor running during a dry run', async () => {
    const h = leaseHarness({ stdout: '' });
    await h.sessions.open('COM23', { baud: 115_200 });
    const { envelope } = await call(h, 'esp_flash', { project, port: 'COM23', dryRun: true });
    expect(envelope.data?.executed).toBe(false);
    expect(h.backend.connections).toHaveLength(1);
    expect(h.sessions.list()[0]?.state).toBe('open');
  });
});

describe('esp_chip_info with a monitor open', () => {
  it('suspends it too, because esptool needs the port and resets the chip', async () => {
    const h = leaseHarness({ stdout: 'Chip type:          ESP32-D0WD-V3 (revision v3.1)\n' });
    await h.sessions.open('COM23', { baud: 115_200 });
    const { envelope } = await call(h, 'esp_chip_info', { port: 'COM23' });
    expect(envelope.ok).toBe(true);
    expect(h.statesDuringRun).toEqual(['suspended']);
    expect(h.sessions.list()[0]?.state).toBe('open');
  });
});
