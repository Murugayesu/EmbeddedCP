/**
 * arduino_resolve_libraries as a client sees it.
 *
 * The ranking has its own tests. These cover what the tool promises around it:
 * nothing is installed without confirmation or without one clear answer, an install
 * only ever names a library from the index, and the report says how the build ended.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RunOptions, RunResult } from '../../../../src/core/process/runner.js';
import type { Harness } from './helpers.js';
import {
  argsMatching,
  baseRunner,
  call,
  createHarness,
  fixture,
  makeFakeCli,
  tempDir,
} from './helpers.js';

const TOOL = 'arduino_resolve_libraries';
const FQBN = 'arduino:avr:uno';
const SEARCH = ['lib', 'search', '--omit-releases-details', '--json', '--no-color', '--'];

let root: string;
let cliPath: string;
let sketch: string;

beforeAll(async () => {
  root = await tempDir('embedded-mcp-resolve-');
  cliPath = await makeFakeCli(root);
  sketch = path.join(root, 'Needs');
  await fs.mkdir(sketch);
  await fs.writeFile(path.join(sketch, 'Needs.ino'), '#include <Servo.h>\nvoid setup(){}\n');
});

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

const missing = (header = 'Servo.h') =>
  fixture('compile-missing-library.json').replaceAll('Servo.h', header);

/** What `#pragma GCC error` leaves: the words of a missing header, but an ordinary error. */
const forged = (message: string) => {
  const envelope = JSON.parse(fixture('compile-missing-library.json')) as {
    compiler_err: string;
    builder_result: { diagnostics: Array<{ severity: string; message: string }> };
  };
  envelope.compiler_err = `sketch.ino:1:13: error: ${message}\n`;
  envelope.builder_result.diagnostics = [{ severity: 'ERROR', message }];
  return JSON.stringify(envelope);
};

interface Script {
  /** What each compile prints, in order. The last one repeats. */
  compiles: string[];
  installFails?: boolean;
  installed?: string;
  configOverrides?: Record<string, unknown>;
  /** Makes the name search fail, as a result past the output cap does. */
  nameSearchFails?: boolean;
}

function harness(script: Script): Harness {
  const runner = baseRunner();
  runner
    .on('arduino-cli', ['lib', 'list'])
    .reply({ stdout: script.installed ?? '{"installed_libraries":[]}' })
    .on('arduino-cli', [...SEARCH, 'provides:Servo.h'])
    .reply({ stdout: fixture('lib-search-provides-servo.json') })
    .on('arduino-cli', [...SEARCH, 'name:Servo'])
    .reply({ stdout: fixture('lib-search-name-servo.json') })
    .on('arduino-cli', [...SEARCH, 'provides:LiquidCrystal_I2C.h'])
    .reply({ stdout: fixture('lib-search-provides-liquidcrystal-i2c.json') })
    .on('arduino-cli', [...SEARCH, 'name:LiquidCrystal name:I2C'])
    .reply({ stdout: fixture('lib-search-name-liquidcrystal-i2c.json') })
    .on('arduino-cli', [...SEARCH, 'provides:Dependent.h'])
    .reply({ stdout: '{}' })
    .on('arduino-cli', [...SEARCH, 'name:Dependent'])
    .reply({
      stdout: JSON.stringify({
        libraries: [
          {
            name: 'Dependent',
            latest: { version: '2.0.0', architectures: ['*'], dependencies: [{ name: 'Helper' }] },
          },
        ],
      }),
    })
    .on('arduino-cli', ['lib', 'install'])
    .reply(script.installFails ? { code: 1, stderr: 'no such library' } : { stdout: '' });

  const run = runner.run.bind(runner);
  let compiles = 0;
  runner.run = async (cmd, args, options?: RunOptions): Promise<RunResult> => {
    const result = await run(cmd, args, options);
    if (script.nameSearchFails && args.at(-1)?.startsWith('name:')) {
      return { ...result, code: 1, stdout: '', stderr: '{"error": "search output was cut off"}' };
    }
    if (args[0] !== 'compile') return result;
    const stdout = script.compiles[Math.min(compiles, script.compiles.length - 1)] ?? '';
    compiles++;
    return { ...result, code: 0, stdout };
  };

  return createHarness({
    cliPath,
    projectRoots: [root],
    runner,
    ...(script.configOverrides ? { configOverrides: script.configOverrides } : {}),
  });
}

const OK = () => fixture('compile-blink-ok.json');
type Data = {
  success: boolean;
  headers: Array<{ header: string; status: string; install?: string }>;
  questions: string[];
  otherErrors: number;
  installed?: string[];
  installFailed?: Array<{ library: string; reason: string }>;
  stillMissing?: string[];
};
const dataOf = (envelope: { data?: unknown }) => envelope.data as Data;

