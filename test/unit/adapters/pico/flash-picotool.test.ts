/**
 * pico_flash through picotool, against a scripted runner.
 *
 * [R] picotool itself has never run in this project. These tests prove what this
 * code does with the argv and output the picotool source describes, and nothing
 * about picotool. The stub binary is never executed: FakeProcessRunner spawns nothing.
 */

import fs from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { z } from 'zod';
import type { FakeReply } from '../../../helpers/fake-runner.js';
import { FakeProcessRunner } from '../../../helpers/fake-runner.js';
import type { Harness, HarnessOptions } from './helpers.js';
import {
  call,
  createHarness,
  FAM,
  image,
  picotoolCalls,
  picotoolFixture,
  rp2350Image,
  rpPort,
  stubPicotool,
  tempDir,
  universalImage,
  writeFirmware,
} from './helpers.js';

const SERIAL = 'E660C0D1C7A1B22A';

let root: string;
let picotoolPath: string;

beforeEach(async () => {
  root = await tempDir('embedded-mcp-pico-tool-');
  picotoolPath = await stubPicotool(root);
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

function runner(
  info: FakeReply,
  load: FakeReply = { stdout: picotoolFixture('load-ok.stdout.txt') },
) {
  return new FakeProcessRunner()
    .on('picotool', ['version'])
    .reply({ stdout: picotoolFixture('version.stdout.txt') })
    .on('picotool', ['info'])
    .reply(info)
    .on('picotool', ['load'])
    .reply(load);
}

const rp2040 = { stdout: picotoolFixture('info-device-rp2040.stdout.txt') };
const rp2350 = { stdout: picotoolFixture('info-device-rp2350.stdout.txt') };
const none = { code: 249, stdout: picotoolFixture('info-no-device.stdout.txt') };

function harness(info: FakeReply, options: Partial<HarnessOptions> = {}): Harness {
  return createHarness({ root, picotoolPath, runner: runner(info), ...options });
}

function elf(machine: number, address: number): Buffer {
  const b = Buffer.alloc(52 + 32);
  b.writeUInt32BE(0x7f454c46, 0);
  b[4] = 1;
  b[5] = 1;
  b.writeUInt16LE(machine, 18);
  b.writeUInt32LE(address + 0xf1, 24);
  b.writeUInt32LE(52, 28);
  b.writeUInt16LE(32, 42);
  b.writeUInt16LE(1, 44);
  b.writeUInt32LE(1, 52);
  b.writeUInt32LE(address, 52 + 12);
  b.writeUInt32LE(4096, 52 + 16);
  return b;
}

describe('the command', () => {
  it('builds load -v -x with the type spelled out, and reports the path used', async () => {
    const file = await writeFirmware(root, 'app.elf', elf(40, 0x10000000));
    const h = harness(rp2040);
    const { envelope, summary } = await call(h, 'pico_flash', {
      file,
      method: 'picotool',
      serial: SERIAL,
    });
    expect(picotoolCalls(h, 'load')).toEqual([
      ['load', '-v', '-x', file, '-t', 'elf', '--ser', SERIAL],
    ]);
    expect(envelope.data).toMatchObject({
      method: 'picotool',
      executed: true,
      confirmed: true,
      target: { chip: 'RP2040' },
    });
    expect(summary).toContain('using picotool');
  });

  it('loads a .bin at the address given', async () => {
    const file = await writeFirmware(root, 'app.bin', Buffer.alloc(1024));
    const h = harness(rp2040);
    await call(h, 'pico_flash', {
      file,
      method: 'picotool',
      address: '0x10010000',
      serial: SERIAL,
    });
    expect(picotoolCalls(h, 'load')[0]).toEqual([
      'load',
      '-v',
      '-x',
      file,
      '-t',
      'bin',
      '-o',
      '0x10010000',
      '--ser',
      SERIAL,
    ]);
  });

  it.each([
    '0x0',
    '0x00000100',
    '0x40000000',
    '0x50000000',
    '0xd0000000',
    '0xe0000000',
    '0x14000000',
    '0x20082000',
  ])(
    'refuses to load a .bin at %s, which is not the flash or RAM of an RP chip',
    async (address) => {
      const file = await writeFirmware(root, 'app.bin', Buffer.alloc(1024));
      const h = harness(rp2040);
      const { envelope } = await call(h, 'pico_flash', {
        file,
        method: 'picotool',
        address,
        serial: SERIAL,
      });
      expect(envelope.error?.code).toBe('ADDRESS_INVALID');
      expect(picotoolCalls(h, 'load')).toEqual([]);
    },
  );

  it.each(['0x10000000', '0x10FFFFFF', '0x20000000', '0x20081fff'])(
    'accepts %s',
    async (address) => {
      const file = await writeFirmware(root, 'app.bin', Buffer.alloc(1024));
      const h = harness(rp2040);
      await call(h, 'pico_flash', { file, method: 'picotool', address, serial: SERIAL });
      expect(picotoolCalls(h, 'load')).toHaveLength(1);
    },
  );

  it('drops -v when verification is turned off', async () => {
    const file = await writeFirmware(root, 'app.bin', Buffer.alloc(1024));
    const h = harness(rp2040);
    await call(h, 'pico_flash', { file, method: 'picotool', verify: false, serial: SERIAL });
    expect(picotoolCalls(h, 'load')[0]).not.toContain('-v');
  });

  it('refuses an address on a file that says where it goes', async () => {
    const file = await writeFirmware(root, 'app.uf2', image(FAM.RP2040));
    const { envelope } = await call(harness(rp2040), 'pico_flash', {
      file,
      method: 'picotool',
      address: '0x10000000',
      serial: SERIAL,
    });
    expect(envelope.error?.code).toBe('ADDRESS_INVALID');
  });

  it('refuses an address or serial shaped like an option', async () => {
    const file = await writeFirmware(root, 'app.bin', Buffer.alloc(1024));
    const h = harness(rp2040);
    const a = await call(h, 'pico_flash', {
      file,
      method: 'picotool',
      address: '-x',
      serial: SERIAL,
    });
    expect(a.envelope.error?.code).toBe('ADDRESS_INVALID');
    const b = await call(h, 'pico_flash', { file, method: 'picotool', serial: '--force' });
    expect(b.envelope.error?.code).toBe('INVALID_ARGUMENT');
    expect(picotoolCalls(h, 'load')).toEqual([]);
  });

  it('shows the exact command in a dry run, runs no load and takes no lease', async () => {
    const file = await writeFirmware(root, 'app.bin', Buffer.alloc(1024));
    const h = harness(rp2040);
    const { envelope, summary } = await call(h, 'pico_flash', { file, dryRun: true });
    expect(envelope.data).toMatchObject({ executed: false, method: 'picotool' });
    expect(summary).toContain('Command:');
    expect(picotoolCalls(h, 'load')).toEqual([]);
    expect(h.coordinator.status()).toEqual([]);
  });
});

describe('naming the target', () => {
  it.each([undefined, 'picotool'])(
    'refuses a real write with no serial, method %s',
    async (method) => {
      const file = await writeFirmware(root, 'app.bin', Buffer.alloc(1024));
      const h = harness(rp2040);
      const { envelope } = await call(h, 'pico_flash', { file, ...(method ? { method } : {}) });
      expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
      expect(picotoolCalls(h, 'load')).toEqual([]);
      expect(h.coordinator.status()).toEqual([]);
    },
  );

  it('never resets a running board without a named serial', async () => {
    const file = await writeFirmware(root, 'app.bin', Buffer.alloc(1024));
    const h = harness(none, { ports: [rpPort('COM250')] });
    const { envelope } = await call(h, 'pico_flash', { file, method: 'picotool', force: true });
    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
    expect(envelope.error?.remediation?.join(' ')).toContain('COM250');
    expect(picotoolCalls(h, 'load')).toEqual([]);
  });

  it('passes the named serial and -f to reset a running board', async () => {
    const file = await writeFirmware(root, 'app.bin', Buffer.alloc(1024));
    const h = harness(none, { ports: [rpPort('COM250')] });
    await call(h, 'pico_flash', { file, force: true, serial: SERIAL });
    expect(picotoolCalls(h, 'load')[0]).toEqual([
      'load',
      '-v',
      '-x',
      file,
      '-t',
      'bin',
      '--ser',
      SERIAL,
      '-f',
    ]);
  });

  it('holds the serial port of a forced board, and resumes the monitor on it', async () => {
    const file = await writeFirmware(root, 'app.bin', Buffer.alloc(1024));
    const h = harness(none, { ports: [rpPort('COM250')] });
    await h.sessions.open('COM250', { baud: 115_200 });
    const states: string[] = [];
    const run = h.runner.run.bind(h.runner);
    h.runner.run = (cmd, args, options) => {
      if (args[0] === 'load') states.push(...h.sessions.list().map((s) => s.state));
      return run(cmd, args, options);
    };
    const { envelope } = await call(h, 'pico_flash', { file, force: true, serial: SERIAL });
    expect(states).toEqual(['suspended']);
    expect(h.sessions.list()[0]?.state).toBe('open');
    expect(envelope.data?.suspendedSessions).toEqual([
      { sessionId: 'session-1', stateAfter: 'open' },
    ]);
    const schema = h.tools.get('pico_flash')?.config.outputSchema as z.ZodType<{
      data?: { suspendedSessions?: Array<{ sessionId: string; stateAfter: string }> };
    }>;
    expect(schema.parse(envelope).data?.suspendedSessions).toEqual([
      { sessionId: 'session-1', stateAfter: 'open' },
    ]);
  });

  it('never passes -f to the listing it uses to look at the board', async () => {
    const file = await writeFirmware(root, 'app.bin', Buffer.alloc(1024));
    const h = harness(rp2040);
    await call(h, 'pico_flash', { file, method: 'picotool', serial: SERIAL });
    expect(picotoolCalls(h, 'info')).toEqual([['info', '-d', '--ser', SERIAL]]);
  });

  it('refuses asking for picotool and a drive in the same call', async () => {
    const file = await writeFirmware(root, 'app.uf2', image(FAM.RP2040));
    const h = harness(rp2040);
    const { envelope } = await call(h, 'pico_flash', { file, method: 'picotool', volume: root });
    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
    expect(picotoolCalls(h, 'load')).toEqual([]);
  });

  it('calls several boards ambiguous', async () => {
    const file = await writeFirmware(root, 'app.bin', Buffer.alloc(1024));
    const h = harness({ stdout: picotoolFixture('info-device-multiple.stdout.txt') });
    const { envelope } = await call(h, 'pico_flash', { file, method: 'picotool', dryRun: true });
    expect(envelope.error?.code).toBe('PORT_AMBIGUOUS');
  });
});

describe('picotool loading only the first image of a UF2', () => {
  it('refuses a universal file on an RP2350, whose image is not the first', async () => {
    const file = await writeFirmware(root, 'blink.uf2', universalImage());
    const h = harness(rp2350);
    const { envelope } = await call(h, 'pico_flash', { file, method: 'picotool', serial: SERIAL });
    expect(envelope.error?.code).toBe('BOARD_MISMATCH');
    expect(envelope.error?.message).toContain('wrong image');
    expect(picotoolCalls(h, 'load')).toEqual([]);
  });

  it('allows it on an RP2040, whose image is first', async () => {
    const file = await writeFirmware(root, 'blink.uf2', universalImage());
    const h = harness(rp2040);
    const { envelope } = await call(h, 'pico_flash', { file, method: 'picotool', serial: SERIAL });
    expect(envelope.data?.executed).toBe(true);
  });

  it('refuses a multi-chip file when the board cannot be identified', async () => {
    const file = await writeFirmware(root, 'blink.uf2', universalImage());
    const h = harness(none, { ports: [rpPort('COM250', 'f00a')] });
    const { envelope } = await call(h, 'pico_flash', { file, force: true, serial: SERIAL });
    expect(envelope.error?.code).toBe('BOARD_MISMATCH');
    expect(envelope.error?.remediation?.join(' ')).toContain('BOOTSEL drive');
  });
});

describe('the family check', () => {
  it('refuses an RP2350 UF2 for an RP2040 seen by picotool', async () => {
    const file = await writeFirmware(root, 'app.uf2', rp2350Image());
    const h = harness(rp2040);
    const { envelope } = await call(h, 'pico_flash', { file, method: 'picotool', serial: SERIAL });
    expect(envelope.error?.code).toBe('BOARD_MISMATCH');
    expect(picotoolCalls(h, 'load')).toEqual([]);
  });

  it('identifies a forced board from the USB product id of its serial port', async () => {
    const file = await writeFirmware(root, 'app.uf2', rp2350Image());
    const h = harness(none, { ports: [rpPort('COM250', '000a')] });
    const { envelope } = await call(h, 'pico_flash', { file, force: true, serial: SERIAL });
    expect(envelope.error?.code).toBe('BOARD_MISMATCH');
  });

  it('refuses a UF2 for a chip picotool cannot flash', async () => {
    const file = await writeFirmware(root, 'app.uf2', image(FAM.NRF52840));
    const h = harness(rp2040);
    const { envelope } = await call(h, 'pico_flash', { file, method: 'picotool', serial: SERIAL });
    expect(envelope.error?.code).toBe('BOARD_MISMATCH');
    expect(envelope.error?.message).toContain('only flashes RP-series');
  });

  it('refuses a RISC-V ELF for an RP2040', async () => {
    const file = await writeFirmware(root, 'app.elf', elf(243, 0x10000000));
    const h = harness(rp2040);
    const { envelope } = await call(h, 'pico_flash', { file, method: 'picotool', serial: SERIAL });
    expect(envelope.error?.code).toBe('BOARD_MISMATCH');
  });

  it('refuses an STM32 ELF by where it links', async () => {
    const file = await writeFirmware(root, 'app.elf', elf(40, 0x08000000));
    const h = harness(rp2040);
    const { envelope } = await call(h, 'pico_flash', { file, method: 'picotool', serial: SERIAL });
    expect(envelope.error?.code).toBe('BOARD_MISMATCH');
    expect(envelope.error?.message).toContain('0x08000000');
  });

  it('says a .bin was not checked, because it cannot be', async () => {
    const file = await writeFirmware(root, 'app.bin', Buffer.alloc(1024));
    const { envelope } = await call(harness(rp2040), 'pico_flash', { file, dryRun: true });
    expect(String(envelope.data?.notes)).toContain('names no chip');
  });
});

describe('failures', () => {
  const load = async (reply: FakeReply) => {
    const file = await writeFirmware(root, 'app.bin', Buffer.alloc(1024));
    const h = createHarness({ root, picotoolPath, runner: runner(rp2040, reply) });
    return (await call(h, 'pico_flash', { file, method: 'picotool', serial: SERIAL })).envelope;
  };

  it('explains .elf without picotool, per OS, and says it is optional', async () => {
    const file = await writeFirmware(root, 'app.elf', elf(40, 0x10000000));
    const h = createHarness({ root });
    const { envelope } = await call(h, 'pico_flash', { file });
    expect(envelope.error?.code).toBe('TOOLCHAIN_NOT_FOUND');
    expect(envelope.error?.remediation?.[0]).toContain('optional');
  });

  it('reports no board with advice, and runs no load', async () => {
    const file = await writeFirmware(root, 'app.bin', Buffer.alloc(1024));
    const h = harness(none);
    const { envelope } = await call(h, 'pico_flash', { file, method: 'picotool', serial: SERIAL });
    expect(envelope.error?.code).toBe('TARGET_NOT_FOUND');
    expect(picotoolCalls(h, 'load')).toEqual([]);
  });

  it('treats a failed verify as a verify failure', async () => {
    const envelope = await load({
      code: 245,
      stdout: picotoolFixture('load-verify-failed.stdout.txt'),
    });
    expect(envelope.error?.code).toBe('VERIFY_FAILED');
  });

  it('treats an oversize image as a size problem', async () => {
    const envelope = await load({ code: 248, stdout: picotoolFixture('load-too-big.stdout.txt') });
    expect(envelope.error?.code).toBe('SIZE_OVERFLOW');
  });

  it('believes an ERROR line even with a zero exit', async () => {
    const envelope = await load({ code: 0, stdout: 'ERROR: something went wrong\n' });
    expect(envelope.ok).toBe(false);
  });

  it('does not call it confirmed unless picotool said the board rebooted', async () => {
    const envelope = await load({ stdout: 'Loading into Flash: done\n' });
    expect(envelope.data).toMatchObject({ executed: true, confirmed: false });
  });

  it('gives the monitor back when the load fails', async () => {
    const file = await writeFirmware(root, 'app.bin', Buffer.alloc(1024));
    const h = createHarness({
      root,
      picotoolPath,
      runner: runner(none, { code: 250, stdout: 'ERROR: boom\n' }),
      ports: [rpPort('COM250')],
    });
    await h.sessions.open('COM250', { baud: 115_200 });
    const { envelope } = await call(h, 'pico_flash', { file, force: true, serial: SERIAL });
    expect(envelope.ok).toBe(false);
    expect(h.sessions.list()[0]?.state).toBe('open');
    expect(h.coordinator.status()).toEqual([]);
  });
});
