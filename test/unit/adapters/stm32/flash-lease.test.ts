/**
 * Flashing a Nucleo takes its virtual COM port from an open monitor and gives
 * it back, with the real port coordinator and session manager. The ST-Link's
 * debug interface and its VCP are one USB device, so the flash lease is keyed
 * by the probe and holds the VCP as a related key.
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
import type { FakeReply } from '../../../helpers/fake-runner.js';
import { normalElf } from '../../core/firmware/builders.js';
import {
  baseRunner,
  call,
  cliFixture,
  createHarness,
  FakeEnumerator,
  NUCLEO_SN,
  stubBinary,
  stVcp,
  tempDir,
} from './helpers.js';

let root: string;
let cliPath: string;
let elf: string;
const live: SerialSessionManager[] = [];

beforeAll(async () => {
  root = await tempDir('embedded-mcp-stm32-lease-');
  cliPath = await stubBinary(root, 'STM32_Programmer_CLI');
  elf = path.join(root, 'app.elf');
  await fs.writeFile(elf, normalElf());
});

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

afterEach(async () => {
  await Promise.all(live.splice(0).map((s) => s.closeAll()));
});

function leaseHarness(flash: FakeReply, vcpSerial: string | undefined = NUCLEO_SN) {
  const runner = baseRunner().on('STM32_Programmer_CLI', ['-c']).reply(flash);
  const h = createHarness({
    cliPath,
    projectRoots: [root],
    runner,
    enumerator: new FakeEnumerator([stVcp('COM17', vcpSerial)]),
  });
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

  const duringFlash: string[] = [];
  const run = runner.run.bind(runner);
  runner.run = async (cmd, args, options) => {
    if (args.includes('-d')) {
      duringFlash.push(...sessions.list().map((s) => s.state));
      duringFlash.push(...coordinator.status().map((s) => `${s.key}:${s.holder?.purpose}`));
    }
    return run(cmd, args, options);
  };
  return { h, sessions, coordinator, duringFlash };
}

describe('stm32_flash with a monitor open on the Nucleo VCP', () => {
  it('suspends the monitor and holds probe and VCP for the flash, then resumes it', async () => {
    const { h, sessions, coordinator, duringFlash } = leaseHarness({
      stdout: cliFixture('flash-elf-ok.synthetic.txt'),
    });
    const monitor = await sessions.open('COM17', { baud: 115_200 });

    const { envelope, summary } = await call(h, 'stm32_flash', { file: elf });

    expect(envelope.ok).toBe(true);
    expect(duringFlash).toEqual(
      expect.arrayContaining([
        'suspended',
        'com17:flash',
        `stlink:${NUCLEO_SN.toLowerCase()}:flash`,
      ]),
    );
    expect(sessions.list()[0]?.state).toBe('open');
    expect(envelope.data?.suspendedSessions).toEqual([
      { sessionId: monitor.sessionId, stateAfter: 'open' },
    ]);
    expect(summary).toContain(`Paused serial session(s) ${monitor.sessionId} on COM17`);
    expect(coordinator.status()).toEqual([]);
  });

  it('gives the monitor back when the flash fails', async () => {
    const { h, sessions, coordinator } = leaseHarness({
      code: 1,
      stdout: cliFixture('connect-no-target.synthetic.txt'),
    });
    await sessions.open('COM17', { baud: 115_200 });
    const { envelope } = await call(h, 'stm32_flash', { file: elf });
    expect(envelope.error?.code).toBe('TARGET_NOT_FOUND');
    expect(sessions.list()[0]?.state).toBe('open');
    expect(coordinator.status()).toEqual([]);
  });

  it('a dry run leaves an open monitor running', async () => {
    const { h, sessions } = leaseHarness({ stdout: '' });
    await sessions.open('COM17', { baud: 115_200 });
    await call(h, 'stm32_flash', { file: elf, dryRun: true });
    expect(sessions.list()[0]?.state).toBe('open');
  });

  it('a reset leaves an open monitor running, so the boot output is captured', async () => {
    const { h, sessions } = leaseHarness({ stdout: 'MCU Reset' });
    await sessions.open('COM17', { baud: 115_200 });
    const { envelope } = await call(h, 'stm32_reset');
    expect(envelope.ok).toBe(true);
    expect(sessions.list()[0]?.state).toBe('open');
  });
});
