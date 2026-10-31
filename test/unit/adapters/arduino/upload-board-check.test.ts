/**
 * An explicit port is checked against what `board list` says is on it. Recorded
 * after `arduino_upload { fqbn: 'arduino:avr:uno', port: <the ESP32-C3's port> }`
 * dry-ran cleanly with an UNO and a C3 attached. The listing is
 * board-list-uno-and-c3.synthetic.json; the subprocess is fake.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from './helpers.js';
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

const UNO = 'arduino:avr:uno';
const UNO_PORT = '/dev/cu.usbmodem11301';
const C3_PORT = '/dev/cu.usbmodem101';

let root: string;
let sketch: string;
let cliPath: string;
let compiled: string;

beforeAll(async () => {
  root = await tempDir('embedded-mcp-board-check-');
  cliPath = await makeFakeCli(root);
  sketch = path.join(root, 'Blink');
  await fs.mkdir(sketch, { recursive: true });
  await fs.copyFile(
    new URL('../../../fixtures/sketches/Blink/Blink.ino', import.meta.url),
    path.join(sketch, 'Blink.ino'),
  );
  const dir = path.join(root, 'build-uno');
  compiled = await fakeBuild(dir, sketch, { fqbn: UNO });
  await fs.writeFile(path.join(dir, 'Blink.ino.hex'), ':00000001FF');
});

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

function harness(boardList: string | { code: number; stderr: string }): Harness {
  const list =
    typeof boardList === 'string'
      ? { stdout: boardList }
      : { code: boardList.code, stderr: boardList.stderr };
  const runner = baseRunner()
    .on('arduino-cli', ['board', 'details'])
    .reply({ stdout: coreProps('arduino_avr_uno') })
    .on('arduino-cli', ['board', 'list'])
    .reply(list)
    .on('arduino-cli', ['compile'])
    .reply({ stdout: compiled })
    .on('arduino-cli', ['upload'])
    .reply({ stdout: '' });
  return createHarness({ cliPath, projectRoots: [root], runner });
}

const TWO = () => fixture('board-list-uno-and-c3.synthetic.json');

describe('a port identified as another platform', () => {
  it('refuses a dry run with BOARD_MISMATCH naming both, and runs nothing else', async () => {
    const h = harness(TWO());
    const { envelope } = await call(h, 'arduino_upload', {
      sketch,
      fqbn: UNO,
      port: C3_PORT,
      dryRun: true,
    });
    expect(envelope.error?.code).toBe('BOARD_MISMATCH');
    expect(envelope.error?.message).toContain('esp32:esp32:esp32_family');
    expect(envelope.error?.message).toContain(UNO);
    expect(envelope.error?.remediation?.join('\n')).toContain('confirm: true');
    expect(argsMatching(h, 'compile')).toEqual([]);
    expect(argsMatching(h, 'upload')).toEqual([]);
  });

  it('refuses a real upload before compiling or writing', async () => {
    const h = harness(TWO());
    const { envelope } = await call(h, 'arduino_upload', { sketch, fqbn: UNO, port: C3_PORT });
    expect(envelope.error?.code).toBe('BOARD_MISMATCH');
    expect(argsMatching(h, 'compile')).toEqual([]);
    expect(argsMatching(h, 'upload')).toEqual([]);
  });

  it('lets confirm: true through, and says it was overridden', async () => {
    const h = harness(TWO());
    const { envelope, summary } = await call(h, 'arduino_upload', {
      sketch,
      fqbn: UNO,
      port: C3_PORT,
      dryRun: true,
      confirm: true,
    });
    expect(envelope.ok).toBe(true);
    expect(envelope.data?.boardCheck).toMatchObject({ status: 'overridden' });
    expect(summary).toContain('confirm: true');
  });

  it('accepts the UNO on its own port, and a variant of the same platform', async () => {
    const h = harness(TWO());
    const ok = await call(h, 'arduino_upload', {
      sketch,
      fqbn: `${UNO}:cpu=atmega328`,
      port: UNO_PORT,
      dryRun: true,
    });
    expect(ok.envelope.ok).toBe(true);
    expect(ok.envelope.data?.boardCheck).toMatchObject({ status: 'matched' });

    // esp32:esp32:esp32 and esp32_family share a platform, so they must not mismatch.
    const sameFamily = await call(h, 'arduino_upload', {
      sketch,
      fqbn: 'esp32:esp32:esp32c3',
      port: C3_PORT,
      dryRun: true,
    });
    expect(sameFamily.envelope.error?.code).not.toBe('BOARD_MISMATCH');
  });
});

describe('a port nothing was identified on', () => {
  it('says so in the dry run text but does not refuse', async () => {
    const h = harness(fixture('board-list-no-board.json'));
    const { envelope, summary } = await call(h, 'arduino_upload', {
      sketch,
      fqbn: UNO,
      port: C3_PORT,
      dryRun: true,
    });
    expect(envelope.ok).toBe(true);
    expect(envelope.data?.boardCheck).toEqual({ status: 'unidentified' });
    expect(summary).toContain('does not identify any board');
  });

  it('does not block when the listing itself fails', async () => {
    const h = harness({ code: 1, stderr: 'boom' });
    const { envelope, summary } = await call(h, 'arduino_upload', {
      sketch,
      fqbn: UNO,
      port: C3_PORT,
      dryRun: true,
    });
    expect(envelope.ok).toBe(true);
    expect(envelope.data?.boardCheck).toEqual({ status: 'unchecked' });
    expect(summary).toContain('could not be listed');
  });
});
