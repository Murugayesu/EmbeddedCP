/** Finding mpremote on each OS, the `python -m` fallback, and the doctor. */

import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { micropythonDoctor } from '../../../../src/adapters/micropython/doctor.js';
import { micropythonAdapter } from '../../../../src/adapters/micropython/index.js';
import { OutputTail } from '../../../../src/adapters/micropython/parse.js';
import { runtimeFor } from '../../../../src/adapters/micropython/runtime.js';
import {
  installSteps,
  MPREMOTE,
  mpremoteModuleSpec,
  parseMpremoteVersion,
} from '../../../../src/adapters/micropython/specs.js';
import { EmbeddedError } from '../../../../src/core/errors.js';
import { silentLogger } from '../../../../src/core/logging.js';
import type { OsInfo } from '../../../../src/core/os/platform.js';
import { buildOsInfo } from '../../../../src/core/os/platform.js';
import { markResolved, RealProcessRunner } from '../../../../src/core/process/runner.js';
import { ToolchainLocator } from '../../../../src/core/toolchain/locator.js';
import { FakeProcessRunner } from '../../../helpers/fake-runner.js';
import {
  baseRunner,
  createHarness,
  fixture,
  HOST,
  NO_DRIVES,
  stubBinary,
  tempDir,
} from './helpers.js';

const WIN_ENV = {
  APPDATA: 'C:\\Users\\alice\\AppData\\Roaming',
  LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local',
  SystemRoot: 'C:\\Windows',
};

let root: string;

beforeAll(async () => {
  root = await tempDir('emcp-mpy-specs-');
});

afterAll(async () => {
  const fs = await import('node:fs/promises');
  await fs.rm(root, { recursive: true, force: true });
});

describe('candidates', () => {
  it('covers pip, uv and pipx on Windows with backslash paths', () => {
    const os = buildOsInfo('win32', { homeDir: 'C:\\Users\\alice', env: WIN_ENV });
    const paths = MPREMOTE.candidates(os);
    expect(paths).toContain('C:\\Users\\alice\\.local\\bin\\mpremote.exe');
    expect(paths).toContain(
      'C:\\Users\\alice\\AppData\\Roaming\\Python\\Python312\\Scripts\\mpremote.exe',
    );
    expect(paths).toContain(
      'C:\\Users\\alice\\AppData\\Local\\Programs\\Python\\Python311\\Scripts\\mpremote.exe',
    );
    expect(paths).toContain('C:\\Users\\alice\\pipx\\venvs\\mpremote\\Scripts\\mpremote.exe');
  });

  it('covers Homebrew, /usr/bin and pipx on Linux and macOS', () => {
    for (const platform of ['linux', 'darwin'] as const) {
      const paths = MPREMOTE.candidates(buildOsInfo(platform, { homeDir: '/home/alice' }));
      expect(paths).toContain('/home/alice/.local/bin/mpremote');
      expect(paths).toContain('/opt/homebrew/bin/mpremote');
      expect(paths).toContain('/usr/bin/mpremote');
      expect(paths).toContain('/home/alice/.local/share/pipx/venvs/mpremote/bin/mpremote');
    }
  });

  it('finds a pip-installed mpremote in the python.org framework on macOS only', () => {
    const framework = '/Library/Frameworks/Python.framework/Versions/Current/bin/mpremote';
    expect(MPREMOTE.candidates(buildOsInfo('darwin', { homeDir: '/Users/alice' }))).toContain(
      framework,
    );
    expect(MPREMOTE.candidates(buildOsInfo('linux', { homeDir: '/home/alice' }))).not.toContain(
      framework,
    );
  });

  it('scans the per-version pip directory on macOS', () => {
    const os = buildOsInfo('darwin', { homeDir: '/Users/alice' });
    expect(MPREMOTE.versionedCandidates?.(os)).toEqual([
      { root: '/Users/alice/Library/Python', subdir: ['bin'], binaryNames: ['mpremote'] },
    ]);
  });

  it('looks for interpreters on every OS for the module fallback', () => {
    const win = buildOsInfo('win32', { homeDir: 'C:\\Users\\alice', env: WIN_ENV });
    const linux = buildOsInfo('linux');
    const spec = (os: OsInfo) => mpremoteModuleSpec({ os, runner: new FakeProcessRunner() });
    expect(spec(win).candidates(win)).toContain('C:\\Windows\\py.exe');
    expect(spec(linux).candidates(linux)).toContain('/usr/bin/python3');
    expect(spec(linux).versionArgs).toEqual(['-m', 'mpremote', 'version']);
  });
});

