/**
 * The single place this server starts a subprocess.
 *
 * Everything a tool runs goes through here, which is what makes the safety
 * properties checkable in one file rather than argued about per adapter:
 *
 *   - No shell, ever. Arguments are passed as an argv array, so a filename with
 *     a space or a semicolon is data, never syntax.
 *   - The executable is a `ResolvedExecutable`, a branded type only the
 *     toolchain locator or explicit user configuration can mint. Tool input
 *     cannot become the thing that gets executed.
 *   - Timeouts kill the whole process tree, not just the direct child.
 *   - Output is bounded, so a runaway build cannot exhaust memory.
 */

import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { EmbeddedError } from '../errors.js';
import { isBatchScript } from '../os/platform.js';
import { buildBatchInvocation } from './bat.js';
import { killTree } from './kill-tree.js';
import { LineSplitter, OutputCollector } from './output-collector.js';

declare const resolvedExecutableBrand: unique symbol;

/**
 * An executable path that has been through discovery or explicit configuration.
 *
 * The brand is compile-time only; `markResolved` is the sole way to create one,
 * and it lives next to the locator so a grep for it shows every trust boundary.
 */
export type ResolvedExecutable = string & { readonly [resolvedExecutableBrand]: true };

export function markResolved(path: string): ResolvedExecutable {
  return path as ResolvedExecutable;
}

export type StreamName = 'stdout' | 'stderr';

export interface RunOptions {
  cwd?: string;
  /** Replaces the environment entirely when given; callers merge deliberately. */
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
  maxOutputBytes?: number;
  onLine?: (line: string, stream: StreamName) => void;
  stdin?: string;
  killTree?: boolean;
  platform?: NodeJS.Platform;
}

export interface RunResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  durationMs: number;
  timedOut: boolean;
  cancelled: boolean;
  command: string;
  args: string[];
  /** A human-readable rendering of the command line, for dry runs and logs. */
  display: string;
  cwd?: string;
}

export interface ProcessRunner {
  run(cmd: ResolvedExecutable, args: readonly string[], options?: RunOptions): Promise<RunResult>;
}

export interface SpawnLongLivedOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  killTree?: boolean;
}

export interface LongLivedExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** Set when the child never started, rather than started and exited. */
  error?: EmbeddedError;
}

/**
 * A child that outlives the call that started it.
 *
 * `run()` buffers output and resolves on exit, which is the wrong shape for a
 * serial monitor: that one has to stay up for minutes, stream bytes as they
 * arrive, and take input. Output is raw here rather than line-split, because the
 * caller is retaining bytes and must not have chunk boundaries decided for it.
 */
export interface LongLivedProcess {
  readonly pid?: number;
  readonly display: string;
  onStdout(handler: (chunk: Buffer) => void): void;
  onStderr(handler: (chunk: Buffer) => void): void;
  onExit(handler: (exit: LongLivedExit) => void): void;
  write(data: Buffer): Promise<void>;
  stop(): Promise<void>;
}

/**
 * Kept separate from `ProcessRunner` so the one-shot contract stays the thing
 * almost every caller depends on, and a test double is not forced to implement
 * process supervision it never uses.
 */
export interface LongLivedRunner {
  spawnLongLived(
    cmd: ResolvedExecutable,
    args: readonly string[],
    options?: SpawnLongLivedOptions,
  ): LongLivedProcess;
}

export const DEFAULT_TIMEOUT_MS = 120_000;
export const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;

