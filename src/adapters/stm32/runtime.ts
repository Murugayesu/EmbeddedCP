/**
 * The STM32 adapter's shared state: located binaries and the probe queue.
 *
 * An ST-Link serves one programmer session at a time, and a second
 * STM32_Programmer_CLI started while the first holds the probe fails with a USB
 * error rather than waiting. Every CLI run from this adapter therefore goes
 * through one in-process queue, so two tool calls from an eager model are
 * serialised instead of colliding. Port leases are separate: they keep the
 * serial monitor and other tools of this server away from the device.
 */

import fs from 'node:fs/promises';
import { EmbeddedError, isEmbeddedError } from '../../core/errors.js';
import type { ResolvedExecutable, RunResult } from '../../core/process/runner.js';
import { displayCommand } from '../../core/process/runner.js';
import type { LocatedTool } from '../../core/toolchain/locator.js';
import type { AdapterContext } from '../types.js';
import { listDfuArgv, listProbesArgv } from './argv.js';
import { classifyFailure, failureError } from './errors.js';
import { detectHolders } from './holders.js';
import type { DfuDevice, ProbeListing } from './parse.js';
import { errorLines, parseDeviceInfo, parseDfuList, parseProbeList } from './parse.js';
import { PROCESS_LISTER, STM32_PROGRAMMER_CLI, STM32CUBEIDE_HEADLESS } from './specs.js';

const LIST_TIMEOUT_MS = 20_000;

export interface CliRun {
  timeoutMs: number;
  signal?: AbortSignal;
  /** Names the operation in error messages. */
  operation: string;
  connectMode?: string;
}

export class Stm32Runtime {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(readonly ctx: AdapterContext) {}

  programmer(options: { refresh?: boolean } = {}): Promise<LocatedTool | undefined> {
    return this.ctx.locator.locate(STM32_PROGRAMMER_CLI, options);
  }

  cubeIde(options: { refresh?: boolean } = {}): Promise<LocatedTool | undefined> {
    return this.ctx.locator.locate(STM32CUBEIDE_HEADLESS, options);
  }

  async requireProgrammer(): Promise<LocatedTool> {
    const tool = await this.programmer();
    if (tool) return tool;
    throw programmerNotFound(this.ctx);
  }

  async requireCubeIde(): Promise<LocatedTool> {
    const tool = await this.cubeIde();
    if (tool) return tool;
    throw cubeIdeNotFound(this.ctx);
  }

