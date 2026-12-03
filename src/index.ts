/**
 * Entry point.
 *
 * Two modes. With `--doctor` it prints a setup report and exits, which is how a
 * user checks their machine without an MCP host in the way. Otherwise it serves
 * MCP over stdio, where stdout belongs to the protocol and every diagnostic
 * goes to stderr.
 */

import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { CliOverrides } from './core/config/load.js';
import { loadConfig } from './core/config/load.js';
import type { Config } from './core/config/schema.js';
import { asEmbeddedError, EmbeddedError } from './core/errors.js';
import type { Logger, LogLevel } from './core/logging.js';
import { createLogger, installStdoutGuard, isLogLevel, silentLogger } from './core/logging.js';
import { currentOsInfo } from './core/os/platform.js';
import type { ServerContext } from './server.js';
import { createContext, createServer } from './server.js';
import { renderDoctor, runDoctor } from './tools/doctor.js';

const require = createRequire(import.meta.url);

function packageVersion(): string {
  try {
    return (require('../package.json') as { version: string }).version;
  } catch {
    return '0.0.0-dev';
  }
}

interface ParsedArgs {
  mode: 'serve' | 'doctor' | 'version' | 'help';
  json: boolean;
  overrides: CliOverrides;
}

export function parseArgs(argv: readonly string[]): ParsedArgs {
  const parsed: ParsedArgs = { mode: 'serve', json: false, overrides: {} };
  const roots: string[] = [];
  const toolPaths: Record<string, string> = {};

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case '--doctor':
        parsed.mode = 'doctor';
        break;
      case '--version':
      case '-v':
        parsed.mode = 'version';
        break;
      case '--help':
      case '-h':
        parsed.mode = 'help';
        break;
      case '--json':
        parsed.json = true;
        break;
      case '--allowed-root':
      case '--project-root': {
        const value = argv[++i];
        if (value === undefined)
          throw new EmbeddedError('INVALID_ARGUMENT', `${arg} needs a directory.`);
        roots.push(value);
        break;
      }
      case '--log-level': {
        const value = argv[++i];
        if (!isLogLevel(value)) {
          throw new EmbeddedError(
            'INVALID_ARGUMENT',
            `--log-level needs one of: silent, error, warn, info, debug, trace.`,
          );
        }
        parsed.overrides.logLevel = value as LogLevel;
        break;
      }
      case '--config': {
        const value = argv[++i];
        if (value === undefined)
          throw new EmbeddedError('INVALID_ARGUMENT', '--config needs a file path.');
        parsed.overrides.configFile = value;
        break;
      }
      case '--tool-path': {
        const value = argv[++i];
        const eq = value?.indexOf('=') ?? -1;
        if (value === undefined || eq <= 0) {
          throw new EmbeddedError(
            'INVALID_ARGUMENT',
            '--tool-path needs <id>=<path>, e.g. arduino-cli=/opt/homebrew/bin/arduino-cli.',
          );
        }
        toolPaths[value.slice(0, eq)] = value.slice(eq + 1);
        break;
      }
      default:
        if (arg?.startsWith('-')) {
          throw new EmbeddedError('INVALID_ARGUMENT', `Unknown option ${arg}. Run with --help.`);
        }
    }
  }

  if (roots.length > 0) parsed.overrides.projectRoots = roots;
  if (Object.keys(toolPaths).length > 0) parsed.overrides.toolPaths = toolPaths;
  return parsed;
}

