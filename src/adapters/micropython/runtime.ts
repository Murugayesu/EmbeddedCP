/**
 * The MicroPython adapter's access to mpremote: finding it, running it, and
 * turning its failures into errors a person can act on.
 *
 * Failure text is matched on substrings because of where it comes from. A
 * `CommandError` prints `mpremote: <message>`, but `ensure_raw_repl` runs outside
 * mpremote's error handling, so "could not enter raw repl" arrives as an uncaught
 * Python traceback on stderr instead. And "failed to access" says the port may be
 * in use even when the port does not exist (verified with COM99), so the host's
 * own port list has to decide between the two.
 */

import { EmbeddedError, isEmbeddedError } from '../../core/errors.js';
import type { ResolvedExecutable, RunOptions, RunResult } from '../../core/process/runner.js';
import { displayCommand } from '../../core/process/runner.js';
import type { LocateSource } from '../../core/toolchain/locator.js';
import type { AdapterContext } from '../types.js';
import { assertExplicitPort } from './argv.js';
import { installSteps, MODULE_PREFIX, MPREMOTE, mpremoteModuleSpec } from './specs.js';

export interface MpremoteCli {
  path: ResolvedExecutable;
  /** `-m mpremote` when the executable is a Python interpreter. */
  prefix: string[];
  version?: string;
  source: LocateSource;
}

export interface CliRun {
  timeoutMs: number;
  signal?: AbortSignal;
  /** Names the operation in error messages. */
  operation: string;
  /** Absent for commands that do not touch a board. */
  port?: string;
}

export class MpremoteRuntime {
  constructor(readonly ctx: AdapterContext) {}

  async locate(options: { refresh?: boolean } = {}): Promise<MpremoteCli | undefined> {
    const script = await this.ctx.locator.locate(MPREMOTE, options);
    if (script) {
      return {
        path: script.path,
        prefix: [],
        source: script.source,
        ...(script.version ? { version: script.version } : {}),
      };
    }
    // An unusable MPREMOTE_PATH stays a failure: quietly running a different
    // mpremote than the one the user named would be worse than stopping.
    const trace = await this.ctx.locator.explain(MPREMOTE);
    if (trace.overrideValue !== undefined) return undefined;

    const module = await this.ctx.locator.locate(
      mpremoteModuleSpec({ os: this.ctx.os, runner: this.ctx.runner }),
      options,
    );
    if (!module) return undefined;
    return {
      path: module.path,
      prefix: MODULE_PREFIX,
      source: module.source,
      ...(module.version ? { version: module.version } : {}),
    };
  }

  async require(): Promise<MpremoteCli> {
    const cli = await this.locate();
    if (cli) return cli;
    throw new EmbeddedError('TOOLCHAIN_NOT_FOUND', 'mpremote was not found on this machine.', {
      hint: 'Every mpy_ operation over a serial port goes through it. CircuitPython drives do not need it.',
      remediation: installSteps(this.ctx.os),
    });
  }

  display(cli: MpremoteCli, args: readonly string[]): string {
    return displayCommand(cli.path, [...cli.prefix, ...args]);
  }

  /** Runs mpremote, returning whatever it did; a failed exit is not an exception. */
  spawn(cli: MpremoteCli, args: readonly string[], options: RunOptions): Promise<RunResult> {
    assertExplicitPort(args);
    return this.ctx.runner.run(cli.path, [...cli.prefix, ...args], options);
  }

  /** Runs mpremote and throws a classified error unless it plainly succeeded. */
  async run(cli: MpremoteCli, args: string[], options: CliRun): Promise<RunResult> {
    let result: RunResult;
    try {
      result = await this.spawn(cli, args, {
        timeoutMs: options.timeoutMs,
        ...(options.signal ? { signal: options.signal } : {}),
      });
    } catch (err) {
      if (isEmbeddedError(err, 'TIMEOUT')) {
        throw new EmbeddedError(
          'TIMEOUT',
          `mpremote did not finish the ${options.operation} within ${Math.round(options.timeoutMs / 1000)}s.`,
          {
            remediation: [
              'Press the board reset button if it has stopped answering.',
              'A copy that was cut short can leave a partial file; check with mpy_ls.',
            ],
            ...(err.stderrTail ? { stderrTail: err.stderrTail } : {}),
            details: { args },
            retryable: true,
            cause: err,
          },
        );
      }
      throw err;
    }
    if (result.code === 0) return result;
    throw await this.failure(result, options);
  }

