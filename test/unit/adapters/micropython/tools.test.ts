/** The four tools end to end, over a fake mpremote. */

import fs from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { volumeCandidates } from '../../../../src/adapters/micropython/drive.js';
import { micropythonAdapter } from '../../../../src/adapters/micropython/index.js';
import { ConfigSchema } from '../../../../src/core/config/schema.js';
import { EmbeddedError } from '../../../../src/core/errors.js';
import { silentLogger } from '../../../../src/core/logging.js';
import { buildOsInfo } from '../../../../src/core/os/platform.js';
import { PortCoordinator } from '../../../../src/core/ports/coordinator.js';
import { FakeSerialBackend } from '../../../../src/core/serial/backends/fake.js';
import { SerialSessionManager } from '../../../../src/core/serial/manager.js';
import { createRegistrar } from '../../../../src/mcp/registrar.js';
import { makeDirLink } from '../../../helpers/dir-link.js';
import { createFakeServer } from '../../../helpers/fake-mcp-server.js';
import type { FakeProcessRunner, FakeReply } from '../../../helpers/fake-runner.js';
import { FakeEnumerator } from '../stm32/helpers.js';
import {
  baseRunner,
  boardPort,
  call,
  createHarness,
  deviceCalls,
  driveOptions,
  fixture,
  HOST,
  stubBinary,
  tempDir,
} from './helpers.js';

let root: string;
let outside: string;
let cliPath: string;
let script: string;
let folder: string;

beforeAll(async () => {
  root = await tempDir('emcp-mpy-tools-');
  outside = await tempDir('emcp-mpy-outside-');
  cliPath = await stubBinary(root, 'mpremote');
  script = path.join(root, 'app.py');
  await fs.writeFile(script, 'print("hi")\n');
  folder = path.join(root, 'proj');
  await fs.mkdir(path.join(folder, 'sub'), { recursive: true });
  await fs.writeFile(path.join(folder, 'main.py'), 'print(1)\n');
  await fs.writeFile(path.join(folder, 'sub', 'mod.py'), 'x = 1\n');
  await fs.writeFile(path.join(outside, 'id_rsa'), 'secret');
});

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
  await fs.rm(outside, { recursive: true, force: true });
});

function harness(reply: FakeReply = { stdout: '' }, runner: FakeProcessRunner = baseRunner()) {
  runner.on('mpremote', ['connect', 'COM250']).reply(reply);
  return createHarness({ cliPath, projectRoots: [root], runner });
}

describe('registration', () => {
  it('exposes exactly four tools, none of which can delete', () => {
    const fake = createFakeServer();
    const config = ConfigSchema.parse({});
    const reg = createRegistrar({
      server: fake.server,
      config,
      logger: silentLogger(),
      allowedPrefixes: [...micropythonAdapter.toolPrefixes],
    });
    micropythonAdapter.registerTools(reg, createHarness({ cliPath }).ctx);
    expect(reg.registered().sort()).toEqual(['mpy_info', 'mpy_ls', 'mpy_put', 'mpy_run']);
  });

  it('marks the tools that stop a running program as not read-only', () => {
    const { tools } = createHarness({ cliPath });
    expect(tools.get('mpy_info')?.config.annotations?.readOnlyHint).toBe(false);
    expect(tools.get('mpy_ls')?.config.annotations?.readOnlyHint).toBe(false);
    expect(tools.get('mpy_put')?.config.annotations?.destructiveHint).toBe(true);
    expect(tools.get('mpy_run')?.config.annotations?.destructiveHint).toBe(true);
  });
});

