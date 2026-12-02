/**
 * The whole Espressif family through the shipped tool handlers: which chips
 * ESP-IDF will build for, flashing binaries it did not build, and boards that
 * change port when they reset.
 *
 * esptool is always the fake runner here. No test in this file can reach a port.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { findMovedPort, runOnDevice } from '../../../../src/adapters/espidf/device.js';
import type { PortEntry } from '../../../../src/core/serial/enumerator.js';
import { makeDirLink } from '../../../helpers/dir-link.js';
import { FakeProcessRunner } from '../../../helpers/fake-runner.js';
import { call, callsTo, fakeEnumerator, idfFixture, makeBuild, makeProject } from './helpers.js';
import type { ToolWorld } from './tool-harness.js';
import { createWorld, destroyWorld, setupTools } from './tool-harness.js';

let world: ToolWorld;

beforeAll(async () => {
  world = await createWorld('espidf-family-');
});

afterAll(async () => {
  await destroyWorld(world);
});

/** idf.py answering `--list-targets` as 5.5.5 did, plus any chips a newer release adds. */
function targetRunner(extraStable: string[] = []): FakeProcessRunner {
  const added = extraStable
    .map(
      (t) => `${t}
`,
    )
    .join('');
  const stable = `${idfFixture('idf-list-targets.stdout.txt').trimEnd()}
${added}`;
  const all = `${idfFixture('idf-list-targets-preview.stdout.txt').trimEnd()}
${added}`;
  const runner = new FakeProcessRunner();
  const original = runner.run.bind(runner);
  // Rules match a leading argument, and here idf.py itself comes first.
  runner.run = (async (cmd, args, options) => {
    if (!args.includes('--list-targets')) return original(cmd, args, options);
    runner.calls.push({ command: cmd, args: [...args], options: options ?? {} });
    const stdout = args.includes('--preview') ? all : stable;
    return { code: 0, stdout, stderr: '', display: 'idf.py', timedOut: false } as never;
  }) as typeof runner.run;
  return runner;
}

describe('esp_set_target asks the installed ESP-IDF', () => {
  const run = (h: ReturnType<typeof setupTools>, target: string, extra: object = {}) =>
    call(h, 'esp_set_target', { project: world.project, target, confirm: true, ...extra });

  it('needs no --preview for a stable chip', async () => {
    const h = setupTools(world, { runner: targetRunner() });
    await run(h, 'esp32c5');
    const set = h.runner.calls.find((c) => c.args.includes('set-target'));
    expect(set?.args).not.toContain('--preview');
  });

  it('adds --preview for the chips this release calls preview', async () => {
    const h = setupTools(world, { runner: targetRunner() });
    await run(h, 'esp32h21');
    const set = h.runner.calls.find((c) => c.args.includes('set-target'));
    expect(set?.args).toContain('--preview');
  });

  it('follows the installation when a chip graduates from preview', async () => {
    const h = setupTools(world, { runner: targetRunner(['esp32h21']) });
    await run(h, 'esp32h21');
    const set = h.runner.calls.find((c) => c.args.includes('set-target'));
    expect(set?.args).not.toContain('--preview');
  });

  it('accepts a chip the table has never heard of, if the installation has', async () => {
    const h = setupTools(world, { runner: targetRunner(['esp32s31']) });
    const { envelope } = await run(h, 'esp32s31');
    expect(envelope.ok).toBe(true);
    expect(h.runner.calls.some((c) => c.args.includes('set-target'))).toBe(true);
  });

  it('refuses a chip this installation lacks, and lists what it has', async () => {
    const h = setupTools(world, { runner: targetRunner() });
    const { envelope } = await run(h, 'esp32z9');
    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
    expect(envelope.error?.remediation?.join(' ')).toContain('esp32c61');
    expect(h.runner.calls.some((c) => c.args.includes('set-target'))).toBe(false);
  });

  it('falls back to the table when idf.py cannot be asked', async () => {
    const h = setupTools(world);
    const { envelope } = await run(h, 'esp32h4');
    expect(envelope.ok).toBe(true);
    expect(h.runner.calls.find((c) => c.args.includes('set-target'))?.args).toContain('--preview');
  });

  it('asks once per server, not once per call', async () => {
    const h = setupTools(world, { runner: targetRunner() });
    await run(h, 'esp32');
    await run(h, 'esp32s3');
    const asks = h.runner.calls.filter((c) => c.args.includes('--list-targets'));
    expect(asks).toHaveLength(2);
  });
});

