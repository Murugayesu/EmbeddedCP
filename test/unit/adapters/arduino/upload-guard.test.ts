/**
 * An upload never flashes a binary that is not a build of the current sources,
 * and every way it can fail comes back as a specific, actionable error.
 *
 * The first block replays what happened on a real UNO R3: the sketch was
 * edited, `arduino_compile` failed, and `arduino_upload` then flashed the
 * previous build and reported success. The recorded compile failure is the
 * real arduino-cli 1.5.1 output for that edit.
 *
 * Everything runs through the shipped `arduino_upload` handler with the real
 * port coordinator and real files on disk; only the subprocess is fake.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildOsInfo } from '../../../../src/core/os/platform.js';
import type { FakeReply } from '../../../helpers/fake-runner.js';
import type { FakeBuildOptions, Harness } from './helpers.js';
import {
  argsMatching,
  baseRunner,
  call,
  createHarness,
  fakeBuild,
  makeFakeCli,
  tempDir,
  touch,
  win32Fixture,
} from './helpers.js';

const FQBN = 'arduino:avr:uno';
const PORT = 'COM22';
const MINUTE = 60_000;

let root: string;
let cliPath: string;
let counter = 0;

beforeAll(async () => {
  root = await tempDir('embedded-mcp-upload-guard-');
  cliPath = await makeFakeCli(root);
});

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

interface Fixture {
  sketch: string;
  ino: string;
  buildDir: string;
  /** A successful compile envelope reporting `buildDir`. */
  compiled: string;
}

/**
 * A fresh sketch whose sources are ten minutes old and whose build is five
 * minutes old, unless the options say otherwise.
 */
async function setup(build: FakeBuildOptions = {}): Promise<Fixture> {
  counter += 1;
  const sketch = path.join(root, `case${counter}`, 'StaleDemo');
  await fs.mkdir(sketch, { recursive: true });
  const ino = path.join(sketch, 'StaleDemo.ino');
  await fs.copyFile(new URL('../../../fixtures/sketches/Blink/Blink.ino', import.meta.url), ino);
  await touch(ino, new Date(Date.now() - 10 * MINUTE));
  const buildDir = path.join(root, `case${counter}`, 'build');
  const compiled = await fakeBuild(buildDir, sketch, {
    hexTime: new Date(Date.now() - 5 * MINUTE),
    ...build,
  });
  return { sketch, ino, buildDir, compiled };
}

interface Script {
  /** What `compile` (the real build) answers. Defaults to success. */
  compile?: FakeReply;
  upload?: FakeReply;
}

function harness(f: Fixture, script: Script = {}): Harness {
  const runner = baseRunner()
    // Registered first, so the build-directory lookup is told about `buildDir`
    // even when the real compile is scripted to fail.
    .on('arduino-cli', ['compile', '--fqbn', FQBN, '--show-properties'])
    .reply({ stdout: f.compiled })
    .on('arduino-cli', ['compile'])
    .reply(script.compile ?? { stdout: f.compiled })
    .on('arduino-cli', ['upload'])
    .reply(script.upload ?? { stdout: win32Fixture('upload-ok.synthetic.json') })
    .on('tasklist.exe')
    .reply({ stdout: win32Fixture('tasklist-csv-ide-monitor.synthetic.csv') });
  return createHarness({ cliPath, projectRoots: [root], runner });
}

/** The real 1.5.1 output for a sketch using an undeclared `lastTempRaw`. */
const compileFails: FakeReply = {
  code: 1,
  stdout: win32Fixture('compile-undeclared-identifier.json'),
};

async function sha256(file: string): Promise<string> {
  return createHash('sha256')
    .update(await fs.readFile(file))
    .digest('hex');
}

