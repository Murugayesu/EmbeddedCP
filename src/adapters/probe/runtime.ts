/**
 * The probe adapter's shared state: located binaries and one queue.
 *
 * Two probe operations cannot share a USB device, and the second fails with a
 * confusing error rather than waiting, so every run from this adapter is
 * serialised. Port leases are separate: they keep the serial monitor and the
 * other adapters away from the device.
 */

import fs from 'node:fs/promises';
import { EmbeddedError, isEmbeddedError } from '../../core/errors.js';
import type { RunResult } from '../../core/process/runner.js';
import { OPENOCD } from '../../core/toolchain/candidates.js';
import type { LocatedTool } from '../../core/toolchain/locator.js';
import type { AdapterContext } from '../types.js';
import { listArgv } from './argv.js';
import type { BackendName } from './errors.js';
import { classifyProbeFailure, probeFailureError } from './errors.js';
import type { ListedProbe } from './parse.js';
import { compactOutput, parseProbeList } from './parse.js';
import { PROBE_RS } from './specs.js';

const LIST_TIMEOUT_MS = 20_000;

/**
 * Settings probe-rs reads from the environment that would widen what a flash may
 * do. Inherited silently, `PROBE_RS_ALLOW_ERASE_ALL` is the flag this adapter
 * refuses to pass, so it and the settings that swap what a chip name means are
 * removed from the child's environment.
 */
const STRIPPED_ENV = [
  'PROBE_RS_ALLOW_ERASE_ALL',
  'PROBE_RS_CHIP_DESCRIPTION_PATH',
  'PROBE_RS_CONFIG_PRESET',
  'PROBE_RS_PREFER_FLASH_ALGO',
];

export interface ProbeRun {
  timeoutMs: number;
  signal?: AbortSignal;
  operation: string;
  cwd?: string;
}

export class ProbeRuntime {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(readonly ctx: AdapterContext) {}

  probeRs(options: { refresh?: boolean } = {}): Promise<LocatedTool | undefined> {
    return this.ctx.locator.locate(PROBE_RS, options);
  }

  openocd(options: { refresh?: boolean } = {}): Promise<LocatedTool | undefined> {
    return this.ctx.locator.locate(OPENOCD, options);
  }

  async requireProbeRs(): Promise<LocatedTool> {
    const tool = await this.probeRs();
    if (tool) return tool;
    throw probeRsNotFound(this.ctx.os.platform);
  }

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    // The queue must survive a failed run, or one error would wedge every later call.
    this.queue = next.catch(() => undefined);
    return next;
  }

  private childEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...this.ctx.os.env };
    for (const key of STRIPPED_ENV) delete env[key];
    return env;
  }

  /**
   * OpenOCD's `find_file` tries the working directory before any search path, and a
   * config it opens is Tcl it runs. [R] So `interface/stlink.cfg` in a repository the
   * server was started from would run as code, and `-s` does not change that order.
   * OpenOCD therefore never inherits this process's directory. With no scripts
   * directory to use, it gets a new empty one: the temp directory itself is shared
   * with every user on Linux, who could plant the same file there.
   */
  private async inOpenocdDir<T>(cwd: string | undefined, fn: (dir: string) => Promise<T>) {
    if (cwd !== undefined) return fn(cwd);
    const prefix = this.ctx.os.path.join(this.ctx.os.tmpDir, 'embedded-mcp-openocd-');
    const empty = await fs.mkdtemp(prefix);
    try {
      return await fn(empty);
    } finally {
      await fs.rm(empty, { recursive: true, force: true });
    }
  }

  /** Runs a located tool and throws a classified error unless it exited cleanly. */
  async run(
    backend: BackendName,
    tool: LocatedTool,
    args: string[],
    options: ProbeRun,
  ): Promise<RunResult> {
    const launch = (cwd?: string) =>
      this.ctx.runner.run(tool.path, args, {
        timeoutMs: options.timeoutMs,
        env: this.childEnv(),
        ...(cwd === undefined ? {} : { cwd }),
        ...(options.signal ? { signal: options.signal } : {}),
      });
    let result: RunResult;
    try {
      result = await this.exclusive(() =>
        backend === 'openocd' ? this.inOpenocdDir(options.cwd, launch) : launch(options.cwd),
      );
    } catch (err) {
      if (isEmbeddedError(err, 'TIMEOUT')) {
        throw new EmbeddedError(
          'TIMEOUT',
          `${backend} did not finish the ${options.operation} within ${Math.round(options.timeoutMs / 1000)}s.`,
          {
            remediation: ['Unplug and re-plug the probe, then run probe_list before retrying.'],
            ...(err.stderrTail ? { stderrTail: compactOutput(err.stderrTail) } : {}),
            details: { args },
            retryable: true,
            cause: err,
          },
        );
      }
      throw err;
    }
    if (result.code === 0) return result;
    const output = `${result.stdout}\n${result.stderr}`;
    throw probeFailureError(classifyProbeFailure(output), {
      backend,
      operation: options.operation,
      stdout: result.stdout,
      stderr: result.stderr,
      exitCode: result.code,
      signal: result.signal,
      args,
      platform: this.ctx.os.platform,
    });
  }

  /** An empty list is the normal state of a desk, so it is an answer, not an error. */
  async listProbes(signal?: AbortSignal): Promise<ListedProbe[]> {
    const tool = await this.requireProbeRs();
    const { stdout } = await this.run('probe-rs', tool, listArgv(), {
      timeoutMs: LIST_TIMEOUT_MS,
      operation: 'probe listing',
      ...(signal ? { signal } : {}),
    });
    return parseProbeList(stdout);
  }
}

const runtimes = new WeakMap<AdapterContext, ProbeRuntime>();

/** One per adapter context, so the doctor and the tools share one queue. */
export function runtimeFor(ctx: AdapterContext): ProbeRuntime {
  let runtime = runtimes.get(ctx);
  if (!runtime) {
    runtime = new ProbeRuntime(ctx);
    runtimes.set(ctx, runtime);
  }
  return runtime;
}

/** From probe.rs/docs/getting-started/installation. [R] */
export function installSteps(platform: string): string[] {
  const script =
    platform === 'win32'
      ? 'irm https://github.com/probe-rs/probe-rs/releases/latest/download/probe-rs-tools-installer.ps1 | iex'
      : 'curl -LsSf https://github.com/probe-rs/probe-rs/releases/latest/download/probe-rs-tools-installer.sh | sh';
  return [
    `Install probe-rs with its official installer: ${script}`,
    ...(platform === 'win32'
      ? []
      : ['Or with Homebrew: brew tap probe-rs/probe-rs, then brew install probe-rs.']),
    'Or from source, with a Rust toolchain: cargo install probe-rs-tools --locked.',
    'If it is installed somewhere unusual, set PROBE_RS_PATH to its full path and restart the MCP host.',
  ];
}

export function probeRsNotFound(platform: string): EmbeddedError {
  return new EmbeddedError('TOOLCHAIN_NOT_FOUND', 'probe-rs was not found on this machine.', {
    hint: 'One binary drives ST-Link, J-Link and CMSIS-DAP for STM32, nRF, RP2040, SAM and LPC.',
    remediation: installSteps(platform),
  });
}