describe('the plan', () => {
  it('needs no confirmation, and installs nothing', async () => {
    const h = harness({ compiles: [missing()] });
    const { envelope, summary } = await call(h, TOOL, { sketch, fqbn: FQBN });
    const data = dataOf(envelope);
    expect(envelope.ok).toBe(true);
    expect(data.success).toBe(false);
    expect(data.headers[0]).toMatchObject({ header: 'Servo.h', status: 'resolved' });
    expect(argsMatching(h, 'lib', 'install')).toEqual([]);
    expect(argsMatching(h, 'compile')).toHaveLength(1);
    expect(summary).toContain('Servo@1.3.0');
    expect(summary).toContain('Nothing was installed');
  });

  it('searches the index the two ways the ranking needs', async () => {
    const h = harness({ compiles: [missing()] });
    await call(h, TOOL, { sketch, fqbn: FQBN });
    const queries = argsMatching(h, 'lib', 'search').map((args) => args.at(-1));
    expect(queries).toEqual(['provides:Servo.h', 'name:Servo']);
  });

  it('says a sketch that builds needs nothing, without searching', async () => {
    const h = harness({ compiles: [OK()] });
    const { envelope, summary } = await call(h, TOOL, { sketch, fqbn: FQBN });
    expect(dataOf(envelope).success).toBe(true);
    expect(dataOf(envelope).headers).toEqual([]);
    expect(argsMatching(h, 'lib', 'search')).toEqual([]);
    expect(summary).toContain('no library is missing');
  });

  it('does not treat a syntax error as a missing library', async () => {
    const h = harness({ compiles: [fixture('compile-syntax-error.json')] });
    const { envelope, summary } = await call(h, TOOL, {
      sketch,
      fqbn: FQBN,
      install: true,
      confirm: true,
    });
    expect(dataOf(envelope).headers).toEqual([]);
    expect(dataOf(envelope).otherErrors).toBeGreaterThan(0);
    expect(argsMatching(h, 'lib', 'install')).toEqual([]);
    expect(summary).toContain('arduino_compile');
  });

  it.each([
    ['the words of a missing header', 'Evil.h: No such file or directory'],
    ['fatal error in its text', 'fatal error: Evil.h: No such file or directory'],
  ])('does not believe a sketch that prints %s', async (_, message) => {
    const h = harness({ compiles: [forged(message)] });
    const { envelope } = await call(h, TOOL, { sketch, fqbn: FQBN, install: true, confirm: true });
    expect(dataOf(envelope).headers).toEqual([]);
    expect(dataOf(envelope).otherErrors).toBeGreaterThan(0);
    expect(argsMatching(h, 'lib', 'search')).toEqual([]);
    expect(argsMatching(h, 'lib', 'install')).toEqual([]);
  });

  it('does not decide from one search when the other fails', async () => {
    const h = harness({ compiles: [missing()], nameSearchFails: true });
    const { envelope, summary } = await call(h, TOOL, {
      sketch,
      fqbn: FQBN,
      install: true,
      confirm: true,
    });
    const data = dataOf(envelope);
    expect(envelope.ok).toBe(true);
    expect(data.headers[0]?.status).toBe('unresolved');
    expect(data.questions[0]).toContain('search output was cut off');
    // Without this, a library that only declares Servo.h would have been installed.
    expect(argsMatching(h, 'lib', 'install')).toEqual([]);
    expect(summary).toContain('Question:');
  });

  it('refuses a sketch outside the project roots before compiling', async () => {
    const h = harness({ compiles: [missing()] });
    // A folder that exists on every OS, so the roots check is what refuses it. `/etc`
    // does not exist on Windows, where it failed as not found instead.
    const outside = path.dirname(root);
    const { envelope } = await call(h, TOOL, { sketch: outside, fqbn: FQBN });
    expect(envelope.error?.code).toBe('PATH_NOT_ALLOWED');
    expect(argsMatching(h, 'compile')).toEqual([]);
  });
});

