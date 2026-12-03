import { describe, expect, it } from 'vitest';
import { openInBrowser } from '../../../../src/core/dashboard/opener.js';
import { buildOsInfo, type PlatformId } from '../../../../src/core/os/platform.js';
import { markResolved } from '../../../../src/core/process/runner.js';
import type { LocatedTool, ToolSpec } from '../../../../src/core/toolchain/locator.js';
import { FakeProcessRunner } from '../../../helpers/fake-runner.js';

const URL_OK = 'http://127.0.0.1:4821/0123abcd/s/s1/';

function setup(platform: PlatformId, opts: { xdg?: string; env?: NodeJS.ProcessEnv } = {}) {
  const runner = new FakeProcessRunner();
  const specs: ToolSpec[] = [];
  const locate = async (spec: ToolSpec): Promise<LocatedTool | undefined> => {
    specs.push(spec);
    if (opts.xdg === undefined) return undefined;
    return { id: spec.id, path: markResolved(opts.xdg), source: 'well-known', probedAt: 0 };
  };
  const os = buildOsInfo(platform, { env: opts.env ?? {} });
  return { runner, specs, deps: { os, runner, locate, graceMs: 30 } };
}

describe('openInBrowser', () => {
  it('runs the fixed /usr/bin/open with the URL alone on macOS', async () => {
    const { runner, deps } = setup('darwin');
    runner.default({ code: 0 });
    const result = await openInBrowser(URL_OK, deps);
    expect(result.opened).toBe(true);
    expect(runner.calls).toHaveLength(1);
    expect(runner.calls[0]?.command).toBe('/usr/bin/open');
    expect(runner.calls[0]?.args).toEqual([URL_OK]);
  });

  it('runs cmd.exe from SystemRoot with an empty window title on Windows', async () => {
    const { runner, deps } = setup('win32', { env: { SystemRoot: 'D:\\Win' } });
    runner.default({ code: 0 });
    const result = await openInBrowser(URL_OK, deps);
    expect(result.opened).toBe(true);
    expect(runner.calls[0]?.command).toBe('D:\\Win\\System32\\cmd.exe');
    expect(runner.calls[0]?.args).toEqual(['/d', '/c', 'start', '', URL_OK]);
  });

  it('falls back to C:\\Windows when SystemRoot is unset', async () => {
    const { runner, deps } = setup('win32');
    runner.default({ code: 0 });
    await openInBrowser(URL_OK, deps);
    expect(runner.calls[0]?.command).toBe('C:\\Windows\\System32\\cmd.exe');
  });

  it('ignores empty or relative SystemRoot and windir values', async () => {
    for (const env of [
      { SystemRoot: '', windir: '' },
      { SystemRoot: 'Windows', windir: '.\\Win' },
    ]) {
      const { runner, deps } = setup('win32', { env });
      runner.default({ code: 0 });
      await openInBrowser(URL_OK, deps);
      expect(runner.calls[0]?.command).toBe('C:\\Windows\\System32\\cmd.exe');
    }

    const { runner, deps } = setup('win32', {
      env: { SystemRoot: 'relative', windir: 'D:\\Win' },
    });
    runner.default({ code: 0 });
    await openInBrowser(URL_OK, deps);
    expect(runner.calls[0]?.command).toBe('D:\\Win\\System32\\cmd.exe');
  });

  it('refuses a URL cmd.exe would reinterpret and runs nothing', async () => {
    const { runner, deps } = setup('win32');
    const result = await openInBrowser('http://127.0.0.1:1/x&calc', deps);
    expect(result.opened).toBe(false);
    expect(result.error).toMatch(/cmd\.exe/);
    expect(runner.calls).toHaveLength(0);
  });

  it('runs the located xdg-open on Linux, asking the locator for xdg-open', async () => {
    const { runner, specs, deps } = setup('linux', { xdg: '/usr/bin/xdg-open' });
    runner.default({ code: 0 });
    const result = await openInBrowser(URL_OK, deps);
    expect(result.opened).toBe(true);
    expect(specs[0]?.binaryNames).toEqual(['xdg-open']);
    expect(specs[0]?.candidates(deps.os)).toEqual(['/usr/bin/xdg-open', '/usr/local/bin/xdg-open']);
    expect(specs[0]?.versionArgs).toEqual(['--version']);
    expect(runner.calls[0]?.command).toBe('/usr/bin/xdg-open');
    expect(runner.calls[0]?.args).toEqual([URL_OK]);
  });

  it('reports a missing xdg-open as a failed result rather than throwing', async () => {
    const { runner, deps } = setup('linux');
    const result = await openInBrowser(URL_OK, deps);
    expect(result.opened).toBe(false);
    expect(result.error).toMatch(/xdg-open is not installed/);
    expect(runner.calls).toHaveLength(0);
  });

  it('reports a non-zero exit as not opened, with stderr', async () => {
    const { runner, deps } = setup('darwin');
    runner.default({ code: 1, stderr: 'no application knows how to open it\n' });
    const result = await openInBrowser(URL_OK, deps);
    expect(result.opened).toBe(false);
    expect(result.error).toContain('no application knows how to open it');
  });

  it('counts a launcher still running after the grace period as opened', async () => {
    const { runner, deps } = setup('linux', { xdg: '/usr/bin/xdg-open' });
    runner.default({ code: 0, delayMs: 300 });
    const result = await openInBrowser(URL_OK, deps);
    expect(result.opened).toBe(true);
  });

  it('does not let a late rejection become an unhandled rejection', async () => {
    const { runner, deps } = setup('darwin');
    runner.default({ delayMs: 80, throws: new Error('spawn failed late') });
    const unhandled: unknown[] = [];
    const listener = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', listener);
    try {
      const result = await openInBrowser(URL_OK, deps);
      expect(result.opened).toBe(true);
      await new Promise((r) => setTimeout(r, 150));
    } finally {
      process.off('unhandledRejection', listener);
    }
    expect(unhandled).toEqual([]);
  });

  it('reports a rejection inside the grace period as not opened', async () => {
    const { runner, deps } = setup('darwin');
    runner.default({ throws: new Error('spawn EACCES') });
    const result = await openInBrowser(URL_OK, deps);
    expect(result.opened).toBe(false);
    expect(result.error).toContain('spawn EACCES');
  });

  it('disables the timeout and tree kill so the opener cannot close the browser', async () => {
    const { runner, deps } = setup('darwin');
    runner.default({ code: 0 });
    await openInBrowser(URL_OK, deps);
    const options = runner.calls[0]?.options;
    expect(options?.timeoutMs).toBe(0);
    expect(options?.killTree).toBe(false);
    expect(options?.signal).toBeUndefined();
  });
});
