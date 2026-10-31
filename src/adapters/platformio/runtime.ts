/**
 * The PlatformIO adapter's shared state: the located binary, the environment its
 * child processes run in, and reading a project's configuration.
 */

import { EmbeddedError, isEmbeddedError } from '../../core/errors.js';
import type { OsInfo } from '../../core/os/platform.js';
import type { RunResult, StreamName } from '../../core/process/runner.js';
import { displayCommand } from '../../core/process/runner.js';
import type { LocatedTool } from '../../core/toolchain/locator.js';
import type { AdapterContext } from '../types.js';
import { projectConfigArgv } from './argv.js';
import type { ProjectConfig } from './config.js';
import { parseProjectConfig } from './config.js';
import { udevSteps } from './errors.js';
import { tailLines } from './parse.js';
import { PIO } from './specs.js';

/** The unfiltered board list is 600 KB, and a verbose failure can run past the default. */
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const CONFIG_TIMEOUT_MS = 60_000;

export interface PioRun {
  timeoutMs: number;
  signal?: AbortSignal;
  onLine?: (line: string, stream: StreamName) => void;
}

/**
 * Everything the user set is passed through, `PLATFORMIO_CORE_DIR` above all:
 * ignoring it would install a second copy of every toolchain.
 *
 * `PYTHONUTF8` because gcc's quotes reach Python as UTF-8, and on a Windows
 * console code page its output layer can fail on them. `LANGUAGE` keeps a
 * localized gcc from translating the words the parser reads; `[R]` no translated
 * toolchain has been run.
 */
export function pioEnv(os: OsInfo): NodeJS.ProcessEnv {
  return {
    ...os.env,
    PLATFORMIO_DISABLE_PROGRESSBAR: 'true',
    PLATFORMIO_SETTING_ENABLE_TELEMETRY: 'false',
    PLATFORMIO_DISABLE_UPGRADE_CHECK: 'true',
    PLATFORMIO_NO_ANSI: 'true',
    PYTHONIOENCODING: 'utf-8',
    PYTHONUTF8: '1',
    LANGUAGE: 'en',
  };
}

export class PioRuntime {
  constructor(readonly ctx: AdapterContext) {}

  locate(options: { refresh?: boolean } = {}): Promise<LocatedTool | undefined> {
    return this.ctx.locator.locate(PIO, options);
  }

  async require(): Promise<LocatedTool> {
    const tool = await this.locate();
    if (tool) return tool;
    throw pioNotFound(this.ctx.os);
  }

  async display(args: readonly string[]): Promise<string> {
    return displayCommand((await this.require()).path, args);
  }

  /** Exit status is the caller's to read: a failed build is a result, not an error. */
  async run(args: readonly string[], options: PioRun): Promise<RunResult> {
    const tool = await this.require();
    try {
      return await this.ctx.runner.run(tool.path, args, {
        env: pioEnv(this.ctx.os),
        timeoutMs: options.timeoutMs,
        maxOutputBytes: MAX_OUTPUT_BYTES,
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.onLine ? { onLine: options.onLine } : {}),
      });
    } catch (err) {
      if (!isEmbeddedError(err, 'TIMEOUT')) throw err;
      throw new EmbeddedError(
        'TIMEOUT',
        `PlatformIO did not finish within ${Math.round(options.timeoutMs / 1000)}s.`,
        {
          hint: 'The first use of a platform downloads its toolchain, which can take many minutes.',
          remediation: [
            'Call again: finished downloads are kept, so the next run starts further on.',
            'Raise timeoutMs if the build itself is the slow part.',
          ],
          ...(err.stderrTail ? { stderrTail: err.stderrTail } : {}),
          details: { args },
          retryable: true,
          cause: err,
        },
      );
    }
  }

  /** The merged configuration; see `config.ts` for why the file is not read directly. */
  async projectConfig(project: string, signal?: AbortSignal): Promise<ProjectConfig> {
    const result = await this.run(projectConfigArgv(project), {
      timeoutMs: CONFIG_TIMEOUT_MS,
      ...(signal ? { signal } : {}),
    });
    if (result.code === 0) {
      try {
        return parseProjectConfig(result.stdout);
      } catch (err) {
        throw new EmbeddedError(
          'TOOL_FAILED',
          'PlatformIO printed a configuration this server could not read.',
          {
            remediation: ['Run `pio project config` in the project and check its output.'],
            details: { project },
            cause: err,
          },
        );
      }
    }
    throw configFailure(project, result);
  }
}

function configFailure(project: string, result: RunResult): EmbeddedError {
  const output = `${result.stdout}\n${result.stderr}`;
  if (/NotPlatformIOProjectError/.test(output)) {
    return new EmbeddedError('PROJECT_NOT_FOUND', `${project} has no platformio.ini.`, {
      remediation: [
        'Pass the folder holding platformio.ini, or create a project there with pio_init.',
      ],
      details: { project },
    });
  }
  if (/InvalidProjectConfError/.test(output)) {
    return new EmbeddedError(
      'UNSUPPORTED_PROJECT',
      `The platformio.ini in ${project} is not valid.`,
      {
        remediation: ['Fix the error in stderrTail, then try again.'],
        stderrTail: tailLines(output, 8),
        details: { project },
      },
    );
  }
  return new EmbeddedError('TOOL_FAILED', `PlatformIO could not read the project in ${project}.`, {
    remediation: ['Read stderrTail for the reason.'],
    stderrTail: tailLines(output, 12),
    details: { project, exitCode: result.code },
  });
}

/**
 * One runtime per adapter context. Keyed weakly by the context, so two servers
 * in one process (as in the tests) never share anything.
 */
const runtimes = new WeakMap<AdapterContext, PioRuntime>();

export function runtimeFor(ctx: AdapterContext): PioRuntime {
  let runtime = runtimes.get(ctx);
  if (!runtime) {
    runtime = new PioRuntime(ctx);
    runtimes.set(ctx, runtime);
  }
  return runtime;
}

export function installSteps(os: OsInfo): string[] {
  const common = 'Or install the PlatformIO IDE extension in VS Code, which brings its own copy.';
  const override =
    'If it is installed somewhere unusual, set PIO_PATH to the full path of pio and restart the MCP host.';
  if (os.platform === 'win32') {
    return [
      'Install it with pipx: `py -m pip install --user pipx`, then `pipx install platformio`. `uv tool install platformio` works too.',
      common,
      override,
    ];
  }
  if (os.platform === 'darwin') {
    return [
      'Install it with Homebrew: `brew install platformio`. `pipx install platformio` works too.',
      common,
      override,
    ];
  }
  return ['Install it with pipx: `pipx install platformio`.', common, ...udevSteps(), override];
}

export function pioNotFound(os: OsInfo): EmbeddedError {
  return new EmbeddedError(
    'TOOLCHAIN_NOT_FOUND',
    'PlatformIO Core was not found on this machine.',
    {
      hint: 'The pio_* tools drive its `pio` command.',
      remediation: installSteps(os),
    },
  );
}
