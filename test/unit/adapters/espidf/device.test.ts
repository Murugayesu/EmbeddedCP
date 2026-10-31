/**
 * The esp_* tools that touch a board: esp_flash, esp_erase_flash and
 * esp_chip_info, and how each chooses its port. esptool is replaced by recorded
 * output; the port coordinator by one that records every lease, so a test can
 * assert both the purpose of a lease and its absence on a dry run.
 */

import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { UnattachedDevice } from '../../../../src/core/serial/enumerator.js';
import { FakeProcessRunner } from '../../../helpers/fake-runner.js';
import { call, callsTo, esptoolFixture, fakeEnumerator } from './helpers.js';
import type { SetupOptions, ToolWorld } from './tool-harness.js';
import { createWorld, destroyWorld, setupTools } from './tool-harness.js';

let w: ToolWorld;
let project: string;
let build: string;
let esptool: string;

beforeAll(async () => {
  w = await createWorld('espidf-device-');
  ({ project, build, esptool } = w);
});

afterAll(async () => {
  await destroyWorld(w);
});

const setup = (options: SetupOptions = {}) => setupTools(w, options);

describe('esp_flash', () => {
  it('dry-runs a built project: exact command, no lease, nothing executed', async () => {
    const h = setup();
    const { envelope, summary } = await call(h, 'esp_flash', { project, dryRun: true });

    expect(envelope.ok).toBe(true);
    expect(envelope.data?.executed).toBe(false);
    expect(envelope.data?.port).toBe('COM7');
    expect(envelope.data?.portSource).toBe('detected');
    expect(envelope.data?.args).toEqual([
      '--chip',
      'esp32',
      '--port',
      'COM7',
      '--baud',
      '460800',
      '--before',
      'default-reset',
      '--after',
      'hard-reset',
      'write-flash',
      '--flash-mode',
      'dio',
      '--flash-freq',
      '40m',
      '--flash-size',
      '2MB',
      '0x1000',
      path.join(build, 'bootloader', 'bootloader.bin'),
      '0x8000',
      path.join(build, 'partition_table', 'partition-table.bin'),
      '0x10000',
      path.join(build, 'hello_world.bin'),
    ]);
    expect(h.ports.leases).toEqual([]);
    expect(callsTo(h.runner, esptool).filter((c) => c.args[0] !== 'version')).toEqual([]);
    expect(summary).toContain('Dry run');
  });

  it('flashes under a flash lease that suspends monitors, translating for esptool 4', async () => {
    const runner = new FakeProcessRunner();
    const h = setup({ runner, esptoolVersion: '4.12.0' });
    runner.on(esptool, ['--chip']).reply({
      stdout:
        'Wrote 26128 bytes (16073 compressed) at 0x00001000 in 0.8 seconds\nHash of data verified.\nHard resetting via RTS pin...\n',
    });

    const { envelope, summary } = await call(h, 'esp_flash', { project, port: 'COM7' });

    expect(envelope.ok).toBe(true);
    expect(h.ports.leases).toEqual([{ port: 'COM7', purpose: 'flash', suspendSessions: true }]);
    const argv = callsTo(runner, esptool, '--chip')[0]?.args ?? [];
    expect(argv).toContain('write_flash');
    expect(argv).toContain('--flash_mode');
    expect(argv).toContain('default_reset');
    expect(summary).toContain('dtr: false and rts: false');
  });

  it('passes COM ports in the plain spelling esptool accepts', async () => {
    const h = setup();
    const { envelope } = await call(h, 'esp_flash', {
      project,
      port: '\\\\.\\COM23',
      dryRun: true,
    });
    const args = envelope.data?.args as string[];
    expect(args[args.indexOf('--port') + 1]).toBe('COM23');
  });

  it("turns esptool's failure into an error a person can act on", async () => {
    const runner = new FakeProcessRunner();
    const h = setup({ runner, esptoolVersion: '5.0.0' });
    runner.on(esptool, ['--chip']).reply({
      code: 2,
      stdout: esptoolFixture('5.0.0', 'chip-id-nonexistent-port.stdout.txt'),
      stderr: esptoolFixture('5.0.0', 'chip-id-nonexistent-port.stderr.txt'),
    });
    const { envelope } = await call(h, 'esp_flash', { project, port: 'COM99' });
    expect(envelope.error?.code).toBe('PORT_NOT_FOUND');
  });

  it('requires confirm for raw images, but lets their dry run through', async () => {
    const h = setup();
    const image = path.join(build, 'hello_world.bin');
    const denied = await call(h, 'esp_flash', {
      images: [{ offset: '0x10000', path: image }],
      port: 'COM7',
    });
    expect(denied.envelope.error?.code).toBe('CONFIRMATION_REQUIRED');

    const dry = await call(h, 'esp_flash', {
      images: [{ offset: '0x10000', path: image }],
      port: 'COM7',
      dryRun: true,
    });
    expect(dry.envelope.data?.executed).toBe(false);
    expect(h.ports.leases).toEqual([]);
  });

  it('refuses an unaligned or overlapping raw image', async () => {
    const h = setup();
    const image = path.join(build, 'hello_world.bin');
    const unaligned = await call(h, 'esp_flash', {
      images: [{ offset: '0x10010', path: image }],
      port: 'COM7',
      dryRun: true,
    });
    expect(unaligned.envelope.error?.code).toBe('ADDRESS_INVALID');
    const overlap = await call(h, 'esp_flash', {
      images: [
        { offset: '0x10000', path: image },
        { offset: '0x20000', path: image },
      ],
      port: 'COM7',
      dryRun: true,
    });
    expect(overlap.envelope.error?.code).toBe('ADDRESS_INVALID');
  });

  it('needs exactly one of project and images', async () => {
    const h = setup();
    expect((await call(h, 'esp_flash', { dryRun: true })).envelope.error?.code).toBe(
      'INVALID_ARGUMENT',
    );
  });
});