export class RealProcessRunner implements ProcessRunner {
  async run(
    cmd: ResolvedExecutable,
    args: readonly string[],
    options: RunOptions = {},
  ): Promise<RunResult> {
    if (options.signal?.aborted) {
      throw new EmbeddedError('CANCELLED', `\`${basename(cmd)}\` was cancelled before it started.`);
    }
    const platform = options.platform ?? process.platform;
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    const wantsKillTree = options.killTree ?? true;
    const started = Date.now();

    const invocation = resolveInvocation(cmd, args, platform, options.env ?? process.env);
    const spawnOptions: SpawnOptions = {
      cwd: options.cwd,
      env: options.env,
      // A shell would reintroduce metacharacter parsing; the batch path below
      // handles the one case that genuinely needs cmd.exe.
      shell: false,
      windowsHide: true,
      // On POSIX this makes the child a process-group leader so the whole tree
      // can be signalled. Meaningless (and harmless) on Windows.
      detached: platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    };
    if (invocation.windowsVerbatimArguments) {
      spawnOptions.windowsVerbatimArguments = true;
    }

    let child: ChildProcess;
    try {
      child = spawn(invocation.file, invocation.args, spawnOptions);
    } catch (err) {
      throw spawnFailure(err, cmd, args);
    }

    const stdout = new OutputCollector({ maxBytes: maxOutputBytes });
    const stderr = new OutputCollector({ maxBytes: maxOutputBytes });
    const stdoutLines = new LineSplitter();
    const stderrLines = new LineSplitter();

    const wire = (stream: StreamName, collector: OutputCollector, splitter: LineSplitter) => {
      const source = stream === 'stdout' ? child.stdout : child.stderr;
      source?.on('data', (chunk: Buffer) => {
        collector.push(chunk);
        if (!options.onLine) return;
        for (const line of splitter.push(chunk)) options.onLine(line, stream);
      });
    };
    wire('stdout', stdout, stdoutLines);
    wire('stderr', stderr, stderrLines);

    // A child that exits without reading raises EPIPE here on POSIX, and with no
    // listener that error event would take the whole server down.
    child.stdin?.on('error', () => {});
    if (options.stdin !== undefined) {
      child.stdin?.end(options.stdin);
    } else {
      // Never inherit the host's stdin: that is the MCP input channel.
      child.stdin?.end();
    }

    let timedOut = false;
    let cancelled = false;

    const stop = async () => {
      if (wantsKillTree) await killTree(child, { platform, env: options.env });
      else child.kill('SIGTERM');
    };

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            void stop();
          }, timeoutMs)
        : undefined;

    const onAbort = () => {
      cancelled = true;
      void stop();
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    // An abort that raced with setup must still stop the process we just spawned.
    if (options.signal?.aborted) onAbort();

    try {
      const { code, signal } = await waitForClose(child, cmd, args);

      if (options.onLine) {
        const trailingOut = stdoutLines.flush();
        if (trailingOut !== undefined) options.onLine(trailingOut, 'stdout');
        const trailingErr = stderrLines.flush();
        if (trailingErr !== undefined) options.onLine(trailingErr, 'stderr');
      }

      const result: RunResult = {
        code,
        signal,
        stdout: stdout.toString(),
        stderr: stderr.toString(),
        truncated: stdout.truncated || stderr.truncated,
        durationMs: Date.now() - started,
        timedOut,
        cancelled,
        command: cmd,
        args: [...args],
        display: displayCommand(cmd, args),
        cwd: options.cwd,
      };

      if (timedOut) {
        throw new EmbeddedError(
          'TIMEOUT',
          `\`${basename(cmd)}\` did not finish within ${timeoutMs} ms.`,
          {
            remediation: [
              'Raise timeoutMs for this call if the operation is genuinely slow.',
              'Check that the board or probe is connected and not waiting for input.',
            ],
            stderrTail: result.stderr,
            details: { durationMs: result.durationMs, display: result.display },
            retryable: true,
          },
        );
      }
      if (cancelled) {
        throw new EmbeddedError('CANCELLED', `\`${basename(cmd)}\` was cancelled.`, {
          details: { durationMs: result.durationMs },
        });
      }
      return result;
    } finally {
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
    }
  }

  spawnLongLived(
    cmd: ResolvedExecutable,
    args: readonly string[],
    options: SpawnLongLivedOptions = {},
  ): LongLivedProcess {
    const platform = options.platform ?? process.platform;
    const invocation = resolveInvocation(cmd, args, platform, options.env ?? process.env);
    const spawnOptions: SpawnOptions = {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      windowsHide: true,
      detached: platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    };
    if (invocation.windowsVerbatimArguments) {
      spawnOptions.windowsVerbatimArguments = true;
    }

    let child: ChildProcess;
    try {
      child = spawn(invocation.file, invocation.args, spawnOptions);
    } catch (err) {
      throw spawnFailure(err, cmd, args);
    }
    return new SupervisedChild(child, cmd, args, platform, options.killTree ?? true, options.env);
  }
}

class SupervisedChild implements LongLivedProcess {
  readonly display: string;
  private exit?: LongLivedExit;
  private exitHandler?: (exit: LongLivedExit) => void;

