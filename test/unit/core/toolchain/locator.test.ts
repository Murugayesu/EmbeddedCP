/**
 * Toolchain discovery against a real temporary filesystem.
 *
 * The discovery tests run against the host's own `OsInfo`, because they stat and
 * access real files: a foreign platform's PATH delimiter or path flavour would
 * mangle a host path before the locator ever saw it (a Windows `C:\...` entry
 * split on `:` loses its drive). Windows-only path building is covered from any
 * host in the PATHEXT section, which never touches the disk.
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { silentLogger } from '../../../../src/core/logging.js';
import { buildOsInfo, currentOsInfo } from '../../../../src/core/os/platform.js';
import type { ToolSpec } from '../../../../src/core/toolchain/locator.js';
import { compareVersionDesc, ToolchainLocator } from '../../../../src/core/toolchain/locator.js';
import { FakeProcessRunner } from '../../../helpers/fake-runner.js';

const windowsHost = process.platform === 'win32';
// Windows resolves a bare command name only through PATHEXT, so a stub binary
// needs an extension there to be found the way a real one would be.
const PATHEXT = '.COM;.EXE;.BAT;.CMD';
const exeSuffix = windowsHost ? '.EXE' : '';

let tmp: string;
let onPath: string;
let wellKnown: string;
let notExecutable: string;
/** A PATH of existing directories that do not contain the tool. */
let toolFreePath: string;

beforeAll(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'embedded-mcp-locator-'));
  const bin = path.join(tmp, 'bin');
  const known = path.join(tmp, 'opt');
  const emptyA = path.join(tmp, 'empty-a');
  const emptyB = path.join(tmp, 'empty-b');
  for (const dir of [bin, known, emptyA, emptyB]) {
    await fs.mkdir(dir, { recursive: true });
  }
  toolFreePath = [emptyA, emptyB].join(path.delimiter);

  onPath = path.join(bin, `faketool${exeSuffix}`);
  wellKnown = path.join(known, `faketool${exeSuffix}`);
  notExecutable = path.join(bin, 'brokentool');
  for (const f of [onPath, wellKnown]) {
    await fs.writeFile(f, '#!/bin/sh\necho ok\n');
    await fs.chmod(f, 0o755);
  }
  await fs.writeFile(notExecutable, 'not executable');
  await fs.chmod(notExecutable, 0o644);
});