  /** Classifies a failed run. Also used by `mpy_run` once a traceback is ruled out. */
  async failure(
    result: Pick<RunResult, 'code' | 'stderr' | 'stdout'>,
    options: Pick<CliRun, 'operation' | 'port'>,
  ): Promise<EmbeddedError> {
    const { stderr } = result;
    const stderrTail = stderr;
    const details = { exitCode: result.code, ...(options.port ? { port: options.port } : {}) };

    if (stderr.includes('failed to access')) return this.accessFailure(result, options);
    if (stderr.includes('could not enter raw repl')) {
      return new EmbeddedError(
        'TARGET_NOT_FOUND',
        `The board on ${options.port ?? 'this port'} did not answer as MicroPython.`,
        {
          hint: 'mpremote interrupts a running program with Ctrl-C and then waits for the raw REPL prompt.',
          remediation: [
            'Press the reset button and try again: a program may be ignoring Ctrl-C.',
            'Check the board runs MicroPython. An Arduino sketch or other firmware never answers.',
            'For a CircuitPython board, use its CIRCUITPY drive instead of a port.',
          ],
          stderrTail,
          details,
          retryable: true,
        },
      );
    }
    if (/no space left/i.test(stderr)) {
      return new EmbeddedError('SIZE_OVERFLOW', 'The board ran out of filesystem space.', {
        remediation: ['Check free space with mpy_info, and remove files from the board by hand.'],
        stderrTail,
        details,
      });
    }

    const message = /^mpremote: (.+)$/m.exec(stderr)?.[1]?.trim();
    return new EmbeddedError(
      'TOOL_FAILED',
      message
        ? `mpremote failed during the ${options.operation}: ${message}`
        : `mpremote failed during the ${options.operation} with exit ${result.code}.`,
      {
        remediation: ['Read stderrTail; if it is an argument error, update mpremote.'],
        stderrTail,
        details,
      },
    );
  }

  private async accessFailure(
    result: Pick<RunResult, 'stderr'>,
    options: Pick<CliRun, 'port'>,
  ): Promise<EmbeddedError> {
    const port = options.port ?? 'the port';
    let attached = true;
    try {
      const ports = await this.ctx.enumerator.list({ includeAll: true });
      attached = ports.some((p) => p.path.toLowerCase() === port.toLowerCase());
    } catch {
      // Without a port list the message cannot be narrowed; "busy" stays the guess.
    }
    if (!attached) {
      return new EmbeddedError('PORT_NOT_FOUND', `${port} does not exist on this computer.`, {
        remediation: ['Run port_list to see what is connected, then pass one of those.'],
        stderrTail: result.stderr,
        details: { port },
        retryable: true,
      });
    }
    return new EmbeddedError('PORT_BUSY_EXTERNAL', `${port} could not be opened.`, {
      hint: 'Another program has it open, or this account may not use serial ports.',
      remediation: [
        'Close Thonny, an Arduino serial monitor, or anything else using the port.',
        this.ctx.os.platform === 'linux'
          ? 'On Linux, check you are in the dialout group: `sudo usermod -aG dialout $USER`, then log in again.'
          : 'Then unplug the board and plug it back in.',
      ],
      stderrTail: result.stderr,
      details: { port },
      retryable: true,
    });
  }
}

/** One runtime per adapter context, so the doctor and the tools share one located binary. */
const runtimes = new WeakMap<AdapterContext, MpremoteRuntime>();

export function runtimeFor(ctx: AdapterContext): MpremoteRuntime {
  let runtime = runtimes.get(ctx);
  if (!runtime) {
    runtime = new MpremoteRuntime(ctx);
    runtimes.set(ctx, runtime);
  }
  return runtime;
}
