/**
 * pico_flash through the drive, end to end through the registered tool.
 *
 * The drive is a temp folder holding a real-format `INFO_UF2.TXT`, and the copy is
 * the shipped code writing real bytes into it. What a board would do next, its
 * drive vanishing, is simulated by removing that file.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CopyHooks, Harness, HarnessOptions } from './helpers.js';
import {
  call,
  createHarness,
  errno,
  FAM,
  fakeVolume,
  image,
  NRF_INFO,
  pullVolume,
  RP2040_INFO,
  RP2350_INFO,
  rp2350Image,
  rpPort,
  tempDir,
  universalImage,
  writeFirmware,
} from './helpers.js';

let root: string;
let volume: string;

beforeEach(async () => {
  root = await tempDir('embedded-mcp-pico-');
  volume = await fakeVolume(root, 'RPI-RP2', RP2040_INFO);
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

const written = (dir = volume) => path.join(dir, 'NEW.UF2');
const exists = (p: string) =>
  fs.access(p).then(
    () => true,
    () => false,
  );

function harness(options: Partial<HarnessOptions> & { copy?: CopyHooks } = {}): Harness {
  return createHarness({ root, mounts: [volume], ...options });
}

/** A board that takes the image: its drive goes away as the write is flushed. */
const bootsAtFlush = (dir = volume): CopyHooks => ({ onSync: () => pullVolume(dir) });

describe('a good flash', () => {
  it('copies through the real path, confirms by the drive leaving, and says which path', async () => {
    const data = image(FAM.RP2040, 40);
    const file = await writeFirmware(root, 'app.uf2', data);
    const h = harness({ copy: bootsAtFlush() });

    const { envelope, summary } = await call(h, 'pico_flash', { file, volume });

    expect(envelope.data).toMatchObject({
      executed: true,
      method: 'volume',
      confirmed: true,
      evidence: 'volume-gone',
      copyEnded: 'clean',
      bytesWritten: data.length,
      target: { volume, chip: 'RP2040', board: 'RPI-RP2' },
    });
    expect(await fs.readFile(written())).toEqual(data);
    expect(summary).toContain('copying to its UF2 drive');
    expect(summary).toContain('Confirmed by: volume-gone');
  });

  it('flashes the RP2350 layout onto an RP2350 drive', async () => {
    const rp2350 = await fakeVolume(root, 'RP2350', RP2350_INFO);
    const file = await writeFirmware(root, 'app.uf2', rp2350Image());
    const h = harness({ mounts: [rp2350], copy: bootsAtFlush(rp2350) });
    const { envelope } = await call(h, 'pico_flash', { file, volume: rp2350 });
    expect(envelope.data?.confirmed).toBe(true);
    expect(envelope.data?.target).toMatchObject({ chip: 'RP2350' });
  });

  it('flashes a universal file, noting which image applies', async () => {
    const file = await writeFirmware(root, 'blink.uf2', universalImage());
    const h = harness({ copy: bootsAtFlush() });
    const { envelope } = await call(h, 'pico_flash', { file, volume });
    expect(envelope.data?.matchedFamilies).toEqual(['Raspberry Pi RP2040 (0xe48bff56)']);
    expect(String(envelope.data?.notes)).toContain('multi-chip');
  });

  it('reports the serial port the board comes back on', async () => {
    const file = await writeFirmware(root, 'app.uf2', image(FAM.RP2040));
    const h = harness({
      copy: {
        onSync: async () => {
          await pullVolume(volume);
          h.enumerator.ports = [rpPort('COM250')];
        },
      },
    });
    const { envelope, summary } = await call(h, 'pico_flash', { file, volume });
    expect(envelope.data?.newPort).toBe('COM250');
    expect(summary).toContain('came back on COM250');
  });

  it('works for another UF2 bootloader when the family matches', async () => {
    const nrf = await fakeVolume(root, 'FTHR840BOOT', NRF_INFO);
    const file = await writeFirmware(root, 'app.uf2', image(FAM.NRF52840));
    const h = harness({ mounts: [nrf], copy: bootsAtFlush(nrf) });
    const { envelope } = await call(h, 'pico_flash', { file, volume: nrf });
    expect(envelope.data).toMatchObject({ confirmed: true, target: { chip: 'nRF52840' } });
  });
});