describe('the ESP8266', () => {
  it('is refused by esp_set_target with a pointer to what does build it', async () => {
    const h = setupTools(world);
    const { envelope } = await call(h, 'esp_set_target', {
      project: world.project,
      target: 'esp8266',
      confirm: true,
    });
    expect(envelope.error?.code).toBe('UNSUPPORTED_PROJECT');
    const advice = envelope.error?.remediation?.join(' ');
    expect(advice).toContain('arduino_compile');
    expect(advice).toContain('pio_build');
    expect(h.runner.calls).toEqual([]);
  });

  it.each([
    ['sdkconfig', 'CONFIG_IDF_TARGET="esp8266"\n'],
    ['sdkconfig', 'CONFIG_IDF_TARGET_ESP8266=y\n'],
    ['sdkconfig.defaults', 'CONFIG_IDF_TARGET="esp8266"\n'],
  ])('is refused by esp_build when %s says %s', async (name, text) => {
    const project = await makeProject(world.root, `rtos-${name}-${text.length}`);
    await fs.writeFile(path.join(project, name), text);
    const h = setupTools(world);
    const { envelope } = await call(h, 'esp_build', { project });
    expect(envelope.error?.code).toBe('UNSUPPORTED_PROJECT');
    expect(envelope.error?.remediation?.join(' ')).toContain('pio_build');
    expect(h.runner.calls).toEqual([]);
  });

  it('does not mistake a project that only mentions it', async () => {
    const project = await makeProject(world.root, 'mentions-8266');
    await fs.writeFile(
      path.join(project, 'sdkconfig'),
      '# ported from CONFIG_IDF_TARGET_ESP8266\n',
    );
    const { envelope } = await call(setupTools(world), 'esp_build', { project });
    expect(envelope.ok).toBe(true);
  });

  it('flashes a prebuilt .bin with only the options it has', async () => {
    const bin = path.join(world.root, 'nodemcu.bin');
    await fs.writeFile(bin, Buffer.alloc(4096));
    const h = setupTools(world);
    const { envelope } = await call(h, 'esp_flash', {
      images: [{ offset: '0x0', path: bin }],
      chip: 'esp8266',
      port: 'COM7',
      flashMode: 'dout',
      flashFreq: '40m',
      flashSize: '4MB-c1',
      dryRun: true,
    });
    expect(envelope.ok).toBe(true);
    const args = envelope.data?.args as string[];
    expect(args.slice(0, 2)).toEqual(['--chip', 'esp8266']);
    expect(args).toContain('4MB-c1');
    expect(args).not.toContain('--no-stub');
    expect(args).not.toContain('usb-reset');
  });

  it('reports a connected ESP8266 and how to build for it', async () => {
    const runner = new FakeProcessRunner();
    const h = setupTools(world, { runner });
    runner.on(world.esptool, ['--port']).reply({
      stdout:
        'Connected to ESP8266 on COM7:\nChip type:          ESP8266EX\nFeatures:           Wi-Fi, 160MHz\nCrystal frequency:  26MHz\nMAC:                aa:bb:cc:dd:ee:ff\n',
    });
    const { envelope, summary } = await call(h, 'esp_chip_info', { port: 'COM7' });
    expect(envelope.data?.target).toBe('esp8266');
    expect(summary).toContain('arduino_compile');
    expect(summary).not.toContain('ESP-IDF target');
  });
});

