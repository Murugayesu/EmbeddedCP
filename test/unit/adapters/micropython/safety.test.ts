/**
 * The guarantees that keep this adapter away from the wrong hardware.
 *
 * mpremote with no `connect`, or with `connect auto`, opens the first USB serial
 * device it finds and interrupts whatever is running there. That has happened on a
 * real machine, from one careless command line. So these tests exercise every tool
 * across every target situation and inspect each argv that reached the runner,
 * rather than trusting that each builder was written carefully. Every runner here
 * is a fake.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeEnumerator } from '../stm32/helpers.js';
import { boardPort, call, createHarness, deviceCalls, stubBinary, tempDir } from './helpers.js';

let root: string;
let cliPath: string;
let script: string;
let folder: string;

beforeAll(async () => {
  root = await tempDir('emcp-mpy-safety-');
  cliPath = await stubBinary(root, 'mpremote');
  script = path.join(root, 'app.py');
  await fs.writeFile(script, 'print(1)\n');
  folder = path.join(root, 'app');
  await fs.mkdir(folder);
  await fs.writeFile(path.join(folder, 'main.py'), 'print(2)\n');
});

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

const ATTACHED: Record<string, string[]> = {
  'no board attached': [],
  'exactly one board attached': ['COM6'],
  'several boards attached': ['COM6', 'COM13'],
};

/** Functions, because the temporary paths do not exist when `it.each` reads this table. */
const TOOL_CALLS: Array<[string, string, () => Record<string, unknown>]> = [
  ['mpy_info', 'bare', () => ({})],
  ['mpy_ls', 'root', () => ({})],
  ['mpy_ls', 'a directory', () => ({ path: '/lib' })],
  ['mpy_put', 'a file', () => ({ source: script })],
  ['mpy_put', 'a folder with reset', () => ({ source: folder, destination: '/lib', reset: true })],
  ['mpy_run', 'a file', () => ({ file: script, confirm: true })],
  ['mpy_run', 'a snippet', () => ({ confirm: true, code: 'print(1)' })],
  ['mpy_run', 'without following', () => ({ confirm: true, code: 'print(1)', follow: false })],
];

function isSafe(args: string[]): boolean {
  if (args.length === 2 && args[0] === 'connect' && args[1] === 'list') return true;
  return args[0] === 'connect' && /^(COM\d+|\/dev\/\S+)$/.test(args[1] ?? '') && args.length > 2;
}

describe.each(Object.entries(ATTACHED))('with %s', (_label, attached) => {
  const harness = () =>
    createHarness({
      cliPath,
      projectRoots: [root],
      enumerator: new FakeEnumerator(attached.map(boardPort)),
    });

  it.each(TOOL_CALLS)('%s with %s opens no port when none is named', async (tool, _case, args) => {
    for (const dryRun of [false, true]) {
      const h = harness();
      const named = tool === 'mpy_info' ? args() : { ...args(), dryRun };
      await call(h, tool, named);
      expect(deviceCalls(h).filter((a) => !(a[0] === 'connect' && a[1] === 'list'))).toEqual([]);
      expect(h.ports.calls).toEqual([]);
    }
  });

  it.each(TOOL_CALLS)('%s with %s and a named port uses that port', async (tool, _case, args) => {
    const h = harness();
    await call(h, tool, { ...args(), port: 'COM250' });
    const device = deviceCalls(h).filter((a) => a[1] !== 'list');
    expect(device.length).toBeGreaterThan(0);
    for (const argv of device) expect(argv.slice(0, 2)).toEqual(['connect', 'COM250']);
    expect(h.ports.calls.map((c) => c.port)).toEqual(['COM250']);
  });

  it.each(TOOL_CALLS)(
    '%s with %s never reaches an auto-connecting argv',
    async (tool, _case, args) => {
      for (const port of [undefined, 'COM250', 'auto', 'list', 'id:1234', 'port:COM6', '']) {
        const h = harness();
        await call(h, tool, port === undefined ? args() : { ...args(), port });
        for (const argv of deviceCalls(h)) {
          expect(argv).not.toEqual([]);
          expect(argv).not.toContain('auto');
          expect(isSafe(argv), `unsafe argv: ${JSON.stringify(argv)}`).toBe(true);
        }
      }
    },
  );
});

describe('omitting the port', () => {
  it('lists candidates from mpy_info without touching the only attached board', async () => {
    const h = createHarness({ cliPath, enumerator: new FakeEnumerator([boardPort('COM6')]) });
    const { envelope, summary } = await call(h, 'mpy_info');
    expect(envelope.data?.via).toBe('none');
    expect(envelope.data?.candidatePorts).toEqual(['COM6']);
    expect(summary).toContain('no board was opened');
    expect(deviceCalls(h)).toEqual([]);
  });

  it.each([
    ['mpy_put', () => ({ source: script })],
    ['mpy_run', () => ({ confirm: true, code: 'print(1)' })],
    ['mpy_ls', () => ({})],
  ])('makes %s refuse the only attached board rather than guess it', async (tool, args) => {
    const h = createHarness({
      cliPath,
      projectRoots: [root],
      enumerator: new FakeEnumerator([boardPort('COM6')]),
    });
    const { envelope } = await call(h, tool, args());
    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
    expect(envelope.error?.remediation?.join(' ')).toContain('COM6');
    expect(deviceCalls(h)).toEqual([]);
  });
});

describe('the source', () => {
  it('holds no literal that could ask mpremote to auto-connect', async () => {
    const dir = new URL('../../../../src/adapters/micropython/', import.meta.url);
    const files = await fs.readdir(dir, { recursive: true });
    const sources = files.filter((f) => f.endsWith('.ts'));
    expect(sources.length).toBeGreaterThan(5);
    for (const file of sources) {
      const text = await fs.readFile(new URL(file.replaceAll('\\', '/'), dir), 'utf8');
      const code = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      expect(code, file).not.toMatch(/['"`]auto['"`]/);
    }
  });
});