const HELP = `embedded-mcp — MCP server for embedded development

Usage:
  embedded-mcp [options]              serve MCP over stdio (the normal mode)
  embedded-mcp --doctor [--json]      report what is installed, then exit

Options:
  --allowed-root <dir>   Directory the server may build and flash from. Repeatable.
  --tool-path <id>=<p>   Explicit path for a tool, e.g. arduino-cli=/opt/homebrew/bin/arduino-cli
  --config <file>        Read settings from this JSON file.
  --log-level <level>    silent, error, warn, info, debug or trace. Logs go to stderr.
  --json                 Machine-readable output, for --doctor.
  --version, --help

Environment:
  EMBEDDED_MCP_PROJECT_ROOTS   Directories the server may use, separated by the path separator.
  EMBEDDED_MCP_LOG_LEVEL       Same values as --log-level.
  EMBEDDED_MCP_ADAPTERS        Comma-separated subset, to shrink the tool list, e.g. arduino,espidf.
                               Any of: arduino, espidf, stm32, platformio, pico, micropython,
                               probe, rpi.
  EMBEDDED_MCP_DEFAULT_PORT    Port used when a serial or ESP tool is not given one.
  EMBEDDED_MCP_CONFIRM         destructive (default), always or never.
  EMBEDDED_MCP_ALLOW_MASS_ERASE  Set to 1 to permit a whole-chip erase.
  ARDUINO_CLI_PATH, ESPTOOL_PATH, IDF_PATH, OPENOCD_PATH, PIO_PATH, PICOTOOL_PATH,
  MPREMOTE_PATH, PROBE_RS_PATH, SSH_PATH, SCP_PATH, STM32_PROGRAMMER_CLI_PATH
                               Explicit tool locations.
`;

export async function main(argv: readonly string[]): Promise<number> {
  let args: ParsedArgs;
  try {
    args = parseArgs(argv);
  } catch (err) {
    process.stderr.write(`${asEmbeddedError(err).toDisplayString()}\n`);
    return 2;
  }

  const version = packageVersion();
  if (args.mode === 'version') {
    process.stdout.write(`${version}\n`);
    return 0;
  }
  if (args.mode === 'help') {
    process.stdout.write(HELP);
    return 0;
  }

  const os = currentOsInfo();

  let config: Config;
  try {
    const loaded = await loadConfig(os, args.overrides);
    config = loaded.config;
    for (const warning of loaded.warnings) process.stderr.write(`${warning}\n`);
  } catch (err) {
    process.stderr.write(`${asEmbeddedError(err).toDisplayString()}\n`);
    return 2;
  }

  if (args.mode === 'doctor') {
    // Nothing may reach stdout except the report itself.
    const ctx = createContext({ os, config, logger: silentLogger(), version });
    const data = await runDoctor(
      {
        os,
        config,
        locator: ctx.locator,
        enumerator: ctx.enumerator,
        version,
      },
      true,
    );
    process.stdout.write(
      args.json ? `${JSON.stringify(data, null, 2)}\n` : `${renderDoctor(data)}\n`,
    );
    const unusable = data.reports.some((r) => r.status === 'unusable');
    return unusable ? 1 : 0;
  }

  const logger = createLogger({ level: config.logLevel, format: config.logFormat });
  installStdoutGuard(logger);
  logger.info('starting', { version, node: process.version, platform: os.platform });

  const ctx = createContext({ os, config, logger, version });
  let stopServing: (() => Promise<void>) | undefined;
  installCrashGuards(ctx, logger, process, () => stopServing?.());

  // Imported here so the doctor path never loads the transport.
  const { serveStdio } = await import('@modelcontextprotocol/server/stdio');
  const handle = serveStdio(() => createServer(ctx), {
    // Serve both protocol eras. Newer hosts negotiate the current revision;
    // clients still on the 2025 handshake (several editors and CLI agents are)
    // get served too, rather than being turned away at the door.
    legacy: 'serve',
    onerror: (error) => logger.error('transport error', { error: error.message }),
  });
  stopServing = () => handle.close();

  await new Promise<void>((resolve) => {
    let stopping: Promise<void> | undefined;
    const onSigInt = () => shutdown('SIGINT');
    const onSigTerm = () => shutdown('SIGTERM');
    const onStdinEnd = () => shutdown('stdin-end');
    const cleanupListeners = () => {
      process.off('SIGINT', onSigInt);
      process.off('SIGTERM', onSigTerm);
      process.stdin.off('end', onStdinEnd);
    };
    const shutdown = (signal: string) => {
      if (stopping) return;
      cleanupListeners();
      logger.info('shutting down', { signal });
      // Ask the transport to stop and abort calls in flight before their
      // leases and sessions are released by shared shutdown.
      stopping = closeBeforeShutdown(
        () => handle.close(),
        () => ctx.shutdown(),
      )
        .catch((err: unknown) => {
          logger.error('shutdown failed', { error: asEmbeddedError(err).message });
        })
        .then(resolve);
    };
    process.once('SIGINT', onSigInt);
    process.once('SIGTERM', onSigTerm);
    // The host closing stdin is the normal end of a stdio session.
    process.stdin.once('end', onStdinEnd);
  });

  return 0;
}