  /** Runs `fn` once every earlier queued programmer run has finished. */
  exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    // The queue must survive a failed run, or one error would wedge every later call.
    this.queue = next.catch(() => undefined);
    return next;
  }

  display(executable: ResolvedExecutable, args: readonly string[]): string {
    return displayCommand(executable, args);
  }

  /** Runs the CLI and throws a classified error unless it plainly succeeded. */
  async run(args: string[], options: CliRun): Promise<RunResult> {
    const cli = await this.requireProgrammer();
    let result: RunResult;
    try {
      result = await this.exclusive(() =>
        this.ctx.runner.run(cli.path, args, {
          timeoutMs: options.timeoutMs,
          ...(options.signal ? { signal: options.signal } : {}),
        }),
      );
    } catch (err) {
      if (isEmbeddedError(err, 'TIMEOUT')) {
        throw new EmbeddedError(
          'TIMEOUT',
          `STM32_Programmer_CLI did not finish the ${options.operation} within ${Math.round(options.timeoutMs / 1000)}s.`,
          {
            remediation: [
              'Unplug and re-plug the ST-Link: a probe left mid-transfer often stops answering.',
              'Then run stm32_list_probes before retrying.',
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
    // Exit status is the primary signal (verified: 1 on "No debug probe
    // detected"); an `Error:` line with exit 0 is treated as a failure too,
    // because reporting a flash that did not happen as done is the worse mistake.
    const output = `${result.stdout}\n${result.stderr}`;
    if (result.code === 0 && errorLines(output).length === 0) return result;

    const failure = classifyFailure(output);
    const holders =
      failure.kind === 'probe-busy'
        ? await detectHolders(
            this.ctx.runner,
            (await this.ctx.locator.locate(PROCESS_LISTER))?.path,
            this.ctx.os.platform,
          )
        : undefined;
    throw failureError(failure, {
      operation: options.operation,
      stdout: result.stdout,
      stderr: result.stderr,
      exitCode: result.code,
      args,
      ...withDefined('voltage', parseDeviceInfo(result.stdout).voltage),
      ...withDefined('holders', holders),
      ...withDefined('upgradeTool', await this.upgradeTool(cli.path)),
      ...withDefined('connectMode', options.connectMode),
    });
  }

  async listProbes(signal?: AbortSignal): Promise<ProbeListing> {
    const result = await this.run(listProbesArgv(), {
      timeoutMs: LIST_TIMEOUT_MS,
      operation: 'probe listing',
      ...(signal ? { signal } : {}),
    });
    return parseProbeList(result.stdout);
  }

  /** Never throws: a failed DFU scan must not hide the ST-Links already listed. */
  async listDfu(signal?: AbortSignal): Promise<DfuDevice[]> {
    try {
      const result = await this.run(listDfuArgv(), {
        timeoutMs: LIST_TIMEOUT_MS,
        operation: 'DFU listing',
        ...(signal ? { signal } : {}),
      });
      return parseDfuList(result.stdout);
    } catch {
      return [];
    }
  }

  /**
   * ST ships its ST-Link upgrader beside the standalone CLI (verified:
   * `<install>\Drivers\FirmwareUpgrade\STLinkUpgrade.jar` next to `bin\`).
   */
  private async upgradeTool(cliPath: string): Promise<string | undefined> {
    const p = this.ctx.os.path;
    const candidate = p.join(
      p.dirname(p.dirname(cliPath)),
      'Drivers',
      'FirmwareUpgrade',
      'STLinkUpgrade.jar',
    );
    try {
      await fs.access(candidate);
      return candidate;
    } catch {
      return undefined;
    }
  }
}

/**
 * One runtime per adapter context, so the doctor and the tools share one probe
 * queue. Keyed weakly by the context, so two servers in one process never share.
 */
const runtimes = new WeakMap<AdapterContext, Stm32Runtime>();

export function runtimeFor(ctx: AdapterContext): Stm32Runtime {
  let runtime = runtimes.get(ctx);
  if (!runtime) {
    runtime = new Stm32Runtime(ctx);
    runtimes.set(ctx, runtime);
  }
  return runtime;
}

function withDefined<K extends string, V>(key: K, value: V | undefined): { [P in K]?: V } {
  return (value === undefined ? {} : { [key]: value }) as { [P in K]?: V };
}

export function programmerNotFound(ctx: AdapterContext): EmbeddedError {
  const windows = ctx.os.platform === 'win32';
  return new EmbeddedError(
    'TOOLCHAIN_NOT_FOUND',
    'STM32_Programmer_CLI (STM32CubeProgrammer) was not found on this machine.',
    {
      hint: 'Every STM32 device operation in this server goes through it.',
      remediation: [
        'Install STM32CubeProgrammer from https://www.st.com/en/development-tools/stm32cubeprog.html (free, needs an ST account).',
        windows
          ? 'Installing STM32CubeIDE under C:\\ST also provides a copy, which this server finds.'
          : 'Installing STM32CubeIDE also provides a copy.',
        'If it is installed somewhere unusual, set STM32_PROGRAMMER_CLI_PATH to the full path of STM32_Programmer_CLI and restart the MCP host.',
      ],
    },
  );
}

export function cubeIdeNotFound(ctx: AdapterContext): EmbeddedError {
  return new EmbeddedError('TOOLCHAIN_NOT_FOUND', 'STM32CubeIDE was not found on this machine.', {
    hint: 'stm32_build drives STM32CubeIDE in headless mode; flashing does not need it.',
    remediation: [
      'Install STM32CubeIDE from https://www.st.com/en/development-tools/stm32cubeide.html.',
      ctx.os.platform === 'win32'
        ? 'The default location, C:\\ST\\STM32CubeIDE_<version>, is found automatically.'
        : 'Set STM32CUBEIDE_PATH to its stm32cubeide launcher if it is elsewhere.',
      'Or build in the IDE yourself and flash the .elf with stm32_flash.',
    ],
  });
}
