/**
 * A chip on its own USB-Serial-JTAG (ESP32-C3, VID 303a) can fail every stub
 * upload with "No serial data received" while the ROM loader works. The tools
 * retry once with `--no-stub --before usb-reset` on such ports, and only there.
 * The failure text is test/fixtures/esptool/4.6.0/darwin (synthetic, see its README).
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { classifyEsptoolFailure } from '../../../../src/adapters/espidf/parse-esptool.js';
import { FakeProcessRunner } from '../../../helpers/fake-runner.js';
import { call, fakeEnumerator } from './helpers.js';
import type { ToolWorld } from './tool-harness.js';
import { createWorld, destroyWorld, setupTools } from './tool-harness.js';

const SYMPTOM = readFileSync(
  new URL('../../../fixtures/esptool/4.6.0/darwin/stub-no-serial-data.stdout.txt', import.meta.url),
  'utf8',
);
const OK = 'Chip is ESP32-C3 (revision v0.4)\nDetected flash size: 4MB\nHash of data verified.\n';

const C3 = { path: 'COM9', vendorId: '303a', productId: '1001' };
const BRIDGE = { path: 'COM7', vendorId: '10c4', productId: 'ea60' };
const FAIL = { code: 2, stdout: SYMPTOM };

let w: ToolWorld;
let esptool: string;
let image: string;

beforeAll(async () => {
  w = await createWorld('espidf-romretry-');
  esptool = w.esptool;
  image = path.join(w.build, 'hello_world.bin');
});
afterAll(async () => {
  await destroyWorld(w);
});

/** The first attempt (`default_reset`) fails; one that uses `usb_reset` succeeds. */
function setup(port: typeof C3, first: { code: number; stdout: string } = FAIL) {
  const runner = new FakeProcessRunner();
  for (const prefix of [
    ['--port', port.path],
    ['--port', port.path, '--baud', '460800'],
  ]) {
    runner.on(esptool, [...prefix, '--before', 'default_reset']).reply(first);
    runner.on(esptool, [...prefix, '--before', 'usb_reset']).reply({ stdout: OK });
  }
  return setupTools(w, { runner, esptoolVersion: '4.12.0', enumerator: fakeEnumerator([port]) });
}

const runs = (h: ReturnType<typeof setup>) =>
  h.runner.calls.filter((c) => c.command === esptool && c.args.includes('--port'));

describe('noStub input', () => {
  it.each([['esp_chip_info', {}, 'flash_id']])(
    '%s puts --no-stub ahead of the subcommand when asked',
    async (name, extra, subcommand) => {
      const h = setup(BRIDGE, { code: 0, stdout: OK });
      await call(h, name, { port: 'COM7', noStub: true, ...extra });
      const argv = runs(h)[0]?.args ?? [];
      expect(argv.at(-1)).toBe(subcommand);
      expect(argv.indexOf('--no-stub')).toBeGreaterThan(-1);
      expect(argv.indexOf('--no-stub')).toBeLessThan(argv.length - 1);
    },
  );

  it('esp_flash passes --no-stub for raw images', async () => {
    const h = setup(BRIDGE);
    const { envelope } = await call(h, 'esp_flash', {
      images: [{ offset: '0x10000', path: image }],
      port: 'COM7',
      noStub: true,
      dryRun: true,
    });
    expect(envelope.data?.args).toContain('--no-stub');
  });
});