describe('choosing the port', () => {
  it('infers the only port behind an ESP USB bridge and ignores the rest', async () => {
    const h = setup({
      enumerator: fakeEnumerator([
        { path: 'COM1' },
        { path: 'COM3', vendorId: '2341', productId: '0043' },
        { path: 'COM9', vendorId: '303a', productId: '1001' },
      ]),
    });
    const { envelope } = await call(h, 'esp_erase_flash', { dryRun: true });
    expect(envelope.data?.port).toBe('COM9');
  });

  it('refuses to guess between two ESP boards', async () => {
    const h = setup({
      enumerator: fakeEnumerator([
        { path: 'COM7', vendorId: '10c4', productId: 'ea60' },
        { path: 'COM8', vendorId: '1a86', productId: '7523' },
      ]),
    });
    const { envelope, summary } = await call(h, 'esp_flash', { project, dryRun: true });
    expect(envelope.error?.code).toBe('PORT_AMBIGUOUS');
    expect(summary).toContain('COM7, COM8');
  });

  it('names the missing driver when an ESP bridge is attached without a port', async () => {
    const stranded: UnattachedDevice = {
      description: 'CP2102 USB-to-UART',
      vendorId: '10c4',
      productId: 'ea60',
      reason: 'Windows enumerated the device but assigned it no COM port.',
      driver: { status: 'missing', hint: 'Silicon Labs CP210x VCP driver' },
      remediation: ['Install the Silicon Labs CP210x VCP driver'],
      source: 'windows-pnp',
    };
    const h = setup({ enumerator: fakeEnumerator([], [stranded]) });
    const { envelope } = await call(h, 'esp_chip_info', {});
    expect(envelope.error?.code).toBe('DRIVER_MISSING');
  });

  it('says no board is connected when nothing ESP-like is there', async () => {
    const h = setup({ enumerator: fakeEnumerator([{ path: 'COM1' }]) });
    const { envelope } = await call(h, 'esp_chip_info', {});
    expect(envelope.error?.code).toBe('PORT_NOT_FOUND');
  });

  it('uses the configured default port before guessing', async () => {
    const h = setup({ config: { defaults: { port: 'COM42' } } });
    const { envelope } = await call(h, 'esp_erase_flash', { dryRun: true });
    expect(envelope.data?.port).toBe('COM42');
    expect(envelope.data?.portSource).toBe('config');
  });
});

describe('esp_erase_flash', () => {
  it('does nothing without confirm', async () => {
    const h = setup();
    const { envelope } = await call(h, 'esp_erase_flash', { port: 'COM7' });
    expect(envelope.error?.code).toBe('CONFIRMATION_REQUIRED');
    expect(h.ports.leases).toEqual([]);
    expect(h.runner.calls).toEqual([]);
  });

  it('dry-runs without a lease and erases under a flash lease once confirmed', async () => {
    const runner = new FakeProcessRunner();
    const h = setup({ runner });
    runner
      .on(esptool, ['--port'])
      .reply({ stdout: 'Chip erase completed successfully in 3.2 seconds.\n' });

    const dry = await call(h, 'esp_erase_flash', { port: 'COM7', dryRun: true });
    expect(dry.envelope.data?.args).toEqual([
      '--port',
      'COM7',
      '--before',
      'default-reset',
      '--after',
      'hard-reset',
      'erase-flash',
    ]);
    expect(h.ports.leases).toEqual([]);

    const done = await call(h, 'esp_erase_flash', { port: 'COM7', confirm: true });
    expect(done.envelope.data?.executed).toBe(true);
    expect(h.ports.leases).toEqual([{ port: 'COM7', purpose: 'flash', suspendSessions: true }]);
  });
});

describe('esp_chip_info', () => {
  it('probes under a probe lease that still suspends a monitor', async () => {
    const runner = new FakeProcessRunner();
    const h = setup({ runner });
    runner.on(esptool, ['--port']).reply({
      stdout:
        'Connected to ESP32 on COM7:\nChip type:          ESP32-D0WD-V3 (revision v3.1)\nMAC:                08:3a:f2:aa:bb:cc\nDetected flash size: 4MB\n',
    });
    const { envelope, summary } = await call(h, 'esp_chip_info', { port: 'COM7' });
    expect(h.ports.leases).toEqual([{ port: 'COM7', purpose: 'probe', suspendSessions: true }]);
    expect(envelope.data?.chip).toBe('ESP32-D0WD-V3');
    expect(callsTo(runner, esptool, '--port')[0]?.args.at(-1)).toBe('flash-id');
    expect(summary).toContain('ESP-IDF target: esp32');
  });
});

describe('a port nobody named', () => {
  it.each([
    ['esp_flash', () => ({ project })],
    ['esp_erase_flash', () => ({ confirm: true })],
    ['esp_chip_info', () => ({})],
  ])('%s opens nothing and offers the suggestion instead', async (name, args) => {
    const h = setup();
    const { envelope } = await call(h, name, args());

    expect(envelope.ok).toBe(false);
    expect(envelope.error?.code).toBe('PORT_AMBIGUOUS');
    expect(envelope.error?.details).toMatchObject({ suggestedPort: 'COM7' });
    expect(h.runner.calls.filter((c) => c.args.includes('--port'))).toEqual([]);
  });
});
