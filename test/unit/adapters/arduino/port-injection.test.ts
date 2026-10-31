/**
 * What a caller's `port` and `fqbn` can make an uploader do.
 *
 * `arduino_upload.port` of `COM5" "-Ulfuse:w:0xFF:m` gave avrdude a `-U` of its own,
 * because arduino-cli expands the upload recipe and splits it into words again. And
 * `esp32:esp32:esp32:EraseFlash=all` turned a `normal` tier upload into a full erase
 * with no confirmation. The assertions are on the subprocess that never started; the
 * arduino-cli here is fake, and the erase property test edits a real capture.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertFqbn } from '../../../../src/adapters/arduino/chip/board.js';
import { assertTargetArgs } from '../../../../src/adapters/arduino/tools/upload-target.js';
import { PORT_PAYLOADS } from '../../../helpers/port-payloads.js';
import { callChipInfo, createChipHarness, createChipWorld } from './chip-info-helpers.js';
import {
  argsMatching,
  baseRunner,
  call,
  coreProps,
  createHarness,
  makeFakeCli,
  tempDir,
} from './helpers.js';

const UNO = 'arduino:avr:uno';
const ESP32 = 'esp32:esp32:esp32';

let root: string;
let sketch: string;
let cliPath: string;

beforeAll(async () => {
  root = await tempDir('embedded-mcp-port-injection-');
  cliPath = await makeFakeCli(root);
  sketch = path.join(root, 'Blink');
  await fs.mkdir(sketch, { recursive: true });
  await fs.writeFile(path.join(sketch, 'Blink.ino'), 'void setup() {}\nvoid loop() {}\n');
});

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

const harness = () => createHarness({ cliPath, projectRoots: [root], runner: baseRunner() });

describe('arduino_upload refuses a port that is not one', () => {
  it.each(PORT_PAYLOADS)('%j reaches no subprocess', async (port) => {
    const h = harness();
    const { envelope } = await call(h, 'arduino_upload', { sketch, fqbn: UNO, port });
    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
    expect(h.runner.calls).toEqual([]);
  });

  it('refuses it in a dry run too', async () => {
    const h = harness();
    const { envelope } = await call(h, 'arduino_upload', {
      sketch,
      fqbn: UNO,
      port: 'COM5" "-Ulfuse:w:0xFF:m',
      dryRun: true,
    });
    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
    expect(h.runner.calls).toEqual([]);
  });

  it('passes no injected text under a protocol either', async () => {
    const h = harness();
    const { envelope } = await call(h, 'arduino_upload', {
      sketch,
      fqbn: UNO,
      port: '192.168.1.20" "-Ulfuse:w:0xFF:m',
      protocol: 'network',
    });
    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
    expect(h.runner.calls).toEqual([]);
  });
});

describe('arduino_chip_info refuses a port that is not one', () => {
  it.each(PORT_PAYLOADS)('%j reaches no subprocess', async (port) => {
    const world = await createChipWorld();
    try {
      const h = createChipHarness(world);
      const { envelope } = await callChipInfo(h, { port });
      expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
      expect(h.runner.calls).toEqual([]);
    } finally {
      await fs.rm(world.root, { recursive: true, force: true });
    }
  });
});

describe('the addresses that are not serial names', () => {
  const allowed = (port: string, protocol?: string) => () =>
    assertTargetArgs({ port, ...(protocol ? { protocol } : {}) });

  it.each([
    ['COM5', undefined],
    ['/dev/cu.usbmodem1101', undefined],
    ['/dev/serial/by-path/pci-0000:00:14.0-usb-0:2:1.0-port0', undefined],
    ['UF2_Board', undefined],
    ['UF2_Board', 'uf2conv'],
    ['192.168.1.20', 'network'],
    ['esp32-abc123.local', 'network'],
    ['fe80::1', 'network'],
    ['usb:1400000', 'teensy'],
    ['usb:0/140000/0/7', 'teensy'],
    ['1-1.4', 'dfu'],
  ])('allows %s under protocol %s', (port, protocol) => {
    expect(allowed(port, protocol)).not.toThrow();
  });

  it.each([
    ['192.168.1.20', undefined],
    ['esp32-abc123.local', undefined],
    ['uf2_board', undefined],
    ['UF2_Board ', undefined],
    ['UF2_Board', 'network'],
    ['usb:1400000', undefined],
    ['usb:1400000', 'network'],
    ['192.168.1.20', 'teensy'],
    ['1-1.4', undefined],
    ['192.168.1.20', 'serial'],
    ['192.168.1.20', 'constructor'],
    ['-host', 'network'],
    ['host.', 'network'],
    ['host name', 'network'],
    ['host_name', 'network'],
    ['host;calc', 'network'],
    ['fe80::1%eth0', 'network'],
    [`${'a'.repeat(64)}.local`, 'network'],
    ['1-1.4;calc', 'dfu'],
    ['usb:1/../2', 'teensy'],
  ])('refuses %s under protocol %s', (port, protocol) => {
    expect(allowed(port, protocol)).toThrow(/is not a port/);
  });
});

describe('board options that erase', () => {
  it.each([
    `${ESP32}:EraseFlash=all`,
    `${ESP32}:UploadSpeed=115200,EraseFlash=all`,
    `${ESP32}:EraseFlash=none,EraseFlash=all`,
    `${ESP32}:eraseflash=ALL`,
    `${ESP32}:EraseFlash`,
    'esp32:esp32:esp32s3:EraseFlash=all',
    'vendor:esp32:board:EraseFlash=all',
  ])('assertFqbn refuses %s', (fqbn) => {
    expect(() => assertFqbn(fqbn)).toThrow(/would erase the whole flash/);
  });

  it.each([
    ESP32,
    `${ESP32}:EraseFlash=none`,
    `${ESP32}:UploadSpeed=115200,EraseFlash=none,PartitionScheme=default`,
    'arduino:avr:nano:cpu=atmega328old',
  ])('assertFqbn keeps %s', (fqbn) => {
    expect(assertFqbn(fqbn)).toBe(fqbn);
  });

  it('stops arduino_upload before anything runs', async () => {
    const h = harness();
    const { envelope } = await call(h, 'arduino_upload', {
      sketch,
      fqbn: `${ESP32}:EraseFlash=all`,
      port: 'COM5',
    });
    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
    expect(envelope.error?.remediation?.join('\n')).toContain('esp_erase_flash');
    expect(h.runner.calls).toEqual([]);
  });

  it('stops arduino_compile too, so no build for that FQBN exists to upload', async () => {
    const h = harness();
    const { envelope } = await call(h, 'arduino_compile', {
      sketch,
      fqbn: `${ESP32}:EraseFlash=all`,
    });
    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
    expect(h.runner.calls).toEqual([]);
  });

  it('catches an erase by what the upload would do, under an option of any name', async () => {
    const erasing = coreProps('esp8266_esp8266_nodemcuv2').replace(
      '"upload.erase_cmd="',
      '"upload.erase_cmd=erase_flash"',
    );
    expect(erasing).toContain('upload.erase_cmd=erase_flash');
    const runner = baseRunner().on('arduino-cli', ['board', 'details']).reply({ stdout: erasing });
    const h = createHarness({ cliPath, projectRoots: [root], runner });

    const { envelope } = await call(h, 'arduino_upload', {
      sketch,
      fqbn: 'acme:esp:board:Clean=yes',
      port: 'COM5',
    });

    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
    expect(envelope.error?.message).toContain('erase the chip');
    expect(argsMatching(h, 'compile')).toEqual([]);
    expect(argsMatching(h, 'upload')).toEqual([]);
  });

  it('lets a board with the erase option off carry on', async () => {
    const runner = baseRunner()
      .on('arduino-cli', ['board', 'details'])
      .reply({ stdout: coreProps('esp32_esp32_esp32') })
      .on('arduino-cli', ['compile'])
      .reply({ code: 1, stderr: 'stop here' });
    const h = createHarness({ cliPath, projectRoots: [root], runner });

    await call(h, 'arduino_upload', {
      sketch,
      fqbn: `${ESP32}:EraseFlash=none`,
      port: 'COM5',
    });

    expect(argsMatching(h, 'compile')).toHaveLength(1);
  });
});