describe('mpy_info', () => {
  it('reports the board, holds the port, and says the program was stopped', async () => {
    const h = harness({ stdout: fixture('info-rp2040.handwritten.txt') });
    const { envelope, summary } = await call(h, 'mpy_info', { port: 'COM250' });
    expect(envelope.data?.board).toMatchObject({
      implementation: 'micropython',
      version: '1.24.1',
    });
    expect(summary).toContain('Raspberry Pi Pico with RP2040');
    expect(summary).toContain('has been stopped');
    expect(h.ports.calls).toEqual([
      expect.objectContaining({ port: 'COM250', purpose: 'probe', released: true }),
    ]);
    expect(h.ports.calls[0]?.options.suspendSessions).toBe(true);
  });

  it('explains a board that will not answer, from the uncaught traceback mpremote prints', async () => {
    const h = harness({ code: 1, stderr: fixture('sim-silent-device.stderr.txt') });
    const { envelope } = await call(h, 'mpy_info', { port: 'COM250' });
    expect(envelope.error?.code).toBe('TARGET_NOT_FOUND');
    expect(envelope.error?.remediation?.join(' ')).toContain('reset button');
    expect(h.ports.calls[0]?.released).toBe(true);
  });

  it('calls a port that does not exist missing, despite mpremote saying it may be in use', async () => {
    const h = harness({ code: 1, stderr: fixture('missing-port.stderr.txt') });
    const { envelope } = await call(h, 'mpy_info', { port: 'COM250' });
    expect(envelope.error?.code).toBe('PORT_NOT_FOUND');
  });

  it('calls a port that exists busy when it cannot be opened', async () => {
    const runner = baseRunner();
    runner.on('mpremote', ['connect', 'COM250']).reply({
      code: 1,
      stderr: 'mpremote: failed to access COM250 (it may be in use by another program)',
    });
    const h = createHarness({
      cliPath,
      runner,
      enumerator: new FakeEnumerator([boardPort('COM250')]),
    });
    const { envelope } = await call(h, 'mpy_info', { port: 'COM250' });
    expect(envelope.error?.code).toBe('PORT_BUSY_EXTERNAL');
  });

  it('gives per-OS install steps when mpremote is missing', async () => {
    const h = createHarness({ projectRoots: [root] });
    const { envelope } = await call(h, 'mpy_info', { port: 'COM250' });
    expect(envelope.error?.code).toBe('TOOLCHAIN_NOT_FOUND');
    expect(envelope.error?.remediation?.join(' ')).toContain('MPREMOTE_PATH');
  });
});

describe('mpy_ls', () => {
  it('returns parsed entries', async () => {
    const h = harness({ stdout: fixture('sim-ls-root.stdout.txt') });
    const { envelope, summary } = await call(h, 'mpy_ls', { port: 'COM250' });
    expect(envelope.data?.entries).toEqual([
      { name: 'boot.py', isDirectory: false, sizeBytes: 9 },
      { name: 'lib', isDirectory: true, sizeBytes: 0 },
    ]);
    expect(summary).toContain('lib/');
  });

  it('reports mpremote’s own message for a missing directory', async () => {
    const h = harness({ code: 1, stderr: fixture('sim-ls-missing.stderr.txt') });
    const { envelope } = await call(h, 'mpy_ls', { port: 'COM250', path: 'missing' });
    expect(envelope.error?.code).toBe('TOOL_FAILED');
    expect(envelope.error?.message).toContain('No such file or directory');
  });

  it.each(['+', '-r', '../x'])('refuses the path %j before any subprocess', async (p) => {
    const h = harness();
    const { envelope } = await call(h, 'mpy_ls', { port: 'COM250', path: p });
    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
    expect(deviceCalls(h)).toEqual([]);
  });

  it('cannot run Python, though this tier needs no dry run or confirmation', async () => {
    const h = harness();
    const { envelope } = await call(h, 'mpy_ls', {
      port: 'COM250',
      path: "x'); import os; os.remove('main.py'); ('",
    });
    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
    expect(deviceCalls(h)).toEqual([]);
    expect(h.ports.calls).toEqual([]);
  });
});

