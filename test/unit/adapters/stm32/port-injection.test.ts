/**
 * The UART and DFU `port` of every STM32 tool. STM32_Programmer_CLI reads `key=value`
 * tokens, so this is the adapter where a space in a port would be a second parameter.
 * Its version probe comes before the port is read and names no port; a `-c`
 * connection, and any call carrying the payload, must not start.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootloaderLink } from '../../../../src/adapters/stm32/argv.js';
import { PORT_PAYLOADS } from '../../../helpers/port-payloads.js';
import { normalElf } from '../../core/firmware/builders.js';
import {
  baseRunner,
  call,
  cliCalls,
  createHarness,
  FakeEnumerator,
  stubBinary,
  tempDir,
} from './helpers.js';

let root: string;
let cliPath: string;
let elf: string;

beforeAll(async () => {
  root = await tempDir('embedded-mcp-stm32-injection-');
  cliPath = await stubBinary(root, 'STM32_Programmer_CLI');
  elf = path.join(root, 'app.elf');
  await fs.writeFile(elf, normalElf());
});

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe.each([
  ['stm32_flash', () => ({ file: elf })],
  ['stm32_erase', () => ({ sectors: [1], confirm: true })],
  ['stm32_info', () => ({ optionBytes: false })],
  ['stm32_reset', () => ({})],
])('%s refuses a port that is not one', (tool, args) => {
  it.each(PORT_PAYLOADS)('%j reaches no subprocess', async (port) => {
    const h = createHarness({
      cliPath,
      projectRoots: [root],
      enumerator: new FakeEnumerator([]),
      runner: baseRunner(),
    });

    const { envelope } = await call(h, tool, { ...args(), port });

    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
    expect(cliCalls(h, '-c')).toEqual([]);
    expect(h.runner.calls.flatMap((c) => c.args)).not.toContain(`port=${port}`);
    expect(h.ports.calls).toEqual([]);
  });
});

describe('real names', () => {
  it('hands the CLI the plain form of a device-namespace name', () => {
    expect(bootloaderLink('\\\\.\\COM10')).toEqual({ kind: 'uart', port: 'COM10' });
  });

  it('keeps a stable Linux name, which the older pattern refused', () => {
    const port = '/dev/serial/by-path/pci-0000:00:14.0-usb-0:2:1.0-port0';
    expect(bootloaderLink(port)).toEqual({ kind: 'uart', port });
  });
});
