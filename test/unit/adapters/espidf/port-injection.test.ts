/**
 * Every esp_* tool that opens a board, with the strings that have run commands or
 * added flags through other adapters. esptool's version probe runs before the port
 * is looked at and carries no port; nothing that names one may start.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resolveEspPort } from '../../../../src/adapters/espidf/ports.js';
import { PORT_PAYLOADS } from '../../../helpers/port-payloads.js';
import { call } from './helpers.js';
import type { ToolWorld } from './tool-harness.js';
import { createWorld, destroyWorld, setupTools } from './tool-harness.js';

let w: ToolWorld;

beforeAll(async () => {
  w = await createWorld('espidf-injection-');
});

afterAll(async () => {
  await destroyWorld(w);
});

describe.each([
  ['esp_flash', () => ({ project: w.project })],
  ['esp_erase_flash', () => ({ confirm: true })],
  ['esp_chip_info', () => ({})],
])('%s refuses a port that is not one', (tool, args) => {
  it.each(PORT_PAYLOADS)('%j reaches no subprocess', async (port) => {
    const h = setupTools(w);

    const { envelope } = await call(h, tool, { ...args(), port });

    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
    expect(h.runner.calls.filter((c) => c.args.includes('--port'))).toEqual([]);
    expect(h.runner.calls.flatMap((c) => c.args)).not.toContain(port);
    expect(h.ports.leases).toEqual([]);
  });
});

describe('the default port from configuration', () => {
  it('goes through the same check, because a config file is input too', async () => {
    const h = setupTools(w, { config: { defaults: { port: 'COM5" & calc & "' } } });
    const { envelope } = await call(h, 'esp_chip_info');
    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
    expect(h.runner.calls.filter((c) => c.args.includes('--port'))).toEqual([]);
  });

  it('keeps a real name as given', async () => {
    const port = '/dev/serial/by-id/usb-Silicon_Labs_CP2102-if00-port0';
    const h = setupTools(w);
    await expect(resolveEspPort(h.ctx, port)).resolves.toEqual({ port, source: 'argument' });
  });
});