describe('the sequence that flashed stale firmware on a real UNO', () => {
  it('refuses compile: false after the compile failed, and says why, instead of flashing the old build', async () => {
    const f = await setup();
    // The edit that introduced the error.
    await fs.appendFile(f.ino, '\nint broken() { return lastTempRaw; }\n');
    const h = harness(f, { compile: compileFails });

    const compiled = await call(h, 'arduino_compile', { sketch: f.sketch, fqbn: FQBN });
    expect(compiled.envelope.data?.success).toBe(false);

    const { envelope, summary } = await call(h, 'arduino_upload', {
      sketch: f.sketch,
      fqbn: FQBN,
      port: PORT,
      compile: false,
    });

    expect(envelope.ok).toBe(false);
    expect(envelope.error?.code).toBe('BUILD_STALE');
    expect(envelope.error?.message).toContain("'lastTempRaw' was not declared in this scope");
    expect(envelope.error?.message).toContain('Nothing was written to the board');
    expect(envelope.error?.details?.reasons).toEqual(['last-compile-failed', 'sources-newer']);
    expect(summary).toContain('without compile: false');
    expect(argsMatching(h, 'upload')).toHaveLength(0);
  });

  it('by default compiles first, and a failed compile uploads nothing and returns the diagnostics', async () => {
    const f = await setup();
    const h = harness(f, { compile: compileFails });

    const { envelope, summary } = await call(h, 'arduino_upload', {
      sketch: f.sketch,
      fqbn: FQBN,
      port: PORT,
    });

    expect(envelope.error?.code).toBe('BUILD_FAILED');
    expect(envelope.error?.message).toContain(
      "StaleDemo.ino:12:9: 'lastTempRaw' was not declared in this scope",
    );
    expect(envelope.error?.message).toContain('still runs whatever it ran before');
    const diagnostics = envelope.error?.details?.diagnostics as Array<{
      line?: number;
      column?: number;
    }>;
    expect(diagnostics[0]).toMatchObject({ line: 12, column: 9 });
    expect(summary).toMatch(/^BUILD_FAILED: Nothing was uploaded/);
    expect(argsMatching(h, 'upload')).toHaveLength(0);
    // The port was never taken: a build failure must not pause a monitor.
    expect(h.ctx.ports.status()).toEqual([]);
  });
});

