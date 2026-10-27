/**
 * A typed wrapper around arduino-cli.
 *
 * One method per subcommand, each returning parsed data rather than text. The
 * envelope handling lives here once instead of in every tool: with `--json`, a
 * failing subcommand prints `{"error": ...}` and exits non-zero, and this turns
 * that into an `EmbeddedError` carrying the CLI's own explanation.
 *
 * `compile` is deliberately the exception: a build that fails is an answer, not
 * an error, so it hands its envelope back for `parse.ts` to turn into
 * diagnostics.
 *
 * The JSON shapes and the mapping into the types below live in `wire.ts`.
 */

import { EmbeddedError } from '../../core/errors.js';
import type { Logger } from '../../core/logging.js';
import type { ProcessRunner, ResolvedExecutable, RunResult } from '../../core/process/runner.js';
import type { CompileRequest, UploadRequest } from './argv.js';
import {
  boardDetailsArgv,
  boardListAllArgv,
  boardListArgv,
  compileArgv,
  configDumpArgv,
  coreInstallArgv,
  coreListArgv,
  libInstallArgv,
  libListArgv,
  libSearchArgv,
  uploadArgv,
  versionArgv,
} from './argv.js';
import type {
  ArduinoDirectories,
  BoardDetails,
  BoardListing,
  DetectedPort,
  InstalledLibrary,
  LibrarySearchHit,
  PlatformSummary,
  RawBoardDetails,
  RawBoardList,
  RawBoardListAll,
  RawCompileResult,
  RawConfigDump,
  RawCoreList,
  RawLibList,
  RawLibSearch,
  RawVersion,
} from './wire.js';
import {
  toBoardDetails,
  toBoardListings,
  toDetectedPorts,
  toInstalledLibraries,
  toLibrarySearchHits,
  toPlatformSummaries,
} from './wire.js';

/** Enough for an index refresh over a slow link; individual tools narrow this. */
const DEFAULT_TIMEOUT_MS = 60_000;

export interface CallOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface CompileEnvelope {
  argv: string[];
  run: RunResult;
  /** Absent when the CLI produced something other than JSON, e.g. a usage error. */
  raw?: RawCompileResult;
}

export class ArduinoCli {
  constructor(
    readonly executable: ResolvedExecutable,
    private readonly runner: ProcessRunner,
    private readonly logger: Logger,
  ) {}

  async version(options: CallOptions = {}): Promise<{ version?: string; date?: string }> {
    const raw = await this.json<RawVersion>(versionArgv(), options);
    return { version: raw.VersionString, date: raw.Date };
  }

  async configDump(options: CallOptions = {}): Promise<ArduinoDirectories> {
    const raw = await this.json<RawConfigDump>(configDumpArgv(), options);
    return raw.config?.directories ?? {};
  }

  async boardList(
    request: Parameters<typeof boardListArgv>[0] = {},
    options: CallOptions = {},
  ): Promise<DetectedPort[]> {
    return toDetectedPorts(await this.json<RawBoardList>(boardListArgv(request), options));
  }

  async boardListAll(
    query: string | undefined,
    options: CallOptions & { showHidden?: boolean } = {},
  ): Promise<BoardListing[]> {
    const argv = boardListAllArgv(query, options);
    return toBoardListings(await this.json<RawBoardListAll>(argv, options));
  }

  async boardDetails(
    fqbn: string,
    options: CallOptions & { full?: boolean } = {},
  ): Promise<BoardDetails> {
    const argv = boardDetailsArgv(fqbn, options);
    return toBoardDetails(await this.json<RawBoardDetails>(argv, options));
  }

  async coreList(
    request: Parameters<typeof coreListArgv>[0] = {},
    options: CallOptions = {},
  ): Promise<PlatformSummary[]> {
    return toPlatformSummaries(await this.json<RawCoreList>(coreListArgv(request), options));
  }

  async coreInstall(
    spec: string,
    options: CallOptions & { noOverwrite?: boolean } = {},
  ): Promise<RunResult> {
    return this.run(coreInstallArgv(spec, options), options);
  }

  async libSearch(query: string, options: CallOptions = {}): Promise<LibrarySearchHit[]> {
    return toLibrarySearchHits(await this.json<RawLibSearch>(libSearchArgv(query), options));
  }

  async libList(
    request: Parameters<typeof libListArgv>[0] = {},
    options: CallOptions = {},
  ): Promise<InstalledLibrary[]> {
    return toInstalledLibraries(await this.json<RawLibList>(libListArgv(request), options));
  }

  async libInstall(
    spec: string,
    options: CallOptions & { noDeps?: boolean } = {},
  ): Promise<RunResult> {
    return this.run(libInstallArgv(spec, options), options);
  }

  /** Returns the envelope even on failure: a broken build is data, not an error. */
  async compile(request: CompileRequest, options: CallOptions = {}): Promise<CompileEnvelope> {
    const argv = compileArgv(request);
    const run = await this.runner.run(this.executable, argv, {
      timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    // `compile` is the one subcommand that keeps its envelope on stdout even
    // when the build fails; stderr is only consulted for a usage error.
    const raw = parseJson<RawCompileResult>(run.stdout) ?? parseJson<RawCompileResult>(run.stderr);
    if (!raw) {
      this.logger.debug('compile produced no JSON envelope', { code: run.code });
    }
    return raw ? { argv, run, raw } : { argv, run };
  }

  async upload(request: UploadRequest, options: CallOptions = {}): Promise<RunResult> {
    return this.run(uploadArgv(request), options);
  }

  /** Runs a command, mapping a non-zero exit or an `error` field to an EmbeddedError. */
  private async run(argv: string[], options: CallOptions): Promise<RunResult> {
    const result = await this.runner.run(this.executable, argv, {
      timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    // Verified on 1.5.1: a failing subcommand prints `{"error": ...}` on stderr,
    // not stdout, so checking only stdout loses the CLI's own explanation.
    const reported =
      parseJson<{ error?: string }>(result.stderr)?.error ??
      parseJson<{ error?: string }>(result.stdout)?.error;
    if (result.code === 0 && reported === undefined) return result;

    throw new EmbeddedError('TOOL_FAILED', reported ?? failureMessage(argv, result), {
      remediation: [
        'Run arduino_doctor to check the arduino-cli installation.',
        'Update the package index with `arduino-cli update` if the message mentions an index.',
      ],
      stderrTail: result.stderr,
      details: { command: 'arduino-cli', args: argv, exitCode: result.code },
    });
  }

  private async json<T>(argv: string[], options: CallOptions): Promise<T> {
    const result = await this.run(argv, options);
    const parsed = parseJson<T>(result.stdout);
    if (parsed === undefined) {
      throw new EmbeddedError(
        'TOOL_FAILED',
        'arduino-cli did not return JSON where JSON was expected.',
        {
          hint: 'This usually means the installed arduino-cli predates the global --json flag.',
          remediation: ['Upgrade to arduino-cli 1.0 or newer, then run arduino_doctor.'],
          stderrTail: result.stderr,
          details: { args: argv, stdoutHead: result.stdout.slice(0, 400) },
        },
      );
    }
    return parsed;
  }
}

function failureMessage(argv: string[], result: RunResult): string {
  const subcommand = argv.filter((a) => !a.startsWith('-') && a !== '--').slice(0, 2);
  return `\`arduino-cli ${subcommand.join(' ')}\` exited with code ${result.code}.`;
}

function parseJson<T>(text: string): T | undefined {
  const trimmed = text.trim();
  if (trimmed.length === 0) return undefined;
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    return undefined;
  }
}
