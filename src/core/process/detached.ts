/**
 * Starting a desktop application that must outlive the call that started it.
 *
 * `ProcessRunner.run()` waits for exit and `spawnLongLived()` keeps the child
 * on pipes under supervision; both are wrong for a GUI program such as the
 * Arduino IDE. The IDE runs until the human closes it, may outlive this server,
 * and must not hold this server's stdio: those pipes are the MCP channel, and a
 * GUI child writing to a pipe nobody drains can stall.
 *
 * The same rules as the runner apply. No shell, an argv array only, and the
 * executable is a `ResolvedExecutable` that only the toolchain locator or user
 * configuration can mint. Batch files are refused outright: they would need
 * cmd.exe, and nothing launched this way needs one.
 */

import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { spawn } from 'node:child_process';
import { EmbeddedError } from '../errors.js';
import { isBatchScript } from '../os/platform.js';
import type { ResolvedExecutable } from './runner.js';
import { displayCommand } from './runner.js';

export interface DetachedLaunchOptions {
  cwd?: string;
  /** Replaces the environment entirely when given; omitted inherits this process's. */
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

export interface DetachedLaunch {
  pid?: number;
  /** A human-readable rendering of the command line. Never executed. */
  display: string;
}

export interface DetachedLauncher {
  /**
   * Resolves as soon as the operating system has started the process, not
   * when it exits. Rejects when it could not be started at all.
   */
  launchDetached(
    cmd: ResolvedExecutable,
    args: readonly string[],
    options?: DetachedLaunchOptions,
  ): Promise<DetachedLaunch>;
}

/** Injected so tests can assert what would be spawned without spawning it. */
export type SpawnFunction = (file: string, args: string[], options: SpawnOptions) => ChildProcess;

export class RealDetachedLauncher implements DetachedLauncher {
  constructor(private readonly spawnFn: SpawnFunction = spawn) {}

  launchDetached(
    cmd: ResolvedExecutable,
    args: readonly string[],
    options: DetachedLaunchOptions = {},
  ): Promise<DetachedLaunch> {
    const platform = options.platform ?? process.platform;
    const display = displayCommand(cmd, args);

    if (platform === 'win32' && isBatchScript(cmd)) {
      return Promise.reject(
        new EmbeddedError('ARG_UNSAFE_FOR_CMD', 'A batch file cannot be launched detached.', {
          hint: 'Only a real executable can be started without cmd.exe.',
          details: { command: cmd },
        }),
      );
    }

    const spawnOptions: SpawnOptions = {
      shell: false,
      // Own process group on POSIX, no console and no inherited console on
      // Windows: the program survives this server and shares nothing with it.
      detached: true,
      stdio: 'ignore',
      // windowsHide asks Windows to start the program's first window hidden,
      // which is the opposite of the point of opening an IDE.
      windowsHide: false,
    };
    if (options.cwd !== undefined) spawnOptions.cwd = options.cwd;
    if (options.env !== undefined) spawnOptions.env = options.env;

    return new Promise<DetachedLaunch>((resolve, reject) => {
      let child: ChildProcess;
      try {
        child = this.spawnFn(cmd, [...args], spawnOptions);
      } catch (err) {
        reject(launchFailure(err, cmd, args));
        return;
      }
      const onError = (err: Error) => reject(launchFailure(err, cmd, args));
      child.once('error', onError);
      child.once('spawn', () => {
        child.off('error', onError);
        // A later error (the program crashing, say) is not this call's to
        // report, but an unhandled 'error' event would take the server down.
        child.on('error', () => {});
        // Without unref this server's event loop would wait for the IDE to exit.
        child.unref();
        resolve({ ...(child.pid === undefined ? {} : { pid: child.pid }), display });
      });
    });
  }
}

function launchFailure(err: unknown, cmd: string, args: readonly string[]): EmbeddedError {
  const code = (err as NodeJS.ErrnoException)?.code;
  const details = { command: cmd, args: [...args] };
  if (code === 'ENOENT') {
    return new EmbeddedError('TOOLCHAIN_NOT_FOUND', `\`${cmd}\` was not found.`, {
      details,
      cause: err,
    });
  }
  if (code === 'EACCES' || code === 'EPERM') {
    return new EmbeddedError('TOOL_NOT_EXECUTABLE', `\`${cmd}\` could not be started.`, {
      details,
      cause: err,
    });
  }
  return new EmbeddedError(
    'INTERNAL',
    `Failed to start \`${cmd}\`: ${(err as Error)?.message ?? err}`,
    { details, cause: err },
  );
}