describe('parseMpremoteVersion', () => {
  it('reads the real output', () => {
    expect(parseMpremoteVersion(fixture('version.stdout.txt'))).toBe('1.29.0');
  });
});

describe('the python -m fallback', () => {
  async function pythonOnPath() {
    const python = await stubBinary(root, 'python3');
    const runner = new FakeProcessRunner()
      .on('python3', ['-m', 'mpremote', 'version'])
      .reply({ stdout: 'mpremote 1.29.0\n' });
    const h = createHarness({ runner });
    const env = { PATH: path.dirname(python) };
    const os = buildOsInfo(HOST, { env, homeDir: root });
    h.ctx.os = os;
    h.ctx.locator = new ToolchainLocator({ os, runner, logger: silentLogger() });
    return h;
  }

  it('runs mpremote through an interpreter that has the module', async () => {
    const h = await pythonOnPath();
    const cli = await runtimeFor(h.ctx).locate();
    expect(cli?.prefix).toEqual(['-m', 'mpremote']);
    expect(cli?.version).toBe('1.29.0');
    await runtimeFor(h.ctx).spawn(
      cli as NonNullable<typeof cli>,
      ['connect', 'COM250', 'repl'],
      {},
    );
    expect(h.runner.lastArgs()).toEqual(['-m', 'mpremote', 'connect', 'COM250', 'repl']);
  });

  it('guards a module run the same way as a script', async () => {
    const h = await pythonOnPath();
    const cli = await runtimeFor(h.ctx).locate();
    expect(() => runtimeFor(h.ctx).spawn(cli as NonNullable<typeof cli>, [], {})).toThrow(
      /explicit port/,
    );
  });

  it('never replaces an MPREMOTE_PATH the user named that does not work', async () => {
    const python = await stubBinary(root, 'python3');
    const runner = new FakeProcessRunner()
      .on('python3', ['-m', 'mpremote', 'version'])
      .reply({ stdout: 'mpremote 1.29.0\n' });
    const h = createHarness({ runner });
    const env = { PATH: path.dirname(python), MPREMOTE_PATH: path.join(root, 'absent.exe') };
    const os = buildOsInfo(HOST, { env, homeDir: root });
    h.ctx.os = os;
    h.ctx.locator = new ToolchainLocator({ os, runner, logger: silentLogger() });
    expect(await runtimeFor(h.ctx).locate()).toBeUndefined();
  });
});

describe('installSteps', () => {
  it('differs per OS and always names the override', () => {
    const win = installSteps(buildOsInfo('win32')).join(' ');
    const mac = installSteps(buildOsInfo('darwin')).join(' ');
    const linux = installSteps(buildOsInfo('linux')).join(' ');
    expect(win).toContain('py -m pip install --user mpremote');
    expect(mac).toContain('brew install pipx');
    expect(linux).toContain('dialout');
    for (const steps of [win, mac, linux]) expect(steps).toContain('MPREMOTE_PATH');
  });
});

describe('the doctor', () => {
  it('fails with install steps when mpremote is missing and no drive is mounted', async () => {
    const h = createHarness();
    const report = await micropythonDoctor(h.ctx, {}, NO_DRIVES);
    expect(report.status).toBe('unusable');
    expect(report.checks.find((c) => c.id === 'mpremote')?.remediation?.length).toBeGreaterThan(0);
  });

  it('reports a found mpremote, and opens no port doing so', async () => {
    const cliPath = await stubBinary(root, 'mpremote');
    const h = createHarness({ cliPath, projectRoots: [root], runner: baseRunner() });
    const report = await micropythonDoctor(h.ctx, {}, NO_DRIVES);
    expect(report.scope).toBe('micropython');
    expect(report.checks.find((c) => c.id === 'mpremote')?.status).toBe('ok');
    expect(h.runner.calls.every((c) => c.args[0] === 'version')).toBe(true);
    expect(report.status).toBe('ok');
  });
});