describe('esp_flash with binaries from another build system', () => {
  const bins = async () => {
    const dir = path.join(world.root, 'pio');
    // A PlatformIO ESP-IDF build folder holds the configuration beside the images.
    await fs.mkdir(path.join(dir, 'config'), { recursive: true });
    await fs.writeFile(path.join(dir, 'config', 'sdkconfig.json'), '{"IDF_TARGET": "esp32"}');
    const named = async (name: string, bytes: number) => {
      const file = path.join(dir, name);
      await fs.writeFile(file, Buffer.alloc(bytes));
      return file;
    };
    return {
      bootloader: await named('bootloader.bin', 0x5000),
      partitions: await named('partitions.bin', 0xc00),
      firmware: await named('firmware.bin', 0x20000),
      elf: await named('firmware.elf', 0x100),
    };
  };

  it('writes a PlatformIO set, translating the settings for each esptool', async () => {
    const b = await bins();
    const images = [
      { offset: '0x1000', path: b.bootloader },
      { offset: '0x8000', path: b.partitions },
      { offset: '0x10000', path: b.firmware },
    ];
    const request = {
      images,
      chip: 'esp32',
      port: 'COM7',
      flashMode: 'dio',
      flashFreq: '40m',
      flashSize: 'detect',
      dryRun: true,
    };
    const v5 = await call(setupTools(world), 'esp_flash', request);
    const v5Args = v5.envelope.data?.args as string[];
    expect(v5Args).toContain('write-flash');
    expect(v5Args).toContain('--flash-mode');
    const v4 = await call(setupTools(world, { esptoolVersion: '4.12.0' }), 'esp_flash', request);
    const v4Args = v4.envelope.data?.args as string[];
    expect(v4Args).toContain('write_flash');
    expect(v4Args).toContain('--flash_size');
    expect(v4Args).toContain('default_reset');
    expect(v4.envelope.data?.notes).toEqual([]);
  });

  it('refuses a decimal offset instead of writing to the wrong place', async () => {
    const b = await bins();
    const h = setupTools(world);
    const { envelope } = await call(h, 'esp_flash', {
      images: [{ offset: '8000', path: b.partitions }],
      port: 'COM7',
      dryRun: true,
    });
    expect(envelope.error?.code).toBe('ADDRESS_INVALID');
  });

  it('refuses an ELF, which esptool would write byte for byte', async () => {
    const b = await bins();
    const { envelope } = await call(setupTools(world), 'esp_flash', {
      images: [{ offset: '0x10000', path: b.elf }],
      port: 'COM7',
      dryRun: true,
    });
    expect(envelope.error?.code).toBe('ARTIFACT_INVALID');
  });

  it('refuses a path outside the project roots', async () => {
    const { envelope } = await call(setupTools(world), 'esp_flash', {
      images: [{ offset: '0x10000', path: path.join(world.stubs, 'esptool.exe') }],
      port: 'COM7',
      dryRun: true,
    });
    expect(envelope.error?.code).toBe('PATH_NOT_ALLOWED');
  });

  it.each([
    ['esp32s3', '0x1000', '0x0'],
    ['esp32', '0x0', '0x1000'],
    ['esp32p4', '0x0', '0x2000'],
    ['esp32c5', '0x1000', '0x2000'],
  ])('warns when a %s bootloader is at %s, not %s', async (chip, offset, right) => {
    const b = await bins();
    const { envelope, summary } = await call(setupTools(world), 'esp_flash', {
      images: [{ offset, path: b.bootloader }],
      chip,
      port: 'COM7',
      dryRun: true,
    });
    expect(envelope.data?.notes).toHaveLength(1);
    expect(summary).toContain(right);
  });

  // The first boot of such a bootloader burns eFuses for good, and `confirm` is the
  // model's own flag, so no value of it may let one through.
  it.each([
    ['beside the images, as PlatformIO lays it out', ['secure'], ['secure']],
    ['one folder up, as ESP-IDF lays out its bootloader', ['idf'], ['idf', 'bootloader']],
  ])(
    'refuses a build that turns on secure boot, with its configuration %s',
    async (_how, configAt, imageAt) => {
      const configDir = path.join(world.root, ...configAt);
      const imageDir = path.join(world.root, ...imageAt);
      await fs.mkdir(path.join(configDir, 'config'), { recursive: true });
      await fs.mkdir(imageDir, { recursive: true });
      await fs.writeFile(
        path.join(configDir, 'config', 'sdkconfig.json'),
        '{"SECURE_BOOT_V2_ENABLED": true, "SECURE_FLASH_ENC_ENABLED": true}',
      );
      const bootloader = path.join(imageDir, 'bootloader.bin');
      await fs.writeFile(bootloader, Buffer.alloc(0x5000));
      const runner = new FakeProcessRunner();
      for (const dryRun of [true, false]) {
        const { envelope } = await call(setupTools(world, { runner }), 'esp_flash', {
          images: [{ offset: '0x1000', path: bootloader }],
          chip: 'esp32',
          port: 'COM7',
          confirm: true,
          dryRun,
        });
        expect(envelope.error?.code).toBe('NEVER_ALLOWED');
        expect(envelope.error?.message).toContain('SECURE_BOOT_V2_ENABLED');
      }
      expect(runner.calls.filter((c) => c.command === world.esptool)).toEqual([]);
    },
  );

  it('refuses an eFuse-burning raw image through a linked allowed root', async () => {
    const actual = path.join(world.root, 'linked-target');
    const linked = path.join(world.root, 'linked-root');
    await fs.mkdir(path.join(actual, 'config'), { recursive: true });
    await fs.writeFile(
      path.join(actual, 'config', 'sdkconfig.json'),
      '{"SECURE_BOOT_V2_ENABLED": true}',
    );
    const image = path.join(actual, 'bootloader.bin');
    await fs.writeFile(image, Buffer.alloc(0x5000));
    await makeDirLink(actual, linked);
    const runner = new FakeProcessRunner();
    for (const dryRun of [true, false]) {
      const { envelope } = await call(
        setupTools(world, { runner, projectRoots: [linked] }),
        'esp_flash',
        {
          images: [{ offset: '0x1000', path: path.join(linked, 'bootloader.bin') }],
          chip: 'esp32',
          port: 'COM7',
          confirm: true,
          dryRun,
        },
      );
      expect(envelope.error?.code).toBe('NEVER_ALLOWED');
    }
    expect(runner.calls.filter((c) => c.command === world.esptool)).toEqual([]);
  });

  it('reports images with no build configuration beside them, rather than refusing them', async () => {
    const dir = path.join(world.root, 'release');
    await fs.mkdir(dir, { recursive: true });
    const firmware = path.join(dir, 'micropython.bin');
    await fs.writeFile(firmware, Buffer.alloc(0x20000));
    const { envelope } = await call(setupTools(world), 'esp_flash', {
      images: [{ offset: '0x0', path: firmware }],
      chip: 'esp32c3',
      port: 'COM7',
      dryRun: true,
    });
    expect(envelope.ok).toBe(true);
    expect(envelope.data?.notes).toEqual([expect.stringContaining('could not be checked')]);
  });

  it('asks for the chip when it cannot check a bootloader offset', async () => {
    const b = await bins();
    const { envelope } = await call(setupTools(world), 'esp_flash', {
      images: [{ offset: '0x1000', path: b.bootloader }],
      port: 'COM7',
      dryRun: true,
    });
    expect(envelope.data?.notes).toEqual([expect.stringContaining('`chip`')]);
  });

  it('refuses settings the chip cannot take before the board is reset', async () => {
    const b = await bins();
    const h = setupTools(world);
    const { envelope } = await call(h, 'esp_flash', {
      images: [{ offset: '0x10000', path: b.firmware }],
      chip: 'esp32c6',
      port: 'COM7',
      flashFreq: '26m',
      confirm: true,
    });
    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
    expect(callsTo(h.runner, world.esptool, '--chip')).toEqual([]);
    expect(h.ports.leases).toEqual([]);
  });

  it('passes the reset modes a held-in-bootloader board needs', async () => {
    const b = await bins();
    const { envelope } = await call(setupTools(world), 'esp_flash', {
      images: [{ offset: '0x10000', path: b.firmware }],
      chip: 'esp32s3',
      port: 'COM7',
      before: 'no-reset',
      after: 'no-reset',
      dryRun: true,
    });
    const args = envelope.data?.args as string[];
    expect(args[args.indexOf('--before') + 1]).toBe('no-reset');
    expect(args[args.indexOf('--after') + 1]).toBe('no-reset');
  });
});