describe('the board rebooting as the copy ends', () => {
  it('turns EIO at the end into a confirmed success when the drive has left', async () => {
    const file = await writeFirmware(root, 'app.uf2', image(FAM.RP2040));
    const h = harness({ copy: { onSync: () => pullVolume(volume), syncError: errno('EIO') } });
    const { envelope, summary } = await call(h, 'pico_flash', { file, volume });
    expect(envelope.ok).toBe(true);
    expect(envelope.data).toMatchObject({ confirmed: true, copyEnded: 'interrupted' });
    expect(summary).toContain('drive vanished as the copy ended');
  });

  it('reports EIO as a failure when the drive stayed, because that one was real', async () => {
    const file = await writeFirmware(root, 'app.uf2', image(FAM.RP2040));
    const h = harness({ copy: { syncError: errno('EIO') } });
    const { envelope } = await call(h, 'pico_flash', { file, volume });
    expect(envelope.error?.code).toBe('FLASH_FAILED');
    expect(envelope.error?.message).toContain('did not reboot');
  });

  it('forgives a write failing past the reboot point of the attached chip', async () => {
    const rp2350 = await fakeVolume(root, 'RP2350', RP2350_INFO);
    const file = await writeFirmware(root, 'blink.uf2', universalImage());
    const h = harness({
      mounts: [rp2350],
      copy: { failWriteAfter: { bytes: 6 * 512, error: errno('ENODEV') } },
      onSleep: () => pullVolume(rp2350),
    });
    const { envelope } = await call(h, 'pico_flash', { file, volume: rp2350 });
    expect(envelope.data).toMatchObject({ confirmed: true, copyEnded: 'interrupted' });
  });

  it('does not forgive the same failure on the chip whose image was not finished', async () => {
    const file = await writeFirmware(root, 'blink.uf2', universalImage());
    const h = harness({
      copy: { failWriteAfter: { bytes: 6 * 512, error: errno('ENODEV') } },
      onSleep: () => pullVolume(volume),
    });
    const { envelope } = await call(h, 'pico_flash', { file, volume });
    expect(envelope.error?.code).toBe('FLASH_FAILED');
  });
});

describe('a copy with no proof', () => {
  it('never reports success when the drive just stays there', async () => {
    const file = await writeFirmware(root, 'app.uf2', image(FAM.RP2040));
    const h = harness();
    const { envelope, summary } = await call(h, 'pico_flash', { file, volume });
    expect(envelope.data).toMatchObject({ executed: true, confirmed: false, copyEnded: 'clean' });
    expect(summary).toContain('NOT confirmed');
    expect(summary).not.toMatch(/^Flashed/);
    expect(String(envelope.data?.warnings)).toContain('still attached');
  });

  it('gives a slow board the full wait before giving up', async () => {
    const file = await writeFirmware(root, 'app.uf2', image(FAM.RP2040));
    const h = harness();
    await call(h, 'pico_flash', { file, volume });
    expect(h.clock.slept).toBeGreaterThanOrEqual(10_000);
  });
});

describe('refusals, none of which may write anything', () => {
  it('refuses an RP2350 image for an RP2040 drive', async () => {
    const file = await writeFirmware(root, 'app.uf2', rp2350Image());
    const h = harness();
    const { envelope } = await call(h, 'pico_flash', { file, volume });
    expect(envelope.error?.code).toBe('BOARD_MISMATCH');
    expect(envelope.error?.message).toContain('RP2350');
    expect(await exists(written())).toBe(false);
    expect(h.coordinator.status()).toEqual([]);
  });

  it('shows the same refusal in a dry run, before anyone commits', async () => {
    const file = await writeFirmware(root, 'app.uf2', rp2350Image());
    const { envelope } = await call(harness(), 'pico_flash', { file, volume, dryRun: true });
    expect(envelope.error?.code).toBe('BOARD_MISMATCH');
  });

  it('names the board when an nRF52840 file meets a SAMD21 drive', async () => {
    const samd = await fakeVolume(
      root,
      'ZEROBOOT',
      'UF2 Bootloader v1.1.3 SFA\nModel: Arduino Zero\nBoard-ID: SAMD21G18A-Zero-v0\n',
    );
    const file = await writeFirmware(root, 'app.uf2', image(FAM.NRF52840));
    const { envelope } = await call(harness({ mounts: [samd] }), 'pico_flash', {
      file,
      volume: samd,
    });
    expect(envelope.error?.message).toContain('SAMD21');
    expect(envelope.error?.message).toContain('NRF52840');
    expect(await exists(written(samd))).toBe(false);
  });

  it('refuses a truncated file before looking at any device', async () => {
    const file = await writeFirmware(root, 'cut.uf2', image(FAM.RP2040, 4).subarray(0, 1024));
    const { envelope } = await call(harness(), 'pico_flash', { file, volume });
    expect(envelope.error?.code).toBe('ARTIFACT_INVALID');
    expect(envelope.error?.hint).toContain('2 of 4');
  });

  it('refuses a real run that does not name its target, even with one drive attached', async () => {
    const file = await writeFirmware(root, 'app.uf2', image(FAM.RP2040));
    const h = harness();
    const { envelope } = await call(h, 'pico_flash', { file });
    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
    expect(envelope.error?.remediation?.join(' ')).toContain(volume);
    expect(await exists(written())).toBe(false);
  });

  it('refuses a `volume` that is not a discovered drive, so it cannot write anywhere', async () => {
    const elsewhere = path.join(root, 'documents');
    await fs.mkdir(elsewhere);
    const file = await writeFirmware(root, 'app.uf2', image(FAM.RP2040));
    const { envelope } = await call(harness(), 'pico_flash', { file, volume: elsewhere });
    expect(envelope.error?.code).toBe('TARGET_NOT_FOUND');
    expect(await exists(written(elsewhere))).toBe(false);
  });

  it('refuses a file outside the project roots', async () => {
    const outside = await tempDir('embedded-mcp-outside-');
    const file = await writeFirmware(outside, 'app.uf2', image(FAM.RP2040));
    const { envelope } = await call(harness(), 'pico_flash', { file, volume });
    expect(envelope.error?.code).toBe('PATH_NOT_ALLOWED');
    await fs.rm(outside, { recursive: true, force: true });
  });

  it('refuses to copy an .elf to a drive, which would be ignored', async () => {
    const file = await writeFirmware(root, 'app.elf', Buffer.from('ELF'));
    const { envelope } = await call(harness(), 'pico_flash', { file, volume, method: 'volume' });
    expect(envelope.error?.code).toBe('ARTIFACT_INVALID');
  });

  it('refuses `force` on the drive path', async () => {
    const file = await writeFirmware(root, 'app.uf2', image(FAM.RP2040));
    const { envelope } = await call(harness(), 'pico_flash', { file, volume, force: true });
    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
  });

  it('explains what to do when nothing is attached', async () => {
    const file = await writeFirmware(root, 'app.uf2', image(FAM.RP2040));
    const { envelope } = await call(harness({ mounts: [] }), 'pico_flash', { file });
    expect(envelope.error?.code).toBe('TARGET_NOT_FOUND');
    expect(envelope.error?.remediation?.join(' ')).toContain('Hold BOOTSEL');
  });
});