describe('the automatic ROM-loader retry', () => {
  it('esp_chip_info retries once with --no-stub --before usb_reset and says so', async () => {
    const h = setup(C3);
    const { envelope, summary } = await call(h, 'esp_chip_info', { port: 'COM9' });
    expect(envelope.ok).toBe(true);
    const [first, second, ...rest] = runs(h);
    expect(rest).toEqual([]);
    expect(first?.args).not.toContain('--no-stub');
    expect(second?.args).toEqual([
      '--port',
      'COM9',
      '--before',
      'usb_reset',
      '--after',
      'hard_reset',
      '--no-stub',
      'flash_id',
    ]);
    expect(summary).toContain('ROM loader');
    expect(summary).toContain('--no-stub --before usb-reset');
    expect(envelope.data?.command).toContain('--no-stub');
  });

  it('esp_erase_flash never retries on the ROM loader, which cannot erase, and says what works', async () => {
    const h = setup(C3);
    const { envelope, summary } = await call(h, 'esp_erase_flash', {
      port: 'COM9',
      confirm: true,
    });
    expect(envelope.error?.code).toBe('TOOL_FAILED');
    expect(envelope.error?.message).toContain('ROM loader has no erase command');
    expect(runs(h)).toHaveLength(1);
    expect(runs(h)[0]?.args).not.toContain('--no-stub');
    const steps = envelope.error?.remediation?.join('\n') ?? '';
    expect(steps).toContain('esp_flash with images');
    expect(steps).toContain('hold BOOT');
    expect(summary).toContain('Nothing was erased');
  });

  it('esp_erase_flash refuses noStub: true up front, even as a dry run, without a subprocess', async () => {
    const h = setup(C3);
    for (const extra of [{ confirm: true }, { dryRun: true }]) {
      const { envelope } = await call(h, 'esp_erase_flash', {
        port: 'COM9',
        noStub: true,
        ...extra,
      });
      expect(envelope.error?.code).toBe('TOOL_FAILED');
      expect(envelope.error?.message).toContain('noStub was set');
    }
    expect(runs(h)).toHaveLength(0);
  });

  it("recognises esptool's own 'ROM does not support function erase_flash'", async () => {
    const out = readFileSync(
      new URL(
        '../../../fixtures/esptool/4.6.0/darwin/erase-flash-rom-unsupported.stdout.txt',
        import.meta.url,
      ),
      'utf8',
    );
    const error = classifyEsptoolFailure(out, {
      port: 'COM7',
      operation: 'erase',
      exitCode: 2,
      display: 'esptool',
    });
    expect(error.message).toContain('Cannot erase the flash on COM7');
    expect(error.details).toMatchObject({ reason: 'esptool' });
  });

  it('esp_flash retries a raw-image write and keeps baud and images', async () => {
    const h = setup(C3);
    const { envelope, summary } = await call(h, 'esp_flash', {
      images: [{ offset: '0x10000', path: image }],
      port: 'COM9',
      confirm: true,
    });
    expect(envelope.ok).toBe(true);
    const second = runs(h)[1]?.args ?? [];
    expect(second).toEqual(expect.arrayContaining(['--no-stub', 'usb_reset', '--baud', '460800']));
    expect(second.slice(-2)).toEqual(['0x10000', image]);
    expect(summary).toContain('ROM loader');
    expect(envelope.data?.noStub).toBe(true);
  });

  it('esp_flash says the ROM loader was used when noStub was asked for', async () => {
    const h = setup(BRIDGE, { code: 0, stdout: OK });
    const { summary } = await call(h, 'esp_flash', {
      images: [{ offset: '0x10000', path: image }],
      port: 'COM7',
      noStub: true,
      confirm: true,
    });
    expect(summary).toContain('ROM loader was used (--no-stub)');
  });

  it('does not retry on a USB bridge, where the stub is not the problem', async () => {
    const h = setup(BRIDGE);
    const { envelope } = await call(h, 'esp_chip_info', { port: 'COM7' });
    expect(envelope.error?.code).toBe('TARGET_NOT_FOUND');
    expect(runs(h)).toHaveLength(1);
  });

  it.each([[{ noStub: true }], [{ before: 'no-reset' }]])(
    'does not override a choice the caller made: %j',
    async (extra) => {
      const h = setup(C3);
      h.runner.on(esptool, ['--port', 'COM9']).reply(FAIL);
      await call(h, 'esp_chip_info', { port: 'COM9', ...extra });
      expect(runs(h)).toHaveLength(1);
    },
  );

  it('does not retry an unrelated failure', async () => {
    const h = setup(C3, {
      code: 2,
      stdout: 'A fatal error occurred: Wrong boot mode detected (0x1)!\n',
    });
    const { envelope } = await call(h, 'esp_chip_info', { port: 'COM9' });
    expect(envelope.error?.code).toBe('BOOT_MODE');
    expect(runs(h)).toHaveLength(1);
  });

  it('does not retry when a chip without USB-Serial/JTAG is named', async () => {
    const h = setup(C3);
    await call(h, 'esp_chip_info', { port: 'COM9', chip: 'esp32s2' });
    expect(runs(h)).toHaveLength(1);
  });

  it('gives up after one retry and does not suggest noStub again', async () => {
    const runner = new FakeProcessRunner().on(esptool, ['--port']).reply(FAIL);
    const h = setupTools(w, {
      runner,
      esptoolVersion: '4.12.0',
      enumerator: fakeEnumerator([C3]),
    });
    const { envelope } = await call(h, 'esp_chip_info', { port: 'COM9' });
    expect(runs(h)).toHaveLength(2);
    expect(envelope.error?.code).toBe('TARGET_NOT_FOUND');
    expect(envelope.error?.details).toMatchObject({ romLoaderRetry: true });
    expect(envelope.error?.remediation?.join('\n')).not.toContain('noStub');
  });
});

describe('TARGET_NOT_FOUND remediation', () => {
  const ctx = {
    port: '/dev/cu.usbmodem1101',
    operation: 'chip-info',
    exitCode: 2,
    display: 'esptool',
  } as const;

  it('puts noStub: true ahead of the BOOT button on a native-USB port', () => {
    const steps = classifyEsptoolFailure(SYMPTOM, { ...ctx, nativeUsb: true }).remediation ?? [];
    const noStub = steps.findIndex((s) => s.includes('noStub: true'));
    const boot = steps.findIndex((s) => s.includes('Hold the BOOT'));
    expect(noStub).toBe(0);
    expect(boot).toBeGreaterThan(noStub);
  });

  it('leaves bridge ports without the noStub advice', () => {
    const steps = classifyEsptoolFailure(SYMPTOM, ctx).remediation ?? [];
    expect(steps.join('\n')).not.toContain('noStub');
  });
});
