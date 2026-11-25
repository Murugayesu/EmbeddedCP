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
 * `upload` has its own failure handling too. Its `error` field only ever says
 * "exit status 1"; the reason is in the uploader's output inside the envelope,
 * which `uploaders.ts` turns into a specific code such as PORT_NOT_FOUND.
 *
 * The JSON shapes and the mapping into the types below live in `wire.ts`.
 */

import { EmbeddedError } from '../../core/errors.js';
import type { Logger } from '../../core/logging.js';
import type { OsInfo } from '../../core/os/platform.js';
import type { ProcessRunner, ResolvedExecutable, RunResult } from '../../core/process/runner.js';
import type { CompileRequest, IndexOptions, UploadRequest } from './argv.js';
import {
  boardDetailsArgv,
  boardListAllArgv,
  boardListArgv,
  boardSearchArgv,
  compileArgv,
  compileShowPropertiesArgv,
  configDumpArgv,
  coreInstallArgv,
  coreListArgv,
  coreUpdateIndexArgv,
  libInstallArgv,
  libListArgv,
  libSearchArgv,
  uploadArgv,
  versionArgv,
} from './argv.js';
import { normaliseUploaderText } from './avrdude.js';
import { boardPropertiesArgv, parseBuildProperties } from './chip/board.js';
import { assertRecipeSafePath } from './recipe-paths.js';
import { classifyUploader } from './uploaders.js';
import type {
  ArduinoDirectories,
  BoardDetails,
  BoardListing,
  DetectedPort,
  InstalledLibrary,
  LibraryCandidate,
  LibrarySearchHit,
  PlatformSummary,
  RawBoardDetails,
  RawBoardList,
  RawBoardListAll,
  RawCompileResult,
  RawConfigDump,
  RawCoreList,
  RawFailureEnvelope,
  RawLibList,
  RawLibSearch,
  RawUploadResult,
  RawVersion,
  UploadPort,
} from './wire.js';
import {
  toBoardDetails,
  toBoardListings,
  toDetectedPorts,
  toInstalledLibraries,
  toLibraryCandidates,
  toLibrarySearchHits,
  toPlatformSummaries,
  toUploadPort,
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

export interface UploadRun {
  argv: string[];
  run: RunResult;
  /** The uploader's own output (avrdude, esptool, bossac), line endings normalised. */
  uploaderOutput: string;
  /** Where the board is after the upload, when the CLI reported it. */
  updatedPort?: UploadPort;
}

export class ArduinoCli {
  constructor(
    readonly executable: ResolvedExecutable,
    private readonly runner: ProcessRunner,
    private readonly logger: Logger,
    private readonly host: Pick<OsInfo, 'platform'>,
  ) {}

  async version(options: CallOptions = {}): Promise<{ version?: string; date?: string }> {
    const raw = await this.json<RawVersion>(versionArgv(), options);
    return { version: raw.VersionString, date: raw.Date };
  }

  async configDump(
    options: CallOptions = {},
  ): Promise<{ directories: ArduinoDirectories; additionalUrls: string[] }> {
    const raw = await this.json<RawConfigDump>(configDumpArgv(), options);
    return {
      directories: raw.config?.directories ?? {},
      additionalUrls: raw.config?.board_manager?.additional_urls ?? [],
    };
  }

  async boardList(
    request: Parameters<typeof boardListArgv>[0] = {},
    options: CallOptions = {},
  ): Promise<DetectedPort[]> {
    return toDetectedPorts(await this.json<RawBoardList>(boardListArgv(request), options));
  }

  async boardListAll(
    query: string | undefined,
    options: CallOptions & IndexOptions & { showHidden?: boolean } = {},
  ): Promise<BoardListing[]> {
    const argv = boardListAllArgv(query, options);
    return toBoardListings(await this.json<RawBoardListAll>(argv, options));
  }

  /** Same shape as `boardListAll`, but an uninstalled core's boards carry no FQBN. */
  async boardSearch(
    query: string | undefined,
    options: CallOptions & IndexOptions & { showHidden?: boolean } = {},
  ): Promise<BoardListing[]> {
    const argv = boardSearchArgv(query, options);
    return toBoardListings(await this.json<RawBoardListAll>(argv, options));
  }

  async boardDetails(
    fqbn: string,
    options: CallOptions & IndexOptions & { full?: boolean } = {},
  ): Promise<BoardDetails> {
    const argv = boardDetailsArgv(fqbn, options);
    return toBoardDetails(await this.json<RawBoardDetails>(argv, options));
  }

  /** The property set an upload expands; reads platform files and opens no port. */
  async boardProperties(fqbn: string, options: CallOptions = {}): Promise<Map<string, string>> {
    const result = await this.run(boardPropertiesArgv(fqbn), options);
    return parseBuildProperties(result.stdout).properties;
  }

  async coreList(
    request: Parameters<typeof coreListArgv>[0] = {},
    options: CallOptions = {},
  ): Promise<PlatformSummary[]> {
    return toPlatformSummaries(await this.json<RawCoreList>(coreListArgv(request), options));
  }

  /**
   * Fetches the indexes. A new URL needs this before `core install` can see its
   * cores. One unreachable index fails the whole call with `Some indexes could
   * not be updated.`, recorded on 1.5.1, though the reachable ones are refreshed.
   */
  async coreUpdateIndex(options: CallOptions & IndexOptions = {}): Promise<RunResult> {
    return this.run(coreUpdateIndexArgv(options), options);
  }

  async coreInstall(
    spec: string,
    options: CallOptions & IndexOptions & { noOverwrite?: boolean } = {},
  ): Promise<RunResult> {
    return this.run(coreInstallArgv(spec, options), options);
  }

  async libSearch(query: string, options: CallOptions = {}): Promise<LibrarySearchHit[]> {
    return toLibrarySearchHits(await this.json<RawLibSearch>(libSearchArgv(query), options));
  }

  /** The same search, keeping what ranking needs: the listing tools leave it out to stay small. */
  async libCandidates(query: string, options: CallOptions = {}): Promise<LibraryCandidate[]> {
    return toLibraryCandidates(await this.json<RawLibSearch>(libSearchArgv(query), options));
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
    // A second line of defence behind the tools' own check, so a caller added later
    // cannot reach a recipe with an unchecked path.
    assertRecipeSafePath(request.sketch, 'sketch', this.host);
    if (request.buildPath) assertRecipeSafePath(request.buildPath, 'buildPath', this.host);
    for (const dir of request.libraries ?? []) {
      assertRecipeSafePath(dir, 'libraries entry', this.host);
    }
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

  /**
   * The directory a compile of this sketch would write to, found without
   * compiling. The default is shared by every FQBN, so what is in it may have
   * been built for another board; `build.options.json` there says which.
   */
  async buildPathFor(
    sketch: string,
    fqbn: string,
    options: CallOptions & IndexOptions = {},
  ): Promise<string> {
    assertRecipeSafePath(sketch, 'sketch', this.host);
    const argv = compileShowPropertiesArgv(sketch, fqbn, options);
    const raw = await this.json<RawCompileResult>(argv, options);
    const reported = raw.builder_result?.build_path;
    if (reported) return reported;
    throw new EmbeddedError(
      'TOOL_FAILED',
      'arduino-cli did not say where it builds this sketch, so the binaries to upload cannot be found.',
      {
        remediation: [
          'Pass buildPath explicitly, or run arduino_doctor to check the installation.',
        ],
        details: { args: argv },
      },
    );
  }

  /**
   * Uploads, and on failure throws an error classified from the uploader's own
   * text: PORT_NOT_FOUND, PORT_BUSY_EXTERNAL, FLASH_FAILED and so on, falling
   * back to TOOL_FAILED only for output nothing here recognises.
   */
  async upload(request: UploadRequest, options: CallOptions = {}): Promise<UploadRun> {
    // The build path is not checked here: when the caller names none it is the
    // directory arduino-cli itself reported, and refusing that would strand a build.
    assertRecipeSafePath(request.sketch, 'sketch', this.host);
    const argv = uploadArgv(request);
    const run = await this.runner.run(this.executable, argv, {
      timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    // Verified on 1.5.1: a failure is `{"error", "output"}` on stderr, exit 1.
    const failure =
      parseJson<RawFailureEnvelope>(run.stderr) ?? parseJson<RawFailureEnvelope>(run.stdout);
    if (run.code !== 0 || failure?.error !== undefined) {
      throw uploadFailure(argv, run, failure, request.port);
    }

    const result = parseJson<RawUploadResult>(run.stdout) ?? {};
    const uploaderOutput = normaliseUploaderText(
      [result.stdout ?? '', result.stderr ?? ''].filter((t) => t.trim().length > 0).join('\n'),
    );
    const updatedPort = toUploadPort(result.updated_upload_port);
    return { argv, run, uploaderOutput, ...(updatedPort ? { updatedPort } : {}) };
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

/** Recorded on 1.5.1 for a sketch never built (upload-not-compiled.stderr.json). */
const NOT_COMPILED = /Compiled sketch not found in (.+)$/;

function uploadFailure(
  argv: string[],
  run: RunResult,
  envelope: RawFailureEnvelope | undefined,
  port: string | undefined,
): EmbeddedError {
  const uploaderErr = normaliseUploaderText(envelope?.output?.stderr ?? '');
  const uploaderOut = normaliseUploaderText(envelope?.output?.stdout ?? '');
  const details: Record<string, unknown> = {
    command: 'arduino-cli',
    args: argv,
    exitCode: run.code,
    port,
  };
  if (envelope?.error) details.cliError = envelope.error;
  // The uploader's text, not the JSON wrapped around it, explains the failure.
  // Raw stderr only when it was not the JSON envelope at all.
  const stderrTail = uploaderErr || uploaderOut || (envelope ? envelope.error : run.stderr);

  // The CLI's own error goes in as well: it stops before starting an uploader
  // when it can already tell the port is wrong, so there is no uploader text.
  const classified = classifyUploader(
    `${uploaderOut}\n${uploaderErr}\n${envelope?.error ?? ''}`,
    port,
  );
  if (classified) {
    return new EmbeddedError(classified.code, classified.message, {
      ...(classified.hint ? { hint: classified.hint } : {}),
      remediation: classified.remediation,
      retryable: classified.retryable,
      stderrTail,
      details: {
        ...details,
        reason: classified.kind,
        uploader: classified.uploader,
        evidence: classified.evidence,
      },
    });
  }

  const notCompiled = NOT_COMPILED.exec(envelope?.error ?? '');
  if (notCompiled) {
    return new EmbeddedError(
      'ARTIFACT_INVALID',
      `There is no compiled binary to upload in ${notCompiled[1]}. Nothing was written to the board.`,
      {
        remediation: [
          'Call arduino_upload without compile: false so it compiles the sketch first.',
        ],
        stderrTail,
        details: { ...details, buildPath: notCompiled[1] },
      },
    );
  }

  return new EmbeddedError('TOOL_FAILED', envelope?.error ?? failureMessage(argv, run), {
    remediation: [
      "Read stderrTail: it is the uploader's own explanation of the failure.",
      'Run arduino_doctor to check the arduino-cli installation.',
    ],
    stderrTail,
    details,
  });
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