describe('a board that does not identify itself', () => {
  const blank = 'UF2 Bootloader v1\nBoard-ID: MADEUP123\n';

  it('needs `family`, and proceeds with it', async () => {
    const unknown = await fakeVolume(root, 'BOOT', blank);
    const file = await writeFirmware(root, 'app.uf2', image(FAM.NRF52840));
    const h = harness({ mounts: [unknown], copy: bootsAtFlush(unknown) });
    const first = await call(h, 'pico_flash', { file, volume: unknown });
    expect(first.envelope.error?.code).toBe('BOARD_MISMATCH');
    const second = await call(h, 'pico_flash', { file, volume: unknown, family: 'NRF52840' });
    expect(second.envelope.data?.confirmed).toBe(true);
  });
});

describe('dry run', () => {
  it('shows the plan and the destination, writes nothing and takes no lease', async () => {
    const file = await writeFirmware(root, 'app.uf2', image(FAM.RP2040));
    const h = harness();
    const acquire = h.coordinator.acquire.bind(h.coordinator);
    let leases = 0;
    h.ctx.ports.acquire = (...args) => {
      leases++;
      return acquire(...args);
    };
    const { envelope, summary } = await call(h, 'pico_flash', { file, dryRun: true });
    expect(envelope.data).toMatchObject({
      executed: false,
      method: 'volume',
      destination: written(),
    });
    expect(summary).toContain('Dry run');
    expect(leases).toBe(0);
    expect(await exists(written())).toBe(false);
  });

  it('still answers with nothing attached', async () => {
    const file = await writeFirmware(root, 'app.uf2', image(FAM.RP2040));
    const { envelope } = await call(harness({ mounts: [] }), 'pico_flash', { file, dryRun: true });
    expect(envelope.ok).toBe(true);
    expect(String(envelope.data?.notes)).toContain('not checked against a board');
  });

  it('calls several drives ambiguous and lists them', async () => {
    const second = await fakeVolume(root, 'RP2350', RP2350_INFO);
    const file = await writeFirmware(root, 'app.uf2', image(FAM.RP2040));
    const { envelope } = await call(harness({ mounts: [volume, second] }), 'pico_flash', {
      file,
      dryRun: true,
    });
    expect(envelope.error?.code).toBe('PORT_AMBIGUOUS');
    expect(envelope.error?.remediation?.join(' ')).toContain(second);
  });
});

describe('the lease', () => {
  it('holds a flash lease on the drive during the copy and lets it go', async () => {
    const file = await writeFirmware(root, 'app.uf2', image(FAM.RP2040));
    const held: string[] = [];
    const h = harness({
      copy: {
        onSync: async () => {
          held.push(...h.coordinator.status().map((s) => `${s.key}:${s.holder?.purpose}`));
          await pullVolume(volume);
        },
      },
    });
    await call(h, 'pico_flash', { file, volume });
    expect(held).toEqual([`uf2:${volume.toLowerCase()}:flash`]);
    expect(h.coordinator.status()).toEqual([]);
  });

  it('lets go of it when the flash fails', async () => {
    const file = await writeFirmware(root, 'app.uf2', image(FAM.RP2040));
    const h = harness({ copy: { syncError: errno('EIO') } });
    await call(h, 'pico_flash', { file, volume });
    expect(h.coordinator.status()).toEqual([]);
  });
});
