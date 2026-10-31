/**
 * `pio_upload.port` ran a command on the host: `COM5" & calc & "` landed inside
 * `"$UPLOAD_PORT"` in a SCons shell line. So the guarantee is about which
 * subprocesses never start. Reading the project config comes first and is not a
 * use of the port; `pio run`, and any call carrying the payload, must not happen.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertPort } from '../../../../src/adapters/platformio/argv.js';
import { PORT_PAYLOADS } from '../../../helpers/port-payloads.js';
import { baseRunner, call, createHarness, runCalls, stubPio, tempDir } from './helpers.js';

let root: string;
let pioPath: string;
let project: string;

beforeAll(async () => {
  root = await tempDir('embedded-mcp-pio-injection-');
  pioPath = await stubPio(root);
  project = path.join(root, 'proj');
  await fs.mkdir(project);
});

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe('pio_upload refuses a port that is not one', () => {
  it.each(PORT_PAYLOADS)('%j reaches no subprocess', async (port) => {
    const h = createHarness({ pioPath, projectRoots: [root], runner: baseRunner() });

    const { envelope } = await call(h, 'pio_upload', { dir: project, port });

    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
    expect(runCalls(h)).toEqual([]);
    expect(h.runner.calls.flatMap((c) => c.args)).not.toContain(port);
    expect(h.ports.calls).toEqual([]);
  });

  it('refuses it in a dry run as well, so the plan never shows it', async () => {
    const h = createHarness({ pioPath, projectRoots: [root], runner: baseRunner() });
    const { envelope } = await call(h, 'pio_upload', {
      dir: project,
      port: 'COM5" & calc & "',
      dryRun: true,
    });
    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
  });

  it.each(['COM5', 'com250', '/dev/ttyUSB0', '/dev/serial/by-id/usb-1a86_USB_Serial-if00-port0'])(
    'keeps %s',
    (port) => {
      expect(assertPort(port)).toBe(port);
    },
  );
});
