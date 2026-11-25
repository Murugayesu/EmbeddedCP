/**
 * Finding arduino-cli and the directories it works out of.
 *
 * The binary itself comes from the core `ToolchainLocator`, which already knows
 * the Homebrew, winget, scoop and IDE-bundle install locations. This module adds
 * the part the locator cannot know: `config dump` reports where the user's
 * sketchbook (`directories.user`) and installed cores (`directories.data`) live.
 * Both are configurable and neither is where a first guess would put them on a
 * machine with the Arduino IDE installed alongside a Homebrew CLI, so later
 * tools read them from here rather than assuming.
 *
 * The result is cached because discovery costs two subprocesses and every tool
 * call needs it.
 */

import { EmbeddedError } from '../../core/errors.js';
import type { OsInfo } from '../../core/os/platform.js';
import { ARDUINO_CLI } from '../../core/toolchain/candidates.js';
import type { LocatedTool } from '../../core/toolchain/locator.js';
import type { AdapterContext, DiscoveryReport } from '../types.js';
import { BoardIndexes } from './board-manager.js';
import { ArduinoCli } from './cli.js';
import type { ArduinoDirectories } from './wire.js';

/** `config dump` is a local read; it should never take this long. */
const CONFIG_TIMEOUT_MS = 15_000;

export interface ArduinoInstall {
  tool: LocatedTool;
  cli: ArduinoCli;
  directories: ArduinoDirectories;
  /** Configured Board Manager URLs, plus any this server has been given since. */
  indexes: BoardIndexes;
  /** Set when the binary was found but `config dump` failed. */
  configError?: string;
}

/** One command per OS, because `brew` is not how most Linux machines get software. */
export function arduinoCliInstallStep(os: OsInfo): string {
  if (os.platform === 'win32') return 'Install it with: winget install ArduinoSA.CLI';
  if (os.platform === 'darwin') return 'Install it with: brew install arduino-cli';
  return (
    'Install it with the official script: curl -fsSL ' +
    'https://raw.githubusercontent.com/arduino/arduino-cli/master/install.sh | sh ' +
    '(it installs into ./bin, so move the binary onto PATH or set ARDUINO_CLI_PATH).'
  );
}

/**
 * Holds the discovery result for one adapter context.
 *
 * Scoped to a context rather than kept in module state so two servers sharing
 * this process cannot see each other's toolchain.
 */
export class ArduinoRuntime {
  private cached?: Promise<ArduinoInstall | undefined>;

  constructor(private readonly ctx: AdapterContext) {}

  install(options: { refresh?: boolean } = {}): Promise<ArduinoInstall | undefined> {
    if (options.refresh || !this.cached) {
      this.cached = this.probe(options.refresh ?? false);
    }
    return this.cached;
  }

  /** For tools, which cannot do anything useful without the CLI. */
  async require(): Promise<ArduinoInstall> {
    const install = await this.install();
    if (install) return install;
    throw notFound(this.ctx);
  }

  private async probe(refresh: boolean): Promise<ArduinoInstall | undefined> {
    const tool = await this.ctx.locator.locate(ARDUINO_CLI, { refresh });
    if (!tool) return undefined;

    const cli = new ArduinoCli(tool.path, this.ctx.runner, this.ctx.logger, this.ctx.os);
    try {
      const { directories, additionalUrls } = await cli.configDump({
        timeoutMs: CONFIG_TIMEOUT_MS,
      });
      return { tool, cli, directories, indexes: new BoardIndexes(additionalUrls) };
    } catch (err) {
      // A broken config file makes `config dump` fail while the CLI still
      // compiles fine, so this degrades rather than hiding the whole toolchain.
      const configError = err instanceof Error ? err.message : String(err);
      this.ctx.logger.warn('arduino-cli config dump failed', { error: configError });
      return { tool, cli, directories: {}, indexes: new BoardIndexes([]), configError };
    }
  }
}

export async function discoverArduino(
  ctx: AdapterContext,
  options: { refresh?: boolean } = {},
): Promise<DiscoveryReport> {
  const runtime = new ArduinoRuntime(ctx);
  const install = await runtime.install(options);
  const notes: string[] = [];

  if (!install) {
    return {
      adapter: 'arduino',
      tools: {},
      missing: [ARDUINO_CLI.id],
      notes: ['arduino-cli was not found. Run arduino_doctor to see where this server looked.'],
    };
  }

  notes.push(
    `arduino-cli ${install.tool.version ?? 'version unknown'} at ${install.tool.path} (via ${install.tool.source}).`,
  );
  if (install.directories.user) notes.push(`Sketchbook: ${install.directories.user}`);
  if (install.directories.data) notes.push(`Cores and tools: ${install.directories.data}`);
  if (install.configError) {
    notes.push(`Could not read the arduino-cli configuration: ${install.configError}`);
  }

  return {
    adapter: 'arduino',
    tools: { [ARDUINO_CLI.id]: install.tool },
    missing: [],
    notes,
  };
}

export function notFound(ctx: AdapterContext): EmbeddedError {
  return new EmbeddedError('TOOLCHAIN_NOT_FOUND', 'arduino-cli was not found on this machine.', {
    hint: 'Every Arduino tool in this server shells out to arduino-cli.',
    remediation: [
      arduinoCliInstallStep(ctx.os),
      'Installing the Arduino IDE 2.x also provides it; this server finds the bundled copy.',
      'If it is installed somewhere unusual, set ARDUINO_CLI_PATH to its full path and restart the MCP host.',
      'Run arduino_doctor to see every location that was tried.',
    ],
  });
}