describe('arduino_upload with compile: false', () => {
  it('uploads a build that matches the sources, from exactly that directory, and reports which binary', async () => {
    const f = await setup();
    const h = harness(f);

    const { envelope, summary } = await call(h, 'arduino_upload', {
      sketch: f.sketch,
      fqbn: FQBN,
      port: PORT,
      compile: false,
    });

    expect(envelope.ok).toBe(true);
    const argv = argsMatching(h, 'upload')[0] ?? [];
    expect(argv[argv.indexOf('--build-path') + 1]).toBe(f.buildDir);
    // Only the build directory was looked up; nothing was compiled.
    expect(argsMatching(h, 'compile').every((a) => a.includes('--show-properties'))).toBe(true);

    const hex = path.join(f.buildDir, 'StaleDemo.ino.hex');
    const build = envelope.data?.build as {
      buildPath: string;
      builtFor: string;
      artifact: { path: string; size: number; sha256: string; modified: string };
    };
    expect(build.buildPath).toBe(f.buildDir);
    expect(build.builtFor).toBe(FQBN);
    expect(build.artifact.path).toBe(hex);
    expect(build.artifact.size).toBe((await fs.stat(hex)).size);
    expect(build.artifact.sha256).toBe(await sha256(hex));
    expect(summary).toContain(`Flashed StaleDemo.ino.hex (${build.artifact.size} bytes`);
    expect(summary).toContain('without compiling');
  });

  it('refuses when a source file changed after the binary was built', async () => {
    const f = await setup();
    await fs.mkdir(path.join(f.sketch, 'src'), { recursive: true });
    await fs.writeFile(path.join(f.sketch, 'src', 'sensor.cpp'), 'int x;\n');
    const h = harness(f);

    const { envelope } = await call(h, 'arduino_upload', {
      sketch: f.sketch,
      fqbn: FQBN,
      port: PORT,
      compile: false,
    });

    expect(envelope.error?.code).toBe('BUILD_STALE');
    expect(envelope.error?.details?.reasons).toEqual(['sources-newer']);
    expect(envelope.error?.message).toContain(path.join('src', 'sensor.cpp'));
    expect(argsMatching(h, 'upload')).toHaveLength(0);
  });

  it('ignores files arduino-cli does not compile, such as notes and an exported build folder', async () => {
    const f = await setup();
    await fs.writeFile(path.join(f.sketch, 'NOTES.md'), 'later\n');
    await fs.mkdir(path.join(f.sketch, 'build'), { recursive: true });
    await fs.writeFile(path.join(f.sketch, 'build', 'x.h'), '\n');
    await fs.mkdir(path.join(f.sketch, 'docs'), { recursive: true });
    await fs.writeFile(path.join(f.sketch, 'docs', 'y.cpp'), '\n');
    const h = harness(f);

    const { envelope } = await call(h, 'arduino_upload', {
      sketch: f.sketch,
      fqbn: FQBN,
      port: PORT,
      compile: false,
    });
    expect(envelope.ok, JSON.stringify(envelope.error)).toBe(true);
  });

  it('refuses when a compile ran after the binary and did not replace it, even one this server never saw', async () => {
    // As recorded on 1.5.1: a failed compile rewrites build.options.json and
    // leaves the old .hex, here from the Arduino IDE rather than this server.
    const f = await setup({ optionsTime: new Date(Date.now() - MINUTE) });
    const h = harness(f);

    const { envelope } = await call(h, 'arduino_upload', {
      sketch: f.sketch,
      fqbn: FQBN,
      port: PORT,
      compile: false,
    });

    expect(envelope.error?.code).toBe('BUILD_STALE');
    expect(envelope.error?.details?.reasons).toEqual(['compile-failed-since']);
    expect(argsMatching(h, 'upload')).toHaveLength(0);
  });

  it('refuses a build directory last compiled for another board', async () => {
    // The default build directory is per sketch, not per board: a Nano build
    // lands where the UNO binary was.
    const f = await setup({ fqbn: 'arduino:avr:nano' });
    const h = harness(f);

    const { envelope } = await call(h, 'arduino_upload', {
      sketch: f.sketch,
      fqbn: FQBN,
      port: PORT,
      compile: false,
    });

    expect(envelope.error?.code).toBe('BUILD_STALE');
    expect(envelope.error?.details?.reasons).toEqual(['other-board']);
    expect(envelope.error?.message).toContain('arduino:avr:nano');
  });

  it('reports ARTIFACT_INVALID when the sketch was never built', async () => {
    const f = await setup({ noBinary: true });
    const h = harness(f);

    const { envelope } = await call(h, 'arduino_upload', {
      sketch: f.sketch,
      fqbn: FQBN,
      port: PORT,
      compile: false,
    });

    expect(envelope.error?.code).toBe('ARTIFACT_INVALID');
    expect(argsMatching(h, 'upload')).toHaveLength(0);
  });

  it('runs the same checks on a dry run, so the plan never promises a stale upload', async () => {
    const f = await setup({ fqbn: 'arduino:avr:nano' });
    const h = harness(f);
    const stale = await call(h, 'arduino_upload', {
      sketch: f.sketch,
      fqbn: FQBN,
      port: PORT,
      compile: false,
      dryRun: true,
    });
    expect(stale.envelope.error?.code).toBe('BUILD_STALE');

    const g = await setup();
    const fresh = await call(harness(g), 'arduino_upload', {
      sketch: g.sketch,
      fqbn: FQBN,
      port: PORT,
      compile: false,
      dryRun: true,
    });
    expect(fresh.envelope.data?.executed).toBe(false);
    expect(fresh.summary).toContain('Would upload the existing build of StaleDemo');
    expect(fresh.summary).toContain('Binary: StaleDemo.ino.hex');
  });
});

