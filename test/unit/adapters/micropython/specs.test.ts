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
  MPREMOTE_MODULE,
  parseMpremoteVersion,
} from '../../../../src/adapters/micropython/specs.js';
import { EmbeddedError } from '../../../../src/core/errors.js';
import { silentLogger } from '../../../../src/core/logging.js';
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
    expect(MPREMOTE_MODULE.candidates(win)).toContain('C:\\Windows\\py.exe');
    expect(MPREMOTE_MODULE.candidates(buildOsInfo('linux'))).toContain('/usr/bin/python3');
    expect(MPREMOTE_MODULE.versionArgs).toEqual(['-m', 'mpremote', 'version']);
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
