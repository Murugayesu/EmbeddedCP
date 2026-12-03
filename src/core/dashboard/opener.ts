/**
 * Opening the dashboard URL in the user's default browser.
 *
 * The server can print a link, but a person watching a board wants the chart
 * to appear. The executable is never taken from tool input: macOS and Windows
 * use fixed system paths, and Linux finds `xdg-open` through the locator.
 *
 * Failure here is data, not an exception. The dashboard has already started
 * and its URL still works, so the caller reports the failure next to the link.
 */

import type { OsInfo } from '../os/platform.js';
import { isSafeCmdArg } from '../process/bat.js';
import type { ProcessRunner, RunResult } from '../process/runner.js';
import { markResolved } from '../process/runner.js';
import type { LocatedTool, ToolSpec } from '../toolchain/locator.js';

export interface BrowserOpenResult {
  opened: boolean;
  display?: string;
  error?: string;
}

export interface BrowserOpenDeps {
  os: OsInfo;
  runner: ProcessRunner;
  locate: (spec: ToolSpec) => Promise<LocatedTool | undefined>;
  /** Overridable so tests need not wait the real five seconds. */
  graceMs?: number;
}

/**
 * Long enough for a launcher that fails to say so, short enough that a
 * launcher which stays in the foreground does not stall the tool call.
 */
const DEFAULT_GRACE_MS = 5_000;

export const XDG_OPEN_SPEC: ToolSpec = {
  id: 'xdg-open',
  binaryNames: ['xdg-open'],
  candidates: () => ['/usr/bin/xdg-open', '/usr/local/bin/xdg-open'],
  versionArgs: ['--version'],
  parseVersion: () => undefined,
};

export function windowsCmdPath(os: OsInfo): string {
  const root =
    [os.env.SystemRoot, os.env.windir].find((dir) => dir && /^[A-Za-z]:\\/.test(dir)) ??
    'C:\\Windows';
  return os.path.join(root, 'System32', 'cmd.exe');
}

interface Launch {
  file: string;
  args: string[];
}

export async function openInBrowser(
  url: string,
  deps: BrowserOpenDeps,
): Promise<BrowserOpenResult> {
  const launch = await planLaunch(url, deps);
  if ('error' in launch) return { opened: false, error: launch.error };

  const display = [launch.file, ...launch.args].join(' ');
  // Mapping rejection into a value up front means a run that fails after the
  // race is lost still has a handler, so it cannot surface as unhandled.
  const settled = deps.runner
    .run(markResolved(launch.file), launch.args, {
      // 0 disables the timer: a timeout that killed the tree would close the
      // browser, which xdg-open may be running in the foreground.
      timeoutMs: 0,
      killTree: false,
    })
    .then(
      (result): Settled => ({ kind: 'done', result }),
      (error: unknown): Settled => ({ kind: 'threw', error }),
    );

  let timer: NodeJS.Timeout | undefined;
  const grace = new Promise<Settled>((resolve) => {
    timer = setTimeout(() => resolve({ kind: 'still-running' }), deps.graceMs ?? DEFAULT_GRACE_MS);
  });
  const outcome = await Promise.race([settled, grace]);
  if (timer) clearTimeout(timer);

  if (outcome.kind === 'still-running') return { opened: true, display };
  if (outcome.kind === 'threw') {
    return { opened: false, display, error: errorText(outcome.error) };
  }
  if (outcome.result.code === 0) return { opened: true, display };
  return { opened: false, display, error: failureText(outcome.result) };
}

type Settled =
  | { kind: 'done'; result: RunResult }
  | { kind: 'threw'; error: unknown }
  | { kind: 'still-running' };

async function planLaunch(url: string, deps: BrowserOpenDeps): Promise<Launch | { error: string }> {
  switch (deps.os.platform) {
    case 'darwin':
      return { file: '/usr/bin/open', args: [url] };
    case 'win32': {
      // cmd re-parses its command line, and metacharacters in the URL could
      // start a second command. A generated URL is hex, digits and slashes.
      if (!isSafeCmdArg(url)) {
        return {
          error: 'The URL contains characters cmd.exe would reinterpret, so it was not opened.',
        };
      }
      // [R] Not run on Windows. The empty argument is the window title that
      // `start` would otherwise take from a quoted first argument.
      return { file: windowsCmdPath(deps.os), args: ['/d', '/c', 'start', '', url] };
    }
    default: {
      // [R] Not run on Linux.
      const found = await deps.locate(XDG_OPEN_SPEC);
      if (!found) {
        return { error: 'xdg-open is not installed, so no browser could be opened.' };
      }
      return { file: found.path, args: [url] };
    }
  }
}

function failureText(result: RunResult): string {
  const detail = result.stderr.trim();
  const base = `The browser opener exited with code ${result.code ?? 'none'}`;
  return detail === '' ? `${base}.` : `${base}: ${detail}`;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
