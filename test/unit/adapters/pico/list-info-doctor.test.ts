/**
 * The read-only surface: pico_list, pico_info, the doctor, and the adapter contract.
 *
 * The rule under test is that an absent or broken picotool is a line in a result and
 * never a reason the drive scan does not answer.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { picoAdapter } from '../../../../src/adapters/pico/index.js';
import type { DiscoveryReport } from '../../../../src/adapters/types.js';
import { EmbeddedError } from '../../../../src/core/errors.js';
import { buildOsInfo } from '../../../../src/core/os/platform.js';
import { FakeProcessRunner } from '../../../helpers/fake-runner.js';
import type { Harness, HarnessOptions } from './helpers.js';
import {
  call,
  createHarness,
  FAM,
  fakeVolume,
  image,
  picotoolCalls,
  picotoolFixture,
  RP2040_INFO,
  RP2350_INFO,
  rp2350Image,
  rpPort,
  stubPicotool,
  tempDir,
  universalImage,
  writeFirmware,
} from './helpers.js';

let root: string;
let picotoolPath: string;

beforeEach(async () => {
  root = await tempDir('embedded-mcp-pico-list-');
  picotoolPath = await stubPicotool(root);
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

function runnerWith(info: { code?: number; stdout: string }) {
  return new FakeProcessRunner()
    .on('picotool', ['version'])
    .reply({ stdout: picotoolFixture('version.stdout.txt') })
    .on('picotool', ['info'])
    .reply(info);
}

const noDevice = { code: 249, stdout: picotoolFixture('info-no-device.stdout.txt') };

function harness(options: Partial<HarnessOptions> = {}): Harness {
  return createHarness({ root, ...options });
}

describe('pico_list', () => {
  it('finds a drive with picotool absent, and says picotool is optional', async () => {
    const volume = await fakeVolume(root, 'RPI-RP2', RP2040_INFO);
    const { envelope, summary } = await call(harness({ mounts: [volume] }), 'pico_list');
    expect(envelope.data?.volumes).toMatchObject([
      { path: volume, chip: 'RP2040', boardId: 'RPI-RP2', bootloaderVersion: '3.0' },
    ]);
    expect(envelope.data?.picotool).toEqual({ found: false });
    expect(summary).toContain('optional');
  });

  it('treats an empty desk as a normal answer', async () => {
    const { envelope, summary } = await call(harness(), 'pico_list');
    expect(envelope.ok).toBe(true);
    expect(summary).toContain('Hold BOOTSEL');
  });

  it('does not report picotool finding nothing as a failure', async () => {
    const { envelope } = await call(
      harness({ picotoolPath, runner: runnerWith(noDevice) }),
      'pico_list',
    );
    expect(envelope.ok).toBe(true);
    expect(envelope.data?.notes).toEqual([]);
  });

  it('lists what picotool sees without ever asking it to reset anything', async () => {
    const h = harness({
      picotoolPath,
      runner: runnerWith({ stdout: picotoolFixture('info-device-multiple.stdout.txt') }),
    });
    const { envelope } = await call(h, 'pico_list');
    expect(envelope.data?.picotoolDevices).toEqual([
      { chip: 'RP2040', bus: 1, address: 7 },
      { chip: 'RP2350', bus: 1, address: 9 },
    ]);
    expect(picotoolCalls(h, 'info').flat()).not.toContain('-f');
  });

  it('reports boards picotool can see and cannot reach', async () => {
    const h = harness({
      picotoolPath,
      runner: runnerWith({ code: 249, stdout: picotoolFixture('info-blocked.stdout.txt') }),
    });
    const { envelope, summary } = await call(h, 'pico_list');
    expect(envelope.data?.blockedDevices).toEqual([
      { chip: 'RP2040', bus: 1, address: 7, reason: 'bootsel-no-access' },
      { chip: 'RP2350', bus: 1, address: 9, reason: 'stdio-running' },
    ]);
    expect(summary).toContain('picotool has no access');
  });

  it('keeps the drive answer when picotool itself breaks', async () => {
    const volume = await fakeVolume(root, 'RPI-RP2', RP2040_INFO);
    const h = harness({
      mounts: [volume],
      picotoolPath,
      runner: runnerWith({ code: 250, stdout: 'ERROR: Failed to initialise libUSB\n' }),
    });
    const { envelope } = await call(h, 'pico_list');
    expect(envelope.data?.volumes).toHaveLength(1);
    expect(String(envelope.data?.notes)).toContain('libUSB');
  });

  it('keeps the drive answer when picotool hangs until it times out', async () => {
    const volume = await fakeVolume(root, 'RPI-RP2', RP2040_INFO);
    const runner = new FakeProcessRunner()
      .on('picotool', ['version'])
      .reply({ stdout: picotoolFixture('version.stdout.txt') })
      .on('picotool', ['info'])
      .reply({ throws: new EmbeddedError('TIMEOUT', 'picotool timed out') });
    const { envelope } = await call(
      harness({ mounts: [volume], picotoolPath, runner }),
      'pico_list',
    );
    expect(envelope.ok).toBe(true);
    expect(envelope.data?.volumes).toHaveLength(1);
    expect(String(envelope.data?.notes)).toContain('did not finish');
  });

  it('lists a running board, and leaves out a Debug Probe that also has a port', async () => {
    const h = harness({
      ports: [rpPort('COM250', '0009'), rpPort('COM251', '000c')],
    });
    const { envelope } = await call(h, 'pico_list');
    expect(envelope.data?.runningBoards).toEqual([
      {
        port: 'COM250',
        chip: 'RP2350',
        serialNumber: 'E660C0D1C7A1B22A',
        usbId: '2e8a:0009',
      },
    ]);
  });

  it('never opens a serial port', async () => {
    const h = harness({ ports: [rpPort('COM250')] });
    await call(h, 'pico_list');
    expect(h.backend.attempts).toEqual([]);
  });
});

describe('pico_info on a file', () => {
  it('names the chips and images in a universal UF2', async () => {
    const file = await writeFirmware(root, 'blink.uf2', universalImage());
    const { envelope, summary } = await call(harness(), 'pico_info', { file });
    const info = envelope.data?.file as { uf2: { valid: boolean; images: unknown[] } };
    expect(info.uf2.valid).toBe(true);
    expect(info.uf2.images).toHaveLength(2);
    expect(summary).toContain('Raspberry Pi RP2040');
    expect(summary).toContain('complete and well formed');
  });

  it('shows the skipped block of an RP2350 file as skipped', async () => {
    const file = await writeFirmware(root, 'app.uf2', rp2350Image());
    const { envelope } = await call(harness(), 'pico_info', { file });
    const file2 = envelope.data?.file as { uf2: { images: Array<{ skipped: boolean }> } };
    expect(file2.uf2.images.map((i) => i.skipped)).toEqual([true, false]);
  });

  it('diagnoses a broken UF2 as a result, not an error', async () => {
    const file = await writeFirmware(root, 'cut.uf2', image(FAM.RP2040, 4).subarray(0, 512));
    const { envelope, summary } = await call(harness(), 'pico_info', { file });
    expect(envelope.ok).toBe(true);
    expect(summary).toContain('1 of 4');
  });

  it('reads an ELF header', async () => {
    const b = Buffer.alloc(84);
    b.writeUInt32BE(0x7f454c46, 0);
    b[4] = 1;
    b[5] = 1;
    b.writeUInt16LE(243, 18);
    b.writeUInt32LE(0x10000100, 24);
    b.writeUInt32LE(52, 28);
    b.writeUInt16LE(32, 42);
    b.writeUInt16LE(1, 44);
    b.writeUInt32LE(1, 52);
    b.writeUInt32LE(0x10000000, 64);
    b.writeUInt32LE(2048, 68);
    const file = await writeFirmware(root, 'app.elf', b);
    const { envelope } = await call(harness(), 'pico_info', { file });
    expect(envelope.data?.file).toMatchObject({
      format: 'elf',
      elf: { architecture: 'riscv', loadBytes: 2048, rpAddresses: true, entry: '0x10000100' },
    });
  });

  it('refuses a file outside the project roots', async () => {
    const outside = await tempDir('embedded-mcp-outside-');
    const file = await writeFirmware(outside, 'a.uf2', image(FAM.RP2040));
    const { envelope } = await call(harness(), 'pico_info', { file });
    expect(envelope.error?.code).toBe('PATH_NOT_ALLOWED');
    await fs.rm(outside, { recursive: true, force: true });
  });

  it('refuses a file type it does not know', async () => {
    const file = await writeFirmware(root, 'notes.txt', Buffer.from('hello'));
    const { envelope } = await call(harness(), 'pico_info', { file });
    expect(envelope.error?.code).toBe('ARTIFACT_INVALID');
  });
});

describe('pico_info on a board', () => {
  it('reads a drive for board id and bootloader version', async () => {
    const volume = await fakeVolume(root, 'RP2350', RP2350_INFO);
    const { envelope, summary } = await call(harness({ mounts: [volume] }), 'pico_info', {
      volume,
    });
    expect(envelope.data?.volumes).toMatchObject([{ boardId: 'RP2350', bootloaderVersion: '1.1' }]);
    expect(summary).toContain('bootloader 1.1');
  });

  it('reports what picotool reads, without a flag that could reset the board', async () => {
    const h = harness({
      picotoolPath,
      runner: runnerWith({ stdout: picotoolFixture('info-all-readme.stdout.txt') }),
    });
    const { summary } = await call(h, 'pico_info');
    expect(picotoolCalls(h, 'info')).toEqual([['info', '-a']]);
    expect(summary).toContain('hello_world');
    expect(summary).toContain('2048K');
  });

  it('explains how to attach a board when nothing is there', async () => {
    const { envelope } = await call(harness(), 'pico_info');
    expect(envelope.error?.code).toBe('TARGET_NOT_FOUND');
  });
});

describe('the adapter', () => {
  it('registers exactly the four tools, at the agreed tiers', () => {
    const h = harness();
    expect([...h.tools.keys()].sort()).toEqual([
      'pico_flash',
      'pico_info',
      'pico_list',
      'pico_reboot',
    ]);
    const hint = (name: string) => h.tools.get(name)?.config.annotations?.destructiveHint;
    expect(hint('pico_list')).toBe(false);
    expect(hint('pico_info')).toBe(false);
    expect(hint('pico_flash')).toBe(true);
    expect(hint('pico_reboot')).toBe(true);
  });

  it('claims its own prefix and id', () => {
    expect(picoAdapter.id).toBe('pico');
    expect(picoAdapter.toolPrefixes).toEqual(['pico_']);
    expect(picoAdapter.toolSpecs.map((s) => s.id)).toEqual(['picotool']);
  });

  it('reports picotool as optional, never as something missing', async () => {
    const h = harness();
    const report: DiscoveryReport = await picoAdapter.discover(h.ctx);
    expect(report.missing).toEqual([]);
    expect(report.notes[0]).toContain('optional');
  });
});

describe('the doctor', () => {
  const doctor = (h: Harness) => picoAdapter.doctor(h.ctx);
  const check = async (h: Harness, id: string) => (await doctor(h)).checks.find((c) => c.id === id);

  it('is degraded rather than unusable with no picotool and no board', async () => {
    const report = await doctor(harness());
    expect(report.scope).toBe('pico');
    expect(report.status).toBe('degraded');
  });

  it('says picotool is optional and gives install steps for this OS', async () => {
    const found = await check(harness(), 'pico-picotool');
    expect(found?.status).toBe('warn');
    expect(found?.summary).toContain('.uf2 files still flash');
    expect(found?.remediation?.[0]).toContain('optional');
  });

  it('warns when picotool can see a board it cannot open', async () => {
    const h = harness({
      picotoolPath,
      runner: runnerWith({ code: 249, stdout: picotoolFixture('info-blocked.stdout.txt') }),
    });
    expect((await check(h, 'pico-picotool-access'))?.status).toBe('warn');
  });

  it('reports the drive it found', async () => {
    const volume = await fakeVolume(root, 'RPI-RP2', RP2040_INFO);
    const found = await check(harness({ mounts: [volume] }), 'pico-volumes');
    expect(found).toMatchObject({ status: 'ok' });
    expect(found?.summary).toContain(path.basename(volume));
  });

  it('warns that nothing can be flashed with no project roots', async () => {
    const found = await check(harness({ projectRoots: [] }), 'pico-roots');
    expect(found?.status).toBe('warn');
  });
});

describe('install advice', () => {
  const steps = async (platform: 'win32' | 'darwin' | 'linux') => {
    const { installSteps } = await import('../../../../src/adapters/pico/runtime.js');
    return installSteps({ ...harness().ctx, os: buildOsInfo(platform) }).join('\n');
  };

  it('on Windows, names Zadig for the RP2040 and says the RP2350 does not need it', async () => {
    const text = await steps('win32');
    expect(text).toContain('Zadig');
    expect(text).toContain('RP2 Boot (Interface 1)');
    expect(text).toContain('An RP2350 does not');
  });

  it('on macOS, names Homebrew', async () => {
    expect(await steps('darwin')).toContain('brew install picotool');
  });

  it('on Linux, names the udev rules', async () => {
    const text = await steps('linux');
    expect(text).toContain('packaging/linux');
    expect(text).toContain('60-picotool.rules');
  });
});