afterAll(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

const spec = (overrides: Partial<ToolSpec> = {}): ToolSpec => ({
  id: 'faketool',
  binaryNames: ['faketool'],
  overrideEnv: 'FAKETOOL_PATH',
  candidates: () => [wellKnown],
  versionArgs: ['--version'],
  parseVersion: (stdout) => /(\d+\.\d+\.\d+)/.exec(stdout)?.[1],
  ...overrides,
});

function locatorWith(env: NodeJS.ProcessEnv, runner = new FakeProcessRunner()) {
  const osInfo = currentOsInfo({ PATHEXT, ...env });
  return {
    locator: new ToolchainLocator({ os: osInfo, runner, logger: silentLogger() }),
    runner,
  };
}

describe('discovery', () => {
  it('finds a tool on PATH and records its version', async () => {
    const runner = new FakeProcessRunner().on('faketool').reply({ stdout: 'faketool 1.5.1' });
    const { locator } = locatorWith({ PATH: path.join(tmp, 'bin') }, runner);
    const found = await locator.locate(spec());
    expect(found?.path).toBe(onPath);
    expect(found?.version).toBe('1.5.1');
    expect(found?.source).toBe('path');
  });

  it('finds a tool in a known install location when PATH does not have it', async () => {
    // This is the case that matters most: a desktop MCP host starts the server
    // without a login shell, so Homebrew is simply not on PATH.
    const runner = new FakeProcessRunner().on('faketool').reply({ stdout: 'faketool 1.5.1' });
    const { locator } = locatorWith({ PATH: toolFreePath }, runner);
    const found = await locator.locate(spec());
    expect(found?.path).toBe(wellKnown);
    expect(found?.source).toBe('well-known');
  });

  it('prefers PATH over a known location', async () => {
    const runner = new FakeProcessRunner().on('faketool').reply({ stdout: 'faketool 1.5.1' });
    const { locator } = locatorWith({ PATH: path.join(tmp, 'bin') }, runner);
    expect((await locator.locate(spec()))?.source).toBe('path');
  });

  it('rejects a path that exists but whose version probe fails', async () => {
    // A broken shim is worse than a missing tool: it fails later, further from
    // the cause.
    const runner = new FakeProcessRunner().on('faketool').reply({ code: 1, stderr: 'segfault' });
    const { locator } = locatorWith({ PATH: path.join(tmp, 'bin') }, runner);
    expect(await locator.locate(spec())).toBeUndefined();
  });

  it('accepts a non-zero exit when the tool is known to behave that way', async () => {
    // openocd prints its banner to stderr and does not exit zero.
    const runner = new FakeProcessRunner()
      .on('faketool')
      .reply({ code: 1, stderr: 'Open On-Chip Debugger 0.12.0' });
    const { locator } = locatorWith({ PATH: path.join(tmp, 'bin') }, runner);
    const found = await locator.locate(
      spec({
        acceptNonZeroVersionExit: true,
        parseVersion: (_o, e) => /Debugger (\d+\.\d+\.\d+)/.exec(e)?.[1],
      }),
    );
    expect(found?.version).toBe('0.12.0');
  });

  // POSIX only: the guarantee rests on the execute bit, which Windows does not
  // have. There the locator requires a PATHEXT extension instead, which
  // versioned-dirs.test.ts covers from any host.
  it.skipIf(windowsHost)('skips a file that is not executable', async () => {
    const runner = new FakeProcessRunner().on('brokentool').reply({ stdout: 'x 1.0.0' });
    const { locator } = locatorWith({ PATH: path.join(tmp, 'bin') }, runner);
    const trace = await locator.explain(
      spec({ id: 'brokentool', binaryNames: ['brokentool'], candidates: () => [] }),
    );
    expect(trace.found).toBeUndefined();
    expect(trace.attempts.some((a) => a.outcome === 'not-executable')).toBe(true);
  });
});

describe('overrides', () => {
  it('uses an explicit path from the environment', async () => {
    const runner = new FakeProcessRunner().on('faketool').reply({ stdout: 'faketool 2.0.0' });
    const { locator } = locatorWith({ PATH: toolFreePath, FAKETOOL_PATH: wellKnown }, runner);
    const found = await locator.locate(spec());
    expect(found?.path).toBe(wellKnown);
    expect(found?.source).toBe('override');
  });

  it('fails instead of silently using a different binary when the override is bad', async () => {
    // Falling back would run something other than what the user named.
    const { locator } = locatorWith({
      PATH: path.join(tmp, 'bin'),
      FAKETOOL_PATH: '/nonexistent/faketool',
    });
    expect(await locator.locate(spec())).toBeUndefined();
  });

  it('ignores an unanswered configuration placeholder', async () => {
    const runner = new FakeProcessRunner().on('faketool').reply({ stdout: 'faketool 1.5.1' });
    const { locator } = locatorWith(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: the literal placeholder is the value under test.
      { PATH: path.join(tmp, 'bin'), FAKETOOL_PATH: '${user_config.faketool_path}' },
      runner,
    );
    expect((await locator.locate(spec()))?.source).toBe('path');
  });
});

describe('explain', () => {
  it('reports every location tried, which is what makes a failure actionable', async () => {
    const { locator } = locatorWith({ PATH: toolFreePath });
    const trace = await locator.explain(spec({ candidates: () => ['/opt/a', '/opt/b'] }));
    expect(trace.found).toBeUndefined();
    expect(trace.attempts.length).toBeGreaterThanOrEqual(4);
    expect(trace.attempts.map((a) => a.path)).toContain('/opt/a');
  });
});

describe('caching', () => {
  it('probes once and reuses the result', async () => {
    const runner = new FakeProcessRunner().on('faketool').reply({ stdout: 'faketool 1.5.1' });
    const { locator } = locatorWith({ PATH: path.join(tmp, 'bin') }, runner);
    await locator.locate(spec());
    const after = runner.calls.length;
    await locator.locate(spec());
    expect(runner.calls.length).toBe(after);
  });

  it('re-probes when asked to refresh', async () => {
    const runner = new FakeProcessRunner().on('faketool').reply({ stdout: 'faketool 1.5.1' });
    const { locator } = locatorWith({ PATH: path.join(tmp, 'bin') }, runner);
    await locator.locate(spec());
    const after = runner.calls.length;
    await locator.locate(spec(), { refresh: true });
    expect(runner.calls.length).toBeGreaterThan(after);
  });
});

describe('PATHEXT handling', () => {
  it('tries Windows executable extensions in order', async () => {
    const runner = new FakeProcessRunner();
    const osInfo = buildOsInfo('win32', {
      env: { PATH: 'C:\\bin', PATHEXT: '.COM;.EXE;.CMD' },
    });
    const locator = new ToolchainLocator({ os: osInfo, runner, logger: silentLogger() });
    const trace = await locator.explain(spec({ candidates: () => [] }));
    const tried = trace.attempts.map((a) => a.path);
    expect(tried).toContain('C:\\bin\\faketool');
    expect(tried).toContain('C:\\bin\\faketool.EXE');
    expect(tried).toContain('C:\\bin\\faketool.CMD');
  });
});

describe('compareVersionDesc', () => {
  it('orders versioned directory names newest first', () => {
    const sorted = ['esp-idf-v5.2', 'esp-idf-v5.10', 'esp-idf-v4.4'].sort(compareVersionDesc);
    expect(sorted[0]).toBe('esp-idf-v5.10');
    expect(sorted[2]).toBe('esp-idf-v4.4');
  });
});