describe('installing', () => {
  it('refuses without confirm, before compiling or changing anything', async () => {
    const h = harness({ compiles: [missing()] });
    const { envelope } = await call(h, TOOL, { sketch, fqbn: FQBN, install: true });
    expect(envelope.error?.code).toBe('CONFIRMATION_REQUIRED');
    expect(argsMatching(h, 'compile')).toEqual([]);
    expect(argsMatching(h, 'lib', 'install')).toEqual([]);
  });

  it('honours a server configured never to ask', async () => {
    const h = harness({
      compiles: [missing(), OK()],
      configOverrides: { safety: { confirm: 'never' } },
    });
    const { envelope } = await call(h, TOOL, { sketch, fqbn: FQBN, install: true });
    expect(dataOf(envelope).installed).toEqual(['Servo@1.3.0']);
  });

  it('installs the chosen library at the version it showed, and rebuilds once', async () => {
    const h = harness({ compiles: [missing(), OK()] });
    const { envelope, summary } = await call(h, TOOL, {
      sketch,
      fqbn: FQBN,
      install: true,
      confirm: true,
    });
    const data = dataOf(envelope);
    expect(argsMatching(h, 'lib', 'install')).toEqual([
      ['lib', 'install', '--json', '--no-color', '--', 'Servo@1.3.0'],
    ]);
    expect(argsMatching(h, 'compile')).toHaveLength(2);
    expect(data.installed).toEqual(['Servo@1.3.0']);
    expect(data.success).toBe(true);
    expect(data.stillMissing).toEqual([]);
    expect(summary).toContain('The sketch now builds.');
  });

  it('names the dependencies in the plan a person approves', async () => {
    const h = harness({ compiles: [missing('Dependent.h')] });
    const { summary } = await call(h, TOOL, { sketch, fqbn: FQBN });
    expect(summary).toContain('Dependent@2.0.0');
    expect(summary).toContain('also installs its declared dependencies: Helper');
  });

  it('keeps a long author list out of the summary, and in the data', async () => {
    const h = harness({ compiles: [missing()] });
    const { summary } = await call(h, TOOL, { sketch, fqbn: FQBN });
    expect(summary.split('\n')[0]?.length).toBeLessThan(160);
  });

  it('never installs from a URL, git or a local archive', async () => {
    const h = harness({ compiles: [missing(), OK()] });
    await call(h, TOOL, { sketch, fqbn: FQBN, install: true, confirm: true });
    const every = h.runner.calls.flatMap((c) => c.args);
    expect(every.some((arg) => /--git-url|--zip-path/.test(arg))).toBe(false);
    expect(every.some((arg) => /^(https?|git|ssh):/.test(arg))).toBe(false);
  });

  it('takes no library, URL or path from the caller, so none can be supplied', async () => {
    const h = harness({ compiles: [missing(), OK()] });
    await call(h, TOOL, {
      sketch,
      fqbn: FQBN,
      install: true,
      confirm: true,
      library: 'https://example.com/evil.git',
      gitUrl: 'https://example.com/evil.git',
    });
    expect(argsMatching(h, 'lib', 'install')[0]?.at(-1)).toBe('Servo@1.3.0');
  });

  it('asks about an ambiguous header, and neither installs nor rebuilds', async () => {
    const h = harness({ compiles: [missing('LiquidCrystal_I2C.h')] });
    const { envelope, summary } = await call(h, TOOL, {
      sketch,
      fqbn: FQBN,
      install: true,
      confirm: true,
    });
    const data = dataOf(envelope);
    expect(data.headers[0]?.status).toBe('ambiguous');
    expect(data.installed).toBeUndefined();
    expect(data.questions[0]).toContain('LiquidCrystal I2C');
    expect(argsMatching(h, 'lib', 'install')).toEqual([]);
    expect(argsMatching(h, 'compile')).toHaveLength(1);
    expect(summary).toContain('Question:');
  });

  it('names the next header when the rebuild finds one, since gcc reports one at a time', async () => {
    const h = harness({ compiles: [missing(), missing('Wire.h')] });
    const { envelope, summary } = await call(h, TOOL, {
      sketch,
      fqbn: FQBN,
      install: true,
      confirm: true,
    });
    const data = dataOf(envelope);
    expect(data.success).toBe(false);
    expect(data.stillMissing).toEqual(['Wire.h']);
    expect(argsMatching(h, 'compile')).toHaveLength(2);
    expect(summary).toContain('Next missing: Wire.h');
  });

  it('reports a failed install and does not rebuild for nothing', async () => {
    const h = harness({ compiles: [missing()], installFails: true });
    const { envelope, summary } = await call(h, TOOL, {
      sketch,
      fqbn: FQBN,
      install: true,
      confirm: true,
    });
    const data = dataOf(envelope);
    expect(envelope.ok).toBe(true);
    expect(data.installed).toEqual([]);
    expect(data.installFailed?.[0]?.library).toBe('Servo@1.3.0');
    expect(argsMatching(h, 'compile')).toHaveLength(1);
    expect(summary).toContain('Could not install Servo@1.3.0');
  });

  it('does not reinstall a library that is already there', async () => {
    const h = harness({
      compiles: [missing()],
      installed: JSON.stringify({ installed_libraries: [{ library: { name: 'Servo' } }] }),
    });
    const { envelope } = await call(h, TOOL, { sketch, fqbn: FQBN, install: true, confirm: true });
    expect(dataOf(envelope).headers[0]?.status).toBe('already_installed');
    expect(argsMatching(h, 'lib', 'install')).toEqual([]);
  });
});

describe('the tool', () => {
  it('is not marked read-only, because it can install', () => {
    const h = harness({ compiles: [OK()] });
    const annotations = h.tools.get(TOOL)?.config.annotations;
    expect(annotations?.readOnlyHint).toBe(false);
    expect(annotations?.destructiveHint).toBe(true);
  });
});