describe('the adapter', () => {
  it('claims its id and prefix, and discovery never throws without mpremote', async () => {
    expect(micropythonAdapter.id).toBe('micropython');
    expect(micropythonAdapter.toolPrefixes).toEqual(['mpy_']);
    const report = await micropythonAdapter.discover(createHarness().ctx);
    expect(report.missing).toEqual(['mpremote']);
  });
});

describe('a script that never returns, against the real process runner', () => {
  it('keeps output printed before the kill, which the runner’s TIMEOUT error does not carry', async () => {
    const tail = new OutputTail(1000);
    const forever = "console.log('tick');setInterval(()=>console.log('tick'),20)";
    let caught: unknown;
    const started = Date.now();
    try {
      await new RealProcessRunner().run(markResolved(process.execPath), ['-e', forever], {
        timeoutMs: 700,
        onLine: (line, stream) => {
          if (stream === 'stdout') tail.push(line);
        },
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(EmbeddedError);
    expect((caught as EmbeddedError).code).toBe('TIMEOUT');
    expect(tail.toString()).toContain('tick');
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 15_000);
});

describe('the macOS system python', () => {
  const STUB = '/usr/bin/python3';
  const mac = buildOsInfo('darwin', { homeDir: '/Users/alice' });
  const noTools = { exists: async () => false };
  const toolsFile = { exists: async () => true };
  const python = /python3?$/;

  function runnerWith(xcodeSelectExit: number | 'absent'): FakeProcessRunner {
    const runner = new FakeProcessRunner()
      .on('xcode-select', ['-p'])
      .reply({ code: xcodeSelectExit === 'absent' ? 1 : xcodeSelectExit })
      .on(python, ['-m', 'mpremote', 'version'])
      .reply({ stdout: 'mpremote 1.29.0\n' });
    return runner;
  }
  const ranStub = (r: FakeProcessRunner) => r.calls.some((c) => c.command === STUB);

  it('lists Homebrew and the python.org framework before /usr/bin/python3', () => {
    const paths = mpremoteModuleSpec({ os: mac, runner: runnerWith(0) }).candidates(mac);
    expect(paths).toEqual([
      '/opt/homebrew/bin/python3',
      '/usr/local/bin/python3',
      '/Library/Frameworks/Python.framework/Versions/Current/bin/python3',
      STUB,
    ]);
  });

  it('keeps the Linux list as it was, with no probe override', () => {
    const linux = buildOsInfo('linux');
    const spec = mpremoteModuleSpec({ os: linux, runner: runnerWith(0) });
    expect(spec.candidates(linux)).toEqual([
      '/opt/homebrew/bin/python3',
      '/usr/local/bin/python3',
      '/usr/bin/python3',
    ]);
    expect(spec.probeVersion).toBeUndefined();
  });

  it('keeps the Windows list as it was, with no probe override', () => {
    const win = buildOsInfo('win32', { env: WIN_ENV });
    const spec = mpremoteModuleSpec({ os: win, runner: runnerWith(0) });
    expect(spec.candidates(win)[0]).toBe('C:\\Windows\\py.exe');
    expect(spec.probeVersion).toBeUndefined();
  });

  it('never runs /usr/bin/python3 when the Command Line Tools are absent', async () => {
    const runner = runnerWith(2);
    const spec = mpremoteModuleSpec({ os: mac, runner, ...noTools });
    await expect(spec.probeVersion?.(STUB)).rejects.toThrow(/Command Line Tools/);
    expect(ranStub(runner)).toBe(false);
    expect(runner.calls.map((c) => c.command)).toEqual(['/usr/bin/xcode-select']);
    expect(runner.calls[0]?.args).toEqual(['-p']);
  });

  it('refuses the stub reached through a symlink as well', async () => {
    const runner = runnerWith(2);
    const spec = mpremoteModuleSpec({
      os: mac,
      runner,
      ...noTools,
      realpath: async () => STUB,
    });
    await expect(spec.probeVersion?.('/usr/local/bin/python3')).rejects.toThrow();
    expect(runner.calls.some((c) => c.command === '/usr/local/bin/python3')).toBe(false);
  });

  it('uses /usr/bin/python3 when the Command Line Tools python exists, without asking xcode-select', async () => {
    const runner = runnerWith(2);
    const spec = mpremoteModuleSpec({ os: mac, runner, ...toolsFile });
    expect(await spec.probeVersion?.(STUB)).toBe('1.29.0');
    expect(runner.calls.map((c) => c.command)).toEqual([STUB]);
  });

  it('uses /usr/bin/python3 with full Xcode only, where xcode-select succeeds', async () => {
    const runner = runnerWith(0);
    const spec = mpremoteModuleSpec({ os: mac, runner, ...noTools });
    expect(await spec.probeVersion?.(STUB)).toBe('1.29.0');
    expect(runner.calls.map((c) => c.command)).toEqual(['/usr/bin/xcode-select', STUB]);
  });

  it('treats an xcode-select that cannot start as no tools', async () => {
    const runner = new FakeProcessRunner()
      .on('xcode-select')
      .reply({ throws: new Error('ENOENT') });
    const spec = mpremoteModuleSpec({ os: mac, runner, ...noTools });
    await expect(spec.probeVersion?.(STUB)).rejects.toThrow();
    expect(ranStub(runner)).toBe(false);
  });

  it('asks xcode-select once per discovery however many routes reach the stub', async () => {
    const runner = runnerWith(2);
    const spec = mpremoteModuleSpec({ os: mac, runner, ...noTools });
    await expect(spec.probeVersion?.(STUB)).rejects.toThrow();
    await expect(spec.probeVersion?.('/usr/bin/./python3')).rejects.toThrow();
    expect(runner.calls.filter((c) => c.command.includes('xcode-select'))).toHaveLength(1);
  });

  it('runs any other interpreter without asking xcode-select at all', async () => {
    const runner = runnerWith(2);
    const spec = mpremoteModuleSpec({ os: mac, runner, ...noTools, realpath: async (f) => f });
    expect(await spec.probeVersion?.('/opt/homebrew/bin/python3')).toBe('1.29.0');
    expect(runner.calls.map((c) => c.command)).toEqual(['/opt/homebrew/bin/python3']);
  });

  // The real locator reads the real filesystem, and it cannot yet be handed a fake one.
  // A macOS PATH splits on ":", which cuts a Windows "C:\..." folder in two, and the stub
  // would be named python3.exe there, so on a Windows host these cannot stand for macOS.
  // They run on macOS and Linux. Making the locator's filesystem injectable would let
  // them run everywhere.
  describe.skipIf(process.platform === 'win32')('through the real locator', () => {
    async function locateWith(opts: { pathEntry: string; xcode: number; exists: boolean }) {
      const runner = runnerWith(opts.xcode);
      const os = buildOsInfo('darwin', { env: { PATH: opts.pathEntry }, homeDir: root });
      const spec = {
        ...mpremoteModuleSpec({
          os,
          runner,
          stubPaths: [os.path.join(opts.pathEntry, 'python3')],
          exists: async () => opts.exists,
        }),
        // Only the PATH scan is under test; the real well-known paths would find
        // whatever interpreter the host running the tests happens to have.
        candidates: () => [],
      };
      const locator = new ToolchainLocator({ os, runner, logger: silentLogger() });
      const found = await locator.locate(spec);
      return { runner, found, trace: await locator.explain(spec) };
    }

    it('keeps the stub unrun when a GUI host puts its directory on PATH', async () => {
      const dir = path.dirname(await stubBinary(await tempDir('emcp-mpy-stub-'), 'python3'));
      const { runner, found, trace } = await locateWith({
        pathEntry: dir,
        xcode: 2,
        exists: false,
      });
      expect(found).toBeUndefined();
      expect(ranStub(runner)).toBe(false);
      expect(runner.calls.some((c) => c.command.endsWith('python3'))).toBe(false);
      expect(trace.attempts.find((a) => a.source === 'path')?.outcome).toBe('version-probe-failed');
    });

    it('uses that PATH entry once the tools are installed', async () => {
      const dir = path.dirname(await stubBinary(await tempDir('emcp-mpy-stub-'), 'python3'));
      const { found } = await locateWith({ pathEntry: dir, xcode: 0, exists: false });
      expect(found?.source).toBe('path');
      expect(found?.version).toBe('1.29.0');
    });
  });
});
