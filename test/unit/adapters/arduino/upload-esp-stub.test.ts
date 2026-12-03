/**
 * An esp32 upload that fails with esptool's "No serial data received" on a chip's own
 * USB is explained, with the route that works. The listing and the subprocess are
 * fake; nothing here opens a port.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PortEntry } from '../../../../src/core/serial/enumerator.js';
import { FakeEnumerator } from '../stm32/helpers.js';
import {
  argsMatching,
  baseRunner,
  call,
  coreProps,
  createHarness,
  fakeBuild,
  fixture,
  makeFakeCli,
  tempDir,
} from './helpers.js';

const FQBN = 'esp32:esp32:esp32c3';
const PORT = '/dev/cu.usbmodem101';

let root: string;
let cliPath: string;
let sketch: string;
let compiled: string;

const failure = () => readFixture('upload-esp32c3-stub-silent.synthetic.stderr.json');

function readFixture(name: string): string {
  return fixture(`../darwin/${name}`);
}

beforeAll(async () => {
  root = await tempDir('embedded-mcp-esp-stub-');
  cliPath = await makeFakeCli(root);
  sketch = path.join(root, 'Blink');
  await fs.mkdir(sketch, { recursive: true });
  await fs.copyFile(
    new URL('../../../fixtures/sketches/Blink/Blink.ino', import.meta.url),
    path.join(sketch, 'Blink.ino'),
  );
  const dir = path.join(root, 'build-c3');
  compiled = await fakeBuild(dir, sketch, { fqbn: FQBN });
  const binary = path.join(dir, 'Blink.ino.bin');
  await fs.writeFile(binary, 'bin');
  const builtAt = new Date(Date.now() + 1_000);
  await fs.utimes(binary, builtAt, builtAt);
});

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

function harness(
  uploadReply: { code: number; stdout?: string; stderr?: string },
  vendorId: string,
) {
  const runner = baseRunner()
    .on('arduino-cli', ['board', 'details'])
    .reply({ stdout: coreProps('esp32_esp32_esp32s3') })
    .on('arduino-cli', ['board', 'list'])
    .reply({ stdout: fixture('board-list-uno-and-c3.synthetic.json') })
    .on('arduino-cli', ['compile'])
    .reply({ stdout: compiled })
    .on('arduino-cli', ['upload'])
    .reply(uploadReply);
  const h = createHarness({ cliPath, projectRoots: [root], runner });
  h.ctx.enumerator = new FakeEnumerator([{ path: PORT, vendorId, productId: '1001' } as PortEntry]);
  return h;
}

const reply = () => ({ code: 1, stdout: failure() });

describe('esp32 upload on a native-USB port', () => {
  it('names the cause and the esp_flash route, and stays TOOL_FAILED', async () => {
    const h = harness(reply(), '303a');
    const { envelope } = await call(h, 'arduino_upload', { sketch, fqbn: FQBN, port: PORT });
    expect(envelope.error?.code).toBe('TOOL_FAILED');
    expect(envelope.error?.details).toMatchObject({ reason: 'esp-stub-silent' });
    expect(String(envelope.error?.details?.cliMessage)).not.toBe('');
    const steps = envelope.error?.remediation?.join('\n') ?? '';
    expect(steps).toContain('esp_flash');
    expect(steps).toContain('noStub: true');
    expect(steps).toContain('0x8000');
    expect(steps).toContain('0xe000');
    expect(steps).toContain('0x10000');
    expect(steps).toContain('hold BOOT');
    expect(envelope.error?.message).toContain('Unable to verify flash chip connection');
    expect(argsMatching(h, 'upload')).toHaveLength(1);
  });

  it('leaves the failure alone on a USB-bridge port', async () => {
    const h = harness(reply(), '10c4');
    const { envelope } = await call(h, 'arduino_upload', { sketch, fqbn: FQBN, port: PORT });
    expect(envelope.error?.details?.reason).not.toBe('esp-stub-silent');
  });

  it('leaves a failure with other text alone', async () => {
    const h = harness(
      { code: 1, stderr: '{"error":"Failed uploading: uploading error: exit status 2"}' },
      '303a',
    );
    const { envelope } = await call(h, 'arduino_upload', { sketch, fqbn: FQBN, port: PORT });
    expect(envelope.error?.details?.reason).not.toBe('esp-stub-silent');
  });
});