describe('esp_flash with a real build of each chip', () => {
  it.each([
    ['esp32', '0x1000', '40m', false],
    ['esp32s2', '0x1000', '80m', false],
    ['esp32s3', '0x0', '80m', false],
    ['esp32c2', '0x0', '60m', false],
    ['esp32c3', '0x0', '80m', false],
    ['esp32c5', '0x2000', '80m', false],
    ['esp32c6', '0x0', '80m', false],
    ['esp32c61', '0x0', '80m', false],
    ['esp32h2', '0x0', '48m', false],
    ['esp32h21', '0x0', '24m', true],
    ['esp32h4', '0x2000', '24m', true],
    ['esp32p4', '0x2000', '80m', false],
  ])('%s: bootloader at %s, %s flash', async (chip, offset, freq, noStub) => {
    const project = await makeProject(world.root, `real-${chip}`);
    const build = await makeBuild(project);
    await fs.writeFile(
      path.join(build, 'flasher_args.json'),
      idfFixture(`targets/${chip}/flasher_args.json`),
    );
    // The stand-in bootloader is sized for a 0x1000 start. From 0x2000 it would run into
    // the partition table at 0x8000, which a real build cannot do: ESP-IDF refuses a
    // bootloader that large, and esp_flash now refuses overlapping images.
    if (offset === '0x2000') {
      await fs.writeFile(path.join(build, 'bootloader', 'bootloader.bin'), Buffer.alloc(0x5000));
    }
    const { envelope } = await call(setupTools(world), 'esp_flash', {
      project,
      port: 'COM7',
      dryRun: true,
    });
    expect(envelope.ok).toBe(true);
    expect(envelope.data?.chip).toBe(chip);
    const args = envelope.data?.args as string[];
    expect(args[args.indexOf('--flash-freq') + 1]).toBe(freq);
    expect(args.includes('--no-stub')).toBe(noStub);
    const images = envelope.data?.images as Array<{ offset: string; file: string }>;
    expect(images.find((i) => i.file.endsWith('bootloader.bin'))?.offset).toBe(offset);
  });

  it('refuses to flash a build for one chip as another', async () => {
    const { envelope } = await call(setupTools(world), 'esp_flash', {
      project: world.project,
      chip: 'esp32s3',
      port: 'COM7',
      dryRun: true,
    });
    expect(envelope.error?.code).toBe('BOARD_MISMATCH');
  });

  it('keeps flash settings to raw images, where nothing else chose them', async () => {
    const { envelope } = await call(setupTools(world), 'esp_flash', {
      project: world.project,
      port: 'COM7',
      flashSize: '4MB',
      dryRun: true,
    });
    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
  });
});

