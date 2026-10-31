/**
 * `pico_reboot.port` was already checked with `isValidPortName`, but it checked and
 * then used the string as given, so a validator that trimmed would have let
 * `COM5\n` through to the serial layer. Nothing is opened or spawned for any of these.
 */

import fs from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PORT_PAYLOADS } from '../../../helpers/port-payloads.js';
import { call, createHarness, tempDir } from './helpers.js';

let root: string;

beforeAll(async () => {
  root = await tempDir('embedded-mcp-pico-injection-');
});

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe('pico_reboot refuses a port that is not one', () => {
  it.each(PORT_PAYLOADS)('%j reaches nothing', async (port) => {
    const h = createHarness({ root });

    const { envelope } = await call(h, 'pico_reboot', { mode: 'bootsel', port });

    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
    expect(h.runner.calls).toEqual([]);
    expect(h.backend.attempts).toEqual([]);
  });
});