/** Long enough to close sessions and release leases; a hung port must not keep a dead server alive. */
const SHUTDOWN_DEADLINE_MS = 5_000;

async function withDeadline(
  step: () => Promise<void>,
  deadlineMs: number,
  label: string,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      step(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${label} timed out after ${deadlineMs} ms`)),
          deadlineMs,
        );
        timer.unref();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Close serving before releasing shared ports and sessions, bounded so a hung transport or port cannot hang exit. */
export async function closeBeforeShutdown(
  stopServing: () => Promise<void>,
  shutdown: () => Promise<void>,
  deadlineMs: number = SHUTDOWN_DEADLINE_MS,
): Promise<void> {
  try {
    await withDeadline(stopServing, deadlineMs, 'transport close');
  } finally {
    await withDeadline(shutdown, deadlineMs, 'shutdown');
  }
}

/**
 * Keeps one stray failure from leaving hardware in a bad state.
 *
 * Node ends the process on an unhandled rejection, and that skips shutdown: a
 * port lease and its lock file stay held, a suspended monitor never resumes and a
 * recording is cut off. A rejection nobody awaited belongs to work that has already
 * answered or will time out, so it is logged and the server keeps serving. A
 * synchronous throw that escaped every handler may have left state half-changed,
 * so that one still ends the process, but only after shutdown has run.
 *
 * Serving stops first. Otherwise a call arriving during shutdown could take a port
 * and start a write that the exit then cuts off, and a call already running would
 * keep its process going after its lease was released. Closing the transport also
 * aborts the calls in flight, which stops their processes.
 */
export function installCrashGuards(
  ctx: Pick<ServerContext, 'shutdown'>,
  logger: Logger,
  proc: Pick<NodeJS.Process, 'on' | 'once' | 'exit'> = process,
  stopServing: () => Promise<void> | void = () => undefined,
): void {
  proc.on('unhandledRejection', (reason) => {
    logger.error('unhandled rejection', { error: asEmbeddedError(reason).message });
  });
  proc.once('uncaughtException', (error) => {
    logger.error('uncaught exception', { error: error.message, stack: error.stack });
    const deadline = setTimeout(() => proc.exit(1), SHUTDOWN_DEADLINE_MS);
    deadline.unref();
    void Promise.resolve()
      .then(stopServing)
      .catch(() => undefined)
      .then(() => ctx.shutdown())
      .catch(() => undefined)
      .finally(() => proc.exit(1));
  });
}

/**
 * Whether this process was started to run the server, rather than importing it.
 *
 * The wrong answer is silent: the process exits 0 having done nothing, which a
 * client reports as a server that closed for no reason. So every way of starting
 * it is recognised, and the path is resolved first, because a global install
 * reaches this file through a symlink or a shim, and Windows spells `argv[1]` with
 * backslashes that never match a file URL as text.
 */
function isEntryPoint(script: string | undefined): boolean {
  if (script === undefined) return false;
  if (import.meta.url.endsWith('/dist/index.js')) return true;
  if (/^embedded-mcp(\.js|\.cmd)?$/i.test(path.basename(script))) return true;
  try {
    return pathToFileURL(realpathSync(script)).href === import.meta.url;
  } catch {
    return false;
  }
}

if (isEntryPoint(process.argv[1])) {
  main(process.argv.slice(2)).then(
    (code) => {
      if (code !== 0) process.exitCode = code;
    },
    (err: unknown) => {
      process.stderr.write(`${asEmbeddedError(err).toDisplayString()}\n`);
      process.exitCode = 1;
    },
  );
}