  constructor(
    private readonly child: ChildProcess,
    cmd: ResolvedExecutable,
    args: readonly string[],
    private readonly platform: NodeJS.Platform,
    private readonly wantsKillTree: boolean,
    private readonly env?: NodeJS.ProcessEnv,
  ) {
    this.display = displayCommand(cmd, args);
    // A write racing the child's exit raises EPIPE on the pipe itself, which
    // would otherwise reach the process as an unhandled error event.
    child.stdin?.on('error', () => {});
    child.once('error', (err) =>
      this.finish({ ...EXIT_UNKNOWN, error: spawnFailure(err, cmd, args) }),
    );
    child.once('close', (code, signal) => this.finish({ code, signal }));
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  onStdout(handler: (chunk: Buffer) => void): void {
    this.child.stdout?.on('data', handler);
  }

  onStderr(handler: (chunk: Buffer) => void): void {
    this.child.stderr?.on('data', handler);
  }

  onExit(handler: (exit: LongLivedExit) => void): void {
    this.exitHandler = handler;
    if (this.exit) handler(this.exit);
  }

  write(data: Buffer): Promise<void> {
    return new Promise((resolve, reject) => {
      const stdin = this.child.stdin;
      if (!stdin || stdin.destroyed) {
        reject(
          new EmbeddedError('TOOL_FAILED', `\`${this.display}\` is no longer accepting input.`, {
            remediation: ['Close the session and open a new one.'],
          }),
        );
        return;
      }
      stdin.write(data, (err) => (err ? reject(err) : resolve()));
    });
  }

  async stop(): Promise<void> {
    if (this.exit) return;
    if (this.wantsKillTree) {
      await killTree(this.child, { platform: this.platform, env: this.env });
    } else {
      this.child.kill('SIGTERM');
    }
  }

  private finish(exit: LongLivedExit): void {
    if (this.exit) return;
    this.exit = exit;
    this.exitHandler?.(exit);
  }
}

const EXIT_UNKNOWN = { code: null, signal: null } as const;

/** Batch files are the one case that must go through cmd.exe. */
function resolveInvocation(
  cmd: string,
  args: readonly string[],
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv = process.env,
): { file: string; args: string[]; windowsVerbatimArguments?: true } {
  if (platform === 'win32' && isBatchScript(cmd)) {
    return buildBatchInvocation(cmd, args, undefined, env);
  }
  return { file: cmd, args: [...args] };
}

function waitForClose(
  child: ChildProcess,
  cmd: string,
  args: readonly string[],
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolve, reject) => {
    child.once('error', (err) => reject(spawnFailure(err, cmd, args)));
    // 'close' rather than 'exit': stdio must be drained before we read it.
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
}

function spawnFailure(err: unknown, cmd: string, args: readonly string[]): EmbeddedError {
  const code = (err as NodeJS.ErrnoException)?.code;
  const details = { command: cmd, args: [...args] };
  if (code === 'ENOENT' && existsSync(cmd)) {
    // The file is there, so what is missing is something it needs in order to
    // start. On Linux that is the classic 32-bit binary on a 64-bit-only system,
    // where the kernel reports the absent ELF loader as ENOENT for the program.
    return new EmbeddedError('TOOL_NOT_EXECUTABLE', `\`${cmd}\` exists but could not be started.`, {
      hint: 'A missing interpreter or ELF loader, or a working directory that does not exist, is reported as if the program itself were missing.',
      remediation: [
        'Check that the working directory exists.',
        'On Linux, run `file` on the program: it may be built for another architecture, or be a script whose interpreter is not installed.',
      ],
      details,
      cause: err,
    });
  }
  if (code === 'ENOENT') {
    return new EmbeddedError('TOOLCHAIN_NOT_FOUND', `\`${cmd}\` was not found.`, {
      remediation: ['Run the doctor tool to see where this server looked for it.'],
      details,
      cause: err,
    });
  }
  if (code === 'EACCES' || code === 'EPERM') {
    return new EmbeddedError('TOOL_NOT_EXECUTABLE', `\`${cmd}\` is not executable.`, {
      remediation: [
        `Check the file's permissions (chmod +x on macOS and Linux), and that its filesystem is not mounted noexec.`,
      ],
      details,
      cause: err,
    });
  }
  return new EmbeddedError(
    'INTERNAL',
    `Failed to start \`${cmd}\`: ${(err as Error)?.message ?? err}`,
    {
      details,
      cause: err,
    },
  );
}

function basename(p: string): string {
  const parts = p.split(/[\\/]/);
  return parts[parts.length - 1] ?? p;
}

/** Renders a command line for humans. Never used to actually execute anything. */
export function displayCommand(cmd: string, args: readonly string[]): string {
  const quote = (s: string) => (/[\s"'|&;<>$`\\]/.test(s) ? JSON.stringify(s) : s);
  return [quote(cmd), ...args.map(quote)].join(' ');
}