describe('arduino_upload compiling first (the default)', () => {
  it('compiles, then uploads exactly the directory the compile reported, and summarises without raw JSON', async () => {
    const f = await setup();
    const h = harness(f);

    const { envelope, summary } = await call(h, 'arduino_upload', {
      sketch: f.sketch,
      fqbn: FQBN,
      port: PORT,
    });

    expect(envelope.ok).toBe(true);
    const order = h.runner.calls
      .map((c) => c.args[0])
      .filter((a) => a !== 'version' && a !== 'config' && a !== 'board');
    expect(order).toEqual(['compile', 'upload']);
    const argv = argsMatching(h, 'upload')[0] ?? [];
    expect(argv[argv.indexOf('--build-path') + 1]).toBe(f.buildDir);

    expect(envelope.data?.compileFirst).toBe(true);
    expect(envelope.data?.portAfter).toBeUndefined();
    expect(summary).toMatch(/^Uploaded StaleDemo to COM22 as arduino:avr:uno in \d+s \(compile/);
    expect(summary).toContain('Flashed StaleDemo.ino.hex');
    expect(summary).toContain('text 924 of 32256 bytes (3%)');
    expect(summary).not.toMatch(/[{}"]/);
    expect(summary).not.toContain('hardware_id');
  });

  it('says so when the board comes back on a different port after the upload', async () => {
    const f = await setup();
    const moved = JSON.parse(win32Fixture('upload-ok.synthetic.json')) as {
      updated_upload_port: { address: string };
    };
    moved.updated_upload_port.address = 'COM23';
    const h = harness(f, { upload: { stdout: JSON.stringify(moved) } });

    const { envelope, summary } = await call(h, 'arduino_upload', {
      sketch: f.sketch,
      fqbn: FQBN,
      port: PORT,
    });

    expect(envelope.data?.portAfter).toBe('COM23');
    expect(summary).toContain('came back as COM23');
  });

  it("keeps avrdude's verification line from verbose output and drops the rest", async () => {
    const f = await setup();
    const verbose = JSON.stringify({
      stdout: '',
      stderr:
        'avrdude: writing flash (924 bytes):\r\r\navrdude: 924 bytes of flash written\r\r\n' +
        'avrdude: 924 bytes of flash verified\r\r\n\r\navrdude done.  Thank you.\r\r\n',
    });
    const h = harness(f, { upload: { stdout: verbose } });

    const { envelope, summary } = await call(h, 'arduino_upload', {
      sketch: f.sketch,
      fqbn: FQBN,
      port: PORT,
      verify: true,
    });

    expect(summary).toContain('avrdude: 924 bytes of flash verified');
    expect(summary).not.toContain('Thank you');
    expect(String(envelope.data?.output)).not.toContain('\r');
  });

  it('shows both commands on a dry run, the upload one with the build directory it will use', async () => {
    const f = await setup();
    const h = harness(f);

    const { envelope, summary } = await call(h, 'arduino_upload', {
      sketch: f.sketch,
      fqbn: FQBN,
      port: PORT,
      dryRun: true,
    });

    expect(envelope.data?.executed).toBe(false);
    expect(envelope.data?.compileArgs).toEqual([
      'compile',
      '--fqbn',
      FQBN,
      '--json',
      '--no-color',
      '--',
      f.sketch,
    ]);
    const args = envelope.data?.args as string[];
    expect(args[args.indexOf('--build-path') + 1]).toBe(f.buildDir);
    expect(envelope.data?.build).toBeUndefined();
    expect(summary).toContain('only if the compile succeeds');
    expect(summary).toContain('Compile: ');
    expect(argsMatching(h, 'upload')).toHaveLength(0);
  });

  it('refuses if the binary changes while waiting for the port, and frees the port', async () => {
    const f = await setup();
    const h = harness(f);
    const acquire = h.ctx.ports.acquire.bind(h.ctx.ports);
    vi.spyOn(h.ctx.ports, 'acquire').mockImplementation(async (...args) => {
      const lease = await acquire(...args);
      // A concurrent compile for another board overwrites the shared directory.
      await fs.writeFile(path.join(f.buildDir, 'StaleDemo.ino.hex'), ':00000001FF\n');
      return lease;
    });

    const { envelope } = await call(h, 'arduino_upload', {
      sketch: f.sketch,
      fqbn: FQBN,
      port: PORT,
    });

    expect(envelope.error?.code).toBe('BUILD_STALE');
    expect(envelope.error?.details?.reasons).toEqual(['changed-before-upload']);
    expect(argsMatching(h, 'upload')).toHaveLength(0);
    expect(h.ctx.ports.status()).toEqual([]);
  });
});

describe('upload failures carry a specific code and the uploader text, not arduino-cli JSON', () => {
  const cases: Array<{ fixture: string; code: string; says: string }> = [
    {
      fixture: 'upload-port-gone.stderr.json',
      code: 'PORT_NOT_FOUND',
      says: 'no longer connected on COM22',
    },
    {
      fixture: 'upload-port-busy-ide-monitor.stderr.json',
      code: 'PORT_BUSY_EXTERNAL',
      says: 'Arduino IDE Serial Monitor',
    },
    {
      fixture: 'upload-not-in-sync.synthetic.stderr.json',
      code: 'FLASH_FAILED',
      says: 'FQBN',
    },
    {
      fixture: 'upload-verify-mismatch.synthetic.stderr.json',
      code: 'VERIFY_FAILED',
      says: 'Upload again',
    },
    {
      fixture: 'upload-not-compiled.stderr.json',
      code: 'ARTIFACT_INVALID',
      says: 'compiles the sketch first',
    },
  ];

  for (const c of cases) {
    it(`maps ${c.fixture} to ${c.code} and releases the port`, async () => {
      const f = await setup();
      const h = harness(f, { upload: { code: 1, stderr: win32Fixture(c.fixture) } });

      const { envelope, summary } = await call(h, 'arduino_upload', {
        sketch: f.sketch,
        fqbn: FQBN,
        port: PORT,
      });

      expect(envelope.error?.code).toBe(c.code);
      expect(envelope.error?.remediation?.join('\n')).toContain(c.says);
      expect(envelope.error?.details?.port).toBe(PORT);
      expect(summary).not.toContain('"error"');
      expect(summary).not.toContain('\r');
      expect(h.ctx.ports.status()).toEqual([]);
      // Off Windows the process list is never consulted.
      expect(h.runner.calls.some((call) => call.command.includes('tasklist'))).toBe(false);
    });
  }

  it('tells the model to run port_list when the board was unplugged', async () => {
    const f = await setup();
    const h = harness(f, {
      upload: { code: 1, stderr: win32Fixture('upload-port-gone.stderr.json') },
    });
    const { envelope, summary } = await call(h, 'arduino_upload', {
      sketch: f.sketch,
      fqbn: FQBN,
      port: PORT,
    });
    expect(envelope.error?.remediation?.[0]).toContain('port_list');
    expect(summary).toContain(
      'avrdude: ser_open(): can\'t open device "\\\\.\\COM22": The system cannot find the file specified.',
    );
  });

  it('on Windows, names the running IDE Serial Monitor as the probable holder of a busy port', async () => {
    const f = await setup();
    const h = harness(f, {
      upload: { code: 1, stderr: win32Fixture('upload-port-busy-ide-monitor.stderr.json') },
    });
    // Locate the CLI under the harness's own platform first; the runtime caches it.
    await call(h, 'arduino_upload', { sketch: f.sketch, fqbn: FQBN, port: PORT, dryRun: true });
    h.ctx.os = buildOsInfo('win32', { env: { SystemRoot: 'C:\\Windows' } });

    const { envelope } = await call(h, 'arduino_upload', {
      sketch: f.sketch,
      fqbn: FQBN,
      port: PORT,
    });

    expect(envelope.error?.code).toBe('PORT_BUSY_EXTERNAL');
    expect(envelope.error?.message).toContain('probably has COM22 open');
    expect(envelope.error?.remediation?.[0]).toBe(
      'The Arduino IDE Serial Monitor is probably open on COM22: close it (or the Serial ' +
        'Plotter), then call arduino_upload again.',
    );
    expect(envelope.error?.details?.suspectedHolders).toEqual([
      'the Arduino IDE 2.x Serial Monitor or Serial Plotter (serial-monitor.exe, pid 20816)',
    ]);
    const tasklist = h.runner.calls.find((c) => c.command.includes('tasklist'));
    expect(tasklist?.command).toBe('C:\\Windows\\System32\\tasklist.exe');
    expect(h.ctx.ports.status()).toEqual([]);
  });
});