describe('a board that moves when it resets', () => {
  const port = (p: string, extra: Partial<PortEntry> = {}) =>
    ({ path: p, key: p.toLowerCase(), vendorId: '303a', ...extra }) as PortEntry;

  it('follows the USB serial number first', () => {
    const before = [port('COM5', { serialNumber: 'A1' }), port('COM6', { vendorId: '2341' })];
    const now = [
      port('COM6', { vendorId: '2341' }),
      port('COM8', { serialNumber: 'B2' }),
      port('COM9', { serialNumber: 'A1' }),
    ];
    expect(findMovedPort(before, now, 'COM5')).toBe('COM9');
  });

  it('accepts the single new ESP port when there is no serial number', () => {
    expect(findMovedPort([port('COM5')], [port('COM9')], 'COM5')).toBe('COM9');
  });

  it('will not guess between two new ports', () => {
    expect(findMovedPort([port('COM5')], [port('COM8'), port('COM9')], 'COM5')).toBeUndefined();
  });

  it('ignores a new port that is not ESP hardware', () => {
    const now = [port('COM9', { vendorId: '2341' })];
    expect(findMovedPort([port('COM5')], now, 'COM5')).toBeUndefined();
  });

  it('reports nothing when the port is still there', () => {
    expect(findMovedPort([port('COM5')], [port('COM5'), port('COM9')], 'COM5')).toBeUndefined();
  });

  /** One listing per call: what the enumerator sees before the run, then after. */
  const moving = (...lists: Array<Array<Partial<PortEntry> & { path: string }>>) => {
    let call_ = 0;
    return {
      list: async () => {
        const next = lists[Math.min(call_, lists.length - 1)] ?? [];
        call_++;
        return fakeEnumerator(next).list({});
      },
      devicesWithoutPorts: async () => [],
    } as unknown as ReturnType<typeof fakeEnumerator>;
  };
  const native = { vendorId: '303a', productId: '1001', serialNumber: 'A1' };

  it('tells the caller where to find the board after a flash', async () => {
    const enumerator = moving([{ path: 'COM5', ...native }], [{ path: 'COM9', ...native }]);
    const runner = new FakeProcessRunner();
    const h = setupTools(world, { runner, enumerator });
    runner.on(world.esptool, ['--chip']).reply({ stdout: 'Hard resetting via RTS pin...\n' });
    const { envelope, summary } = await call(h, 'esp_flash', {
      project: world.project,
      port: 'COM5',
    });
    expect(envelope.data?.portAfter).toBe('COM9');
    expect(summary).toContain('serial_open on COM9');
  });

  it('names the new port in the error when the write failed because it moved', async () => {
    const enumerator = moving([{ path: 'COM5', ...native }], [{ path: 'COM9', ...native }]);
    const runner = new FakeProcessRunner();
    const h = setupTools(world, { runner, enumerator });
    runner.on(world.esptool, ['--chip']).reply({
      code: 1,
      stdout:
        'A fatal error occurred: Serial data stream stopped: Possible serial noise or corruption.\n',
    });
    const { envelope } = await call(h, 'esp_flash', { project: world.project, port: 'COM5' });
    expect(envelope.error?.code).toBe('FLASH_FAILED');
    expect(envelope.error?.details?.portAfter).toBe('COM9');
    expect(envelope.error?.remediation?.[0]).toContain('COM9');
  });

  it('gives native-USB advice only when the port is the chip itself', async () => {
    const failing =
      'A fatal error occurred: Failed to connect to ESP32-S3: No serial data received.\n';
    const enumerator = moving([{ path: 'COM5', ...native }]);
    const runner = new FakeProcessRunner();
    const h = setupTools(world, { runner, enumerator });
    runner.on(world.esptool, ['--chip']).reply({ code: 2, stdout: failing });
    const { envelope } = await call(h, 'esp_flash', { project: world.project, port: 'COM5' });
    expect(envelope.error?.code).toBe('TARGET_NOT_FOUND');
    expect(envelope.error?.remediation?.join(' ')).toContain('no-reset');
  });

  it('gives up waiting for a port that never returns, and does not fail the flash', async () => {
    const enumerator = moving([{ path: 'COM5', ...native }], []);
    const runner = new FakeProcessRunner();
    const h = setupTools(world, { runner, enumerator });
    runner.on(world.esptool, ['--chip']).reply({ stdout: 'done\n' });
    const esptool = await h.deps.runtime.esptool();
    const run = await runOnDevice(
      h.ctx,
      { signal: new AbortController().signal } as never,
      {
        port: 'COM5',
        purpose: 'flash',
        esptool,
        argv: ['--chip', 'esp32s3'],
        timeoutMs: 1000,
        operation: 'flash',
      },
      { reappearPollMs: 1 },
    );
    expect(run.portAfter).toBeUndefined();
    expect(run.result.code).toBe(0);
  });

  it('still flashes when the ports cannot be listed', async () => {
    const enumerator = {
      list: async () => {
        throw new Error('no serial backend');
      },
      devicesWithoutPorts: async () => [],
    } as unknown as ReturnType<typeof fakeEnumerator>;
    const runner = new FakeProcessRunner();
    const h = setupTools(world, { runner, enumerator });
    runner.on(world.esptool, ['--chip']).reply({ stdout: 'done\n' });
    const { envelope } = await call(h, 'esp_flash', { project: world.project, port: 'COM5' });
    expect(envelope.data?.executed).toBe(true);
  });
});