describe('mpy_put', () => {
  it('dry-runs without taking a lease or starting a board command', async () => {
    const h = harness();
    const { envelope, summary } = await call(h, 'mpy_put', {
      source: script,
      port: 'COM250',
      dryRun: true,
    });
    expect(envelope.data?.executed).toBe(false);
    expect(envelope.data?.args).toEqual(['connect', 'COM250', 'fs', 'cp', script, ':']);
    expect(summary).toContain('Nothing was written');
    expect(h.ports.calls).toEqual([]);
    expect(deviceCalls(h)).toEqual([]);
  });

  it('copies a folder recursively under a lease and reports what was skipped', async () => {
    const h = harness({ stdout: fixture('sim-cp-tree-up-to-date.stdout.txt') });
    const { envelope, summary } = await call(h, 'mpy_put', { source: folder, port: 'COM250' });
    const copied = deviceCalls(h)[0] ?? [];
    expect(copied.slice(0, 5)).toEqual(['connect', 'COM250', 'fs', 'cp', '-r']);
    expect(copied[5]).toContain('embedded-mcp-copy-');
    expect(path.basename(copied[5] ?? '')).toBe(path.basename(folder));
    expect(copied[6]).toBe(':');
    expect(envelope.data).toMatchObject({ executed: true, files: 2, kind: 'directory' });
    expect(envelope.data?.upToDate).toHaveLength(2);
    expect(summary).toContain('2 file(s) were already identical');
    expect(h.ports.calls[0]).toMatchObject({ port: 'COM250', purpose: 'flash', released: true });
  });

  it('sends a private snapshot even if the original changes when mpremote starts', async () => {
    const original = path.join(root, 'snapshot-case.py');
    await fs.writeFile(original, 'before\n');
    const runner = baseRunner();
    const run = runner.run.bind(runner);
    let captured = '';
    let staged = '';
    runner.run = async (cmd, argv, options) => {
      if (argv[2] === 'fs' && argv[3] === 'cp') {
        staged = argv[4] ?? '';
        await fs.writeFile(original, 'after\n');
        captured = await fs.readFile(staged, 'utf8');
      }
      return run(cmd, argv, options);
    };
    const h = harness({}, runner);
    const { envelope } = await call(h, 'mpy_put', { source: original, port: 'COM250' });
    expect(envelope.data?.executed).toBe(true);
    expect(captured).toBe('before\n');
    await expect(fs.stat(staged)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('warns that main.py runs on boot, and chains only the fixed reset', async () => {
    const main = path.join(folder, 'main.py');
    const h = harness();
    const { envelope } = await call(h, 'mpy_put', {
      source: main,
      port: 'COM250',
      reset: true,
      confirm: true,
    });
    expect(String(envelope.data?.notes)).toContain('runs automatically on every boot');
    const argv = deviceCalls(h)[0] ?? [];
    expect(argv.filter((a) => a === '+')).toHaveLength(1);
    expect(argv.slice(argv.indexOf('+') + 1, argv.indexOf('+') + 3)).toEqual([
      'exec',
      '--no-follow',
    ]);
  });

  it('treats a local file literally named + as a path, never a separator', async () => {
    const plus = path.join(root, '+');
    await fs.writeFile(plus, 'x');
    const h = harness();
    await call(h, 'mpy_put', { source: plus, port: 'COM250' });
    expect(deviceCalls(h)[0]).not.toContain('+');
    expect(deviceCalls(h)[0]?.find((arg) => path.basename(arg) === '+')).toContain(
      'embedded-mcp-copy-',
    );
  });

  it('refuses a local file whose name would reach the board as Python', async () => {
    const quoted = path.join(root, "it's.py");
    await fs.writeFile(quoted, 'x');
    const h = harness();
    const { envelope } = await call(h, 'mpy_put', { source: quoted, port: 'COM250' });
    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
    expect(deviceCalls(h)).toEqual([]);
    expect(h.ports.calls).toEqual([]);
  });

  it('refuses such a name anywhere inside a folder, even in a dry run', async () => {
    const top = path.join(root, 'quoted-tree');
    await fs.mkdir(path.join(top, 'lib'), { recursive: true });
    await fs.writeFile(path.join(top, 'lib', "it's.py"), 'x');
    for (const dryRun of [true, false]) {
      const h = harness();
      const { envelope } = await call(h, 'mpy_put', { source: top, port: 'COM250', dryRun });
      expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
      expect(envelope.error?.message).toContain("lib/it's.py");
      expect(deviceCalls(h)).toEqual([]);
    }
  });

  it.each(['+', ':+', '-r', '../boot.py', 'a:b', "a'b", 'a"b'])(
    'refuses the destination %j before any lease',
    async (destination) => {
      const h = harness();
      const { envelope } = await call(h, 'mpy_put', {
        source: script,
        destination,
        port: 'COM250',
        confirm: true,
      });
      expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
      expect(h.ports.calls).toEqual([]);
    },
  );

  it('refuses a source outside the project roots', async () => {
    const h = harness();
    const { envelope } = await call(h, 'mpy_put', {
      source: path.join(outside, 'id_rsa'),
      port: 'COM250',
    });
    expect(envelope.error?.code).toBe('PATH_NOT_ALLOWED');
    expect(deviceCalls(h)).toEqual([]);
  });

  it('refuses a folder holding a link that leads outside the project roots', async () => {
    const trapped = path.join(root, 'trapped');
    await fs.mkdir(trapped);
    await makeDirLink(outside, path.join(trapped, 'escape'));
    const h = harness();
    const { envelope } = await call(h, 'mpy_put', { source: trapped, port: 'COM250' });
    expect(envelope.error?.code).toBe('PATH_NOT_ALLOWED');
    expect(deviceCalls(h)).toEqual([]);
  });

  it('refuses a link back to a parent, which would recurse forever', async () => {
    const looped = path.join(root, 'looped');
    await fs.mkdir(looped);
    await makeDirLink(looped, path.join(looped, 'self'));
    const h = harness();
    const { envelope } = await call(h, 'mpy_put', { source: looped, port: 'COM250' });
    expect(envelope.error?.code).toBe('PATH_NOT_ALLOWED');
    expect(envelope.error?.message).toContain('link to a directory');
  });

  it('turns a full board into SIZE_OVERFLOW and still releases the port', async () => {
    const h = harness({ code: 1, stderr: 'mpremote: cp: a.py: No space left on device.' });
    const { envelope } = await call(h, 'mpy_put', { source: script, port: 'COM250' });
    expect(envelope.error?.code).toBe('SIZE_OVERFLOW');
    expect(h.ports.calls[0]?.released).toBe(true);
  });

  it('refuses both a port and a drive', async () => {
    const h = harness();
    const { envelope } = await call(h, 'mpy_put', {
      source: script,
      port: 'COM250',
      drive: 'E:\\',
    });
    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
  });
});

describe('mpy_put to a CircuitPython drive', () => {
  function driveHarness(onCopy?: (from: string, to: string) => Promise<void>) {
    const volume = volumeCandidates(buildOsInfo(HOST, { env: { USER: 'user' } }))[0] ?? '';
    const copies: string[] = [];
    const h = createHarness({
      projectRoots: [root],
      drive: driveOptions(
        {
          readFile: async (file) => {
            if (file.startsWith(volume)) return fixture('boot_out-circuitpython.handwritten.txt');
            throw new Error('missing');
          },
          stat: async (file) => ({ isDirectory: () => file === volume }),
          mkdir: async () => undefined,
          copyFile: async (from, to) => {
            await onCopy?.(from, to);
            copies.push(to);
          },
          flush: async () => undefined,
        },
        5_000,
      ),
    });
    return { h, volume, copies };
  }

  it('copies without mpremote, and warns that code.py restarts the board', async () => {
    const code = path.join(root, 'code.py');
    await fs.writeFile(code, 'print(1)\n');
    const { h, volume, copies } = driveHarness();
    const { envelope } = await call(h, 'mpy_put', { source: code, drive: volume, confirm: true });
    expect(envelope.ok).toBe(true);
    expect(envelope.data?.via).toBe('drive');
    expect(copies).toHaveLength(1);
    expect(String(envelope.data?.notes)).toContain('reloads');
    expect(h.runner.calls).toEqual([]);
    expect(h.ports.calls[0]?.options.suspendSessions).toBe(false);
  });

  it('copies from a private snapshot and removes it after the drive write', async () => {
    const original = path.join(root, 'drive-snapshot.py');
    await fs.writeFile(original, 'before\n');
    let staged = '';
    let captured = '';
    const { h, volume } = driveHarness(async (from) => {
      staged = from;
      await fs.writeFile(original, 'after\n');
      captured = await fs.readFile(from, 'utf8');
    });
    const { envelope } = await call(h, 'mpy_put', { source: original, drive: volume });
    expect(envelope.ok).toBe(true);
    expect(envelope.data?.executed).toBe(true);
    expect(captured).toBe('before\n');
    await expect(fs.stat(staged)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('copies a file with a quote in its name, because a drive write never reaches Python', async () => {
    const quoted = path.join(root, "drive's.py");
    await fs.writeFile(quoted, 'x');
    const { h, volume, copies } = driveHarness();
    const { envelope } = await call(h, 'mpy_put', { source: quoted, drive: volume });
    expect(envelope.ok).toBe(true);
    expect(copies).toHaveLength(1);
  });

  it('never picks the only mounted drive by itself', async () => {
    const { h, copies } = driveHarness();
    const { envelope } = await call(h, 'mpy_put', { source: script });
    expect(envelope.ok).toBe(false);
    expect(copies).toEqual([]);
  });

  it('refuses a drive that was not detected', async () => {
    const { h, copies } = driveHarness();
    const { envelope } = await call(h, 'mpy_put', { source: script, drive: 'Q:\\nope' });
    expect(envelope.error?.code).toBe('PORT_NOT_FOUND');
    expect(copies).toEqual([]);
  });

  it('points mpy_run at code.py rather than trying mpremote against CircuitPython', async () => {
    const { h } = driveHarness();
    const { envelope } = await call(h, 'mpy_run', { confirm: true, code: 'print(1)' });
    expect(envelope.error?.code).toBe('UNSUPPORTED_PLATFORM');
    expect(envelope.error?.remediation?.join(' ')).toContain('code.py');
  });
});

describe('mpy_run', () => {
  it('tells the caller that the code is unfiltered, and is gated as a device write', () => {
    const { tools } = harness();
    const run = tools.get('mpy_run')?.config;
    expect(run?.description).toContain('can do anything Python can');
    expect(run?.description).toContain('deleting files and writing registers');
    expect(run?.annotations?.destructiveHint).toBe(true);
    const schema = run?.inputSchema as { shape: object } | undefined;
    expect(Object.keys(schema?.shape ?? {})).toEqual(expect.arrayContaining(['dryRun', 'confirm']));
  });

  it('returns the output of a script that finished', async () => {
    const h = harness({ stdout: 'hi\r\n' });
    const { envelope, summary } = await call(h, 'mpy_run', {
      file: script,
      port: 'COM250',
      confirm: true,
    });
    expect(deviceCalls(h)).toEqual([['connect', 'COM250', 'run', script]]);
    expect(envelope.data).toMatchObject({ completed: true, output: 'hi\r\n' });
    expect(summary).toContain('finished');
    expect(h.ports.calls[0]).toMatchObject({ purpose: 'flash', released: true });
  });

  it('returns a traceback as a result naming the local file, not a tool failure', async () => {
    const h = harness({ code: 1, stdout: fixture('run-traceback.handwritten.txt') });
    const { envelope, summary } = await call(h, 'mpy_run', {
      file: script,
      port: 'COM250',
      confirm: true,
    });
    expect(envelope.ok).toBe(true);
    expect(envelope.data?.completed).toBe(false);
    expect(envelope.data?.exception).toEqual({ type: 'ValueError', message: 'bad value' });
    expect(envelope.data?.diagnostics).toEqual([
      expect.objectContaining({ file: script, line: 3, code: 'ValueError' }),
    ]);
    expect(summary).toContain(`raised ValueError at ${script}:3`);
  });

  it('labels a snippet’s traceback as the snippet', async () => {
    const h = harness({ code: 1, stdout: fixture('run-syntax-error.handwritten.txt') });
    const { envelope } = await call(h, 'mpy_run', { confirm: true, code: 'def (', port: 'COM250' });
    expect(envelope.data?.diagnostics).toEqual([
      expect.objectContaining({ file: '<snippet>', line: 1 }),
    ]);
  });

  it('treats a non-zero exit with no traceback as mpremote failing', async () => {
    const h = harness({ code: 1, stderr: fixture('sim-silent-device.stderr.txt') });
    const { envelope } = await call(h, 'mpy_run', {
      confirm: true,
      code: 'print(1)',
      port: 'COM250',
    });
    expect(envelope.error?.code).toBe('TARGET_NOT_FOUND');
  });

  it('reports the output so far on a timeout, and that the script keeps running', async () => {
    const runner = baseRunner();
    const run = runner.run.bind(runner);
    runner.run = async (cmd, args, options = {}) => {
      if (args[2] !== 'run') return run(cmd, args, options);
      options.onLine?.('tick 1', 'stdout');
      options.onLine?.('tick 2', 'stdout');
      options.onLine?.('noise on stderr', 'stderr');
      throw new EmbeddedError('TIMEOUT', 'mpremote did not finish');
    };
    const h = createHarness({ cliPath, projectRoots: [root], runner });
    const { envelope, summary } = await call(h, 'mpy_run', {
      file: script,
      confirm: true,
      port: 'COM250',
      timeoutSeconds: 2,
    });
    expect(envelope.ok).toBe(true);
    expect(envelope.data).toMatchObject({
      timedOut: true,
      completed: false,
      stillRunningOnBoard: true,
      output: 'tick 1\ntick 2\n',
    });
    expect(summary).toContain('still running on the board');
    expect(summary).toContain('tick 2');
    expect(h.ports.calls[0]?.released).toBe(true);
  });

  it('passes the caller’s timeout to the runner, so a loop cannot hang the tool', async () => {
    const h = harness();
    await call(h, 'mpy_run', {
      confirm: true,
      code: 'print(1)',
      port: 'COM250',
      timeoutSeconds: 7,
    });
    const sent = h.runner.calls.find((c) => c.args[2] === 'exec');
    expect(sent?.options.timeoutMs).toBe(7000);
  });

  it('applies a timeout even when none was asked for', async () => {
    const h = harness();
    await call(h, 'mpy_run', { confirm: true, code: 'print(1)', port: 'COM250' });
    expect(h.runner.calls.find((c) => c.args[2] === 'exec')?.options.timeoutMs).toBe(30_000);
  });

  it('returns at once for follow: false, and says the script is running', async () => {
    const h = harness();
    const { envelope, summary } = await call(h, 'mpy_run', {
      file: script,
      confirm: true,
      port: 'COM250',
      follow: false,
    });
    expect(deviceCalls(h)).toEqual([['connect', 'COM250', 'run', '--no-follow', script]]);
    expect(envelope.data?.stillRunningOnBoard).toBe(true);
    expect(summary).toContain('still running on the board');
  });

  it('dry-runs without a lease', async () => {
    const h = harness();
    const { envelope } = await call(h, 'mpy_run', {
      code: 'print(1)',
      port: 'COM250',
      dryRun: true,
    });
    expect(envelope.data?.executed).toBe(false);
    expect(h.ports.calls).toEqual([]);
    expect(deviceCalls(h)).toEqual([]);
  });

  it.each([
    ['neither', {}],
    ['both', { file: 'a.py', code: 'print(1)' }],
  ])('needs exactly one of file and code: %s', async (_label, args) => {
    const h = harness();
    const { envelope } = await call(h, 'mpy_run', { confirm: true, ...args, port: 'COM250' });
    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
  });

  it('refuses a file that is not Python, and one outside the roots', async () => {
    const data = path.join(root, 'data.bin');
    await fs.writeFile(data, 'x');
    const h = harness();
    const wrong = await call(h, 'mpy_run', { file: data, port: 'COM250', confirm: true });
    expect(wrong.envelope.error?.code).toBe('INVALID_ARGUMENT');
    const away = await call(h, 'mpy_run', {
      file: path.join(outside, 'id_rsa'),
      port: 'COM250',
      confirm: true,
    });
    expect(away.envelope.error?.code).toBe('PATH_NOT_ALLOWED');
  });

  it.each(['+', '-c'])('refuses the snippet %j', async (code) => {
    const h = harness();
    const { envelope } = await call(h, 'mpy_run', { confirm: true, code, port: 'COM250' });
    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
    expect(deviceCalls(h)).toEqual([]);
  });
});

describe('with a monitor open on the port', () => {
  function leaseHarness(reply: FakeReply) {
    const runner = baseRunner();
    runner.on('mpremote', ['connect', 'COM250']).reply(reply);
    const h = createHarness({ cliPath, projectRoots: [root], runner });
    const sessions = new SerialSessionManager({
      config: ConfigSchema.parse({}),
      logger: silentLogger(),
      backends: [new FakeSerialBackend()],
      sleep: async () => {},
    });
    const coordinator = new PortCoordinator({
      logger: silentLogger(),
      os: buildOsInfo('win32'),
      sessions,
    });
    h.ctx.serial = sessions;
    h.ctx.ports = coordinator;
    const during: string[] = [];
    const run = runner.run.bind(runner);
    runner.run = async (cmd, args, options) => {
      if (args[0] === 'connect') during.push(...sessions.list().map((s) => s.state));
      return run(cmd, args, options);
    };
    return { h, sessions, coordinator, during };
  }

  it.each([
    ['mpy_run', () => ({ confirm: true, code: 'print(1)', port: 'COM250' })],
    ['mpy_put', () => ({ source: script, port: 'COM250' })],
    ['mpy_info', () => ({ port: 'COM250' })],
    ['mpy_ls', () => ({ port: 'COM250' })],
  ])('%s suspends it and gives it back', async (tool, args) => {
    const { h, sessions, coordinator, during } = leaseHarness({ stdout: '' });
    const monitor = await sessions.open('COM250', { baud: 115_200 });
    const { envelope, summary } = await call(h, tool, args());
    expect(envelope.ok).toBe(true);
    expect(during).toContain('suspended');
    expect(sessions.list()[0]?.state).toBe('open');
    expect(envelope.data?.suspendedSessions).toEqual([
      { sessionId: monitor.sessionId, stateAfter: 'open' },
    ]);
    expect(summary).toContain('resumed');
    expect(coordinator.status()).toEqual([]);
    await sessions.closeAll();
  });

  it('gives it back when the command fails', async () => {
    const { h, sessions } = leaseHarness({ code: 1, stderr: 'mpremote: boom' });
    await sessions.open('COM250', { baud: 115_200 });
    await call(h, 'mpy_run', { confirm: true, code: 'print(1)', port: 'COM250' });
    expect(sessions.list()[0]?.state).toBe('open');
    await sessions.closeAll();
  });
});

describe('two CircuitPython drives mounted at once (macOS naming)', () => {
  const first = '/Volumes/CIRCUITPY';
  const second = '/Volumes/CIRCUITPY 1';

  function twoBoards(only?: string) {
    const copies: string[] = [];
    const mounts = only ? [only] : [first, second];
    const h = createHarness({
      projectRoots: [root],
      drive: driveOptions({
        readdir: async (dir) => {
          if (dir === '/Volumes') {
            return mounts.map((m) => ({ name: path.posix.basename(m) })) as never;
          }
          return [{ name: 'code.py', isDirectory: () => false }] as never;
        },
        readFile: async (file) => {
          const board = file.startsWith(second) ? 'feather' : 'pico';
          if (mounts.some((m) => file === `${m}/boot_out.txt`)) {
            return `Adafruit CircuitPython 9.2.1 on 2025-01-01; x\nBoard ID:${board}\n`;
          }
          throw new Error('missing');
        },
        stat: async (file) => {
          if (!mounts.some((m) => file.startsWith(m))) throw new Error('missing');
          return { isDirectory: () => true };
        },
        mkdir: async () => undefined,
        copyFile: async (_from, to) => {
          copies.push(to);
        },
        flush: async () => undefined,
      }),
    });
    h.ctx.os = buildOsInfo('darwin', { env: { PATH: '' } });
    return { h, copies };
  }

  it('refuses to list either board unasked, and names both with their board ids', async () => {
    const { h } = twoBoards();
    const { envelope } = await call(h, 'mpy_ls', {});
    expect(envelope.error?.code).toBe('PORT_AMBIGUOUS');
    const text = JSON.stringify(envelope.error?.remediation);
    expect(text).toContain(first);
    expect(text).toContain(second);
    expect(text).toContain('feather');
  });

  it('writes nothing when no drive is named, so the wrong board is never chosen', async () => {
    const { h, copies } = twoBoards();
    const { envelope } = await call(h, 'mpy_put', { source: script });
    expect(envelope.ok).toBe(false);
    expect(copies).toEqual([]);
  });

  it('writes only to the second board when it is named, and says which drive it used', async () => {
    const { h, copies } = twoBoards();
    const { envelope } = await call(h, 'mpy_put', { source: script, drive: second });
    expect(envelope.ok).toBe(true);
    expect(envelope.data?.drive).toBe(second);
    expect(copies.every((c) => c.startsWith(`${second}/`))).toBe(true);
  });

  it('tells the caller which drive a listing took when it was left to choose', async () => {
    const { h } = twoBoards(second);
    const { envelope, summary } = await call(h, 'mpy_ls', {});
    expect(envelope.data?.target).toBe(second);
    expect(summary).toContain(second);
  });

  it('adds no note when the caller named the drive', async () => {
    const { h } = twoBoards();
    const { envelope } = await call(h, 'mpy_ls', { drive: first });
    expect(envelope.data?.notes).toEqual([]);
  });
});

describe('the confirmation gate on code that runs unfiltered', () => {
  it('refuses both file and code without confirm, but allows dry runs', async () => {
    const h = harness();
    const refused = await call(h, 'mpy_run', { code: 'print(1)', port: 'COM250' });
    expect(refused.envelope.error?.code).toBe('CONFIRMATION_REQUIRED');
    expect(deviceCalls(h)).toEqual([]);

    const dry = await call(h, 'mpy_run', { code: 'print(1)', port: 'COM250', dryRun: true });
    expect(dry.envelope.error).toBeUndefined();

    const file = await call(h, 'mpy_run', { file: script, port: 'COM250' });
    expect(file.envelope.error?.code).toBe('CONFIRMATION_REQUIRED');
    const fileDry = await call(h, 'mpy_run', { file: script, port: 'COM250', dryRun: true });
    expect(fileDry.envelope.error).toBeUndefined();
    expect(deviceCalls(h)).toEqual([]);
  });

  it.each([
    ['boot.py', undefined],
    ['main.py', undefined],
    ['code.py', undefined],
    ['code.txt', undefined],
    ['main.txt', undefined],
    ['other.txt', '/boot.py'],
  ])('refuses mpy_put of %s (to %s) without confirm', async (name, destination) => {
    const dir = await fs.mkdtemp(path.join(root, 'boot-'));
    const source = path.join(dir, name);
    await fs.writeFile(source, 'print(1)\n');
    const h = harness();
    const { envelope } = await call(h, 'mpy_put', {
      source,
      ...(destination ? { destination } : {}),
      port: 'COM250',
    });
    expect(envelope.error?.code).toBe('CONFIRMATION_REQUIRED');
    expect(deviceCalls(h)).toEqual([]);
  });

  it('does not gate an ordinary file copy', async () => {
    const h = harness();
    const { envelope } = await call(h, 'mpy_put', { source: script, port: 'COM250' });
    expect(envelope.error?.code).not.toBe('CONFIRMATION_REQUIRED');
  });

  // Each of these lands as a boot file once the path is normalised on the way to the
  // board or the disk, and each got past a check of the raw text.
  it.each(['code.py/.', 'main.py//', 'boot.py/./', ':main.py/.', 'main.py.', 'MAIN.PY'])(
    'refuses a destination of %s, which lands as a boot file',
    async (destination) => {
      const h = harness();
      const { envelope } = await call(h, 'mpy_put', {
        source: script,
        destination,
        port: 'COM250',
      });
      expect(envelope.error?.code).toBe('CONFIRMATION_REQUIRED');
      expect(deviceCalls(h)).toEqual([]);
    },
  );

  it('refuses a source named with a Windows stream suffix, which resolves to main.py', async () => {
    const h = harness();
    const source = path.join(root, 'main.py::$DATA');
    const { envelope } = await call(h, 'mpy_put', { source, port: 'COM250' });
    expect(envelope.error?.code).toBe('CONFIRMATION_REQUIRED');
    expect(deviceCalls(h)).toEqual([]);
  });

  it('refuses a folder whose files land on a boot path, such as one named flash', async () => {
    const dir = await fs.mkdtemp(path.join(root, 'tree-'));
    const flash = path.join(dir, 'flash');
    await fs.mkdir(path.join(flash, 'lib'), { recursive: true });
    await fs.writeFile(path.join(flash, 'lib', 'util.py'), 'x = 1\n');
    await fs.writeFile(path.join(flash, 'main.py'), 'print(1)\n');
    const h = harness();
    const { envelope } = await call(h, 'mpy_put', {
      source: flash,
      destination: '/',
      port: 'COM250',
    });
    expect(envelope.error?.code).toBe('CONFIRMATION_REQUIRED');
    expect(envelope.error?.details).toMatchObject({ files: ['flash/main.py'] });
    expect(deviceCalls(h)).toEqual([]);

    const confirmed = await call(h, 'mpy_put', {
      source: flash,
      destination: '/',
      port: 'COM250',
      confirm: true,
      dryRun: true,
    });
    expect(confirmed.envelope.error).toBeUndefined();
  });

  it('judges a folder by where each file lands, not by its names alone', async () => {
    const dir = await fs.mkdtemp(path.join(root, 'where-'));
    const app = path.join(dir, 'app');
    await fs.mkdir(path.join(app, 'lib'), { recursive: true });
    await fs.writeFile(path.join(app, 'main.py'), 'print(1)\n');
    await fs.writeFile(path.join(app, 'lib', 'main.py'), 'print(2)\n');
    const h = harness();
    // Under its own name the file lands at /app/main.py, which no board runs.
    const ownName = await call(h, 'mpy_put', { source: app, port: 'COM250', dryRun: true });
    expect(ownName.envelope.error).toBeUndefined();
    // As a new /flash it may land at /flash/main.py, which a pyboard runs at boot.
    const asFlash = await call(h, 'mpy_put', {
      source: app,
      destination: '/flash',
      port: 'COM250',
    });
    expect(asFlash.envelope.error?.code).toBe('CONFIRMATION_REQUIRED');
    expect(asFlash.envelope.error?.details).toMatchObject({ files: ['flash/main.py'] });
  });

  it('does not gate a folder of ordinary files', async () => {
    const dir = await fs.mkdtemp(path.join(root, 'plain-'));
    await fs.writeFile(path.join(dir, 'util.py'), 'x = 1\n');
    const h = harness();
    const { envelope } = await call(h, 'mpy_put', { source: dir, port: 'COM250', dryRun: true });
    expect(envelope.error).toBeUndefined();
  });

  it('refuses a link whose target is main.py, where links can be made', async (ctx) => {
    const dir = await fs.mkdtemp(path.join(root, 'link-'));
    await fs.writeFile(path.join(dir, 'main.py'), 'print(1)\n');
    const link = path.join(dir, 'run.py');
    try {
      await fs.symlink(path.join(dir, 'main.py'), link);
    } catch {
      ctx.skip('This host cannot create symlinks without extra rights.');
    }
    const h = harness();
    const { envelope } = await call(h, 'mpy_put', { source: link, port: 'COM250' });
    expect(envelope.error?.code).toBe('CONFIRMATION_REQUIRED');
    expect(deviceCalls(h)).toEqual([]);
  });
});
