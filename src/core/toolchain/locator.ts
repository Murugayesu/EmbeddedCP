/**
 * Finding the toolchain binaries.
 *
 * The hard case is not "the user has it installed" but "the user has it
 * installed and the server still cannot see it". Claude Desktop launches MCP
 * servers from the GUI session, which never sources a login shell, so a
 * Homebrew or ESP-IDF PATH set up in `.zshrc` is simply absent. Discovery
 * therefore searches known install locations as a first-class strategy rather
 * than a fallback, and records every candidate it tried so the doctor tool can
 * explain a failure instead of just reporting one.
 *
 * A candidate is only accepted once its version probe exits cleanly. A path
 * that exists but is a broken shim (a common outcome of a half-removed
 * Homebrew formula or a stale scoop shim) is worse than a missing one, because
 * it fails later and further from the cause.
 */

import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import type { Logger } from '../logging.js';
import type { OsInfo } from '../os/platform.js';
import { isBatchScript } from '../os/platform.js';
import type { ProcessRunner, ResolvedExecutable } from '../process/runner.js';
import { markResolved } from '../process/runner.js';
import type { DirectoryScan, VersionedLocation } from './versioned.js';
import { compareVersionDesc, expandVersionedLocation } from './versioned.js';

export type { DirectoryScan, VersionDir, VersionedLocation } from './versioned.js';
export { compareVersionDesc, versionDir } from './versioned.js';

export type LocateSource = 'override' | 'path' | 'well-known' | 'sibling';

export interface ToolSpec {
  /** Stable identifier, e.g. 'arduino-cli'. */
  id: string;
  /** Base names to try; the Windows executable suffix is applied by the locator. */
  binaryNames: string[];
  /** Environment variable holding an explicit path, e.g. ARDUINO_CLI_PATH. */
  overrideEnv?: string;
  /** Absolute paths to executables, most preferred first. */
  candidates: (os: OsInfo) => string[];
  /**
   * Install roots holding one directory per tool version, for tools whose path
   * contains a version that cannot be known in advance. Searched after
   * `candidates`, newest version first; found binaries report as 'well-known'.
   */
  versionedCandidates?: (os: OsInfo) => VersionedLocation[];
  versionArgs: string[];
  parseVersion: (stdout: string, stderr: string) => string | undefined;
  versionTimeoutMs?: number;
  /** Some tools (openocd) print their version to stderr and exit non-zero. */
  acceptNonZeroVersionExit?: boolean;
  /**
   * Verifies a candidate without running it, replacing the `versionArgs` probe.
   *
   * For programs where starting them is the wrong probe: a GUI application
   * such as the Arduino IDE opens a window when run, whatever flag it is
   * given. Resolve with the version (or undefined when it cannot be told);
   * reject to refuse the candidate, and the message is recorded in the trace.
   */
  probeVersion?: (candidate: string) => Promise<string | undefined>;
}

export interface LocatedTool {
  id: string;
  path: ResolvedExecutable;
  version?: string;
  source: LocateSource;
  probedAt: number;
}

export interface CandidateAttempt {
  path: string;
  source: LocateSource;
  /**
   * `not-in-pathext` is Windows-only: the file exists but its extension is not
   * one Windows will execute, such as npm's extensionless POSIX shim.
   */
  outcome: 'ok' | 'missing' | 'not-executable' | 'not-in-pathext' | 'version-probe-failed';
  detail?: string;
}

export interface LocateTrace {
  id: string;
  found?: LocatedTool;
  attempts: CandidateAttempt[];
  /**
   * Every versioned install root listed, with what it held. Present only when
   * the spec has versioned locations and the search reached them.
   */
  directories?: DirectoryScan[];
  overrideEnv?: string;
  overrideValue?: string;
}

export interface LocatorOptions {
  os: OsInfo;
  runner: ProcessRunner;
  logger: Logger;
  /** Explicit path overrides from config, keyed by tool id. */
  overrides?: Record<string, string | undefined>;
}

const DEFAULT_VERSION_TIMEOUT_MS = 10_000;

export class ToolchainLocator {
  private readonly cache = new Map<string, LocatedTool | null>();
  private readonly traces = new Map<string, LocateTrace>();

  constructor(private readonly options: LocatorOptions) {}

  async locate(spec: ToolSpec, opts: { refresh?: boolean } = {}): Promise<LocatedTool | undefined> {
    if (!opts.refresh && this.cache.has(spec.id)) {
      return this.cache.get(spec.id) ?? undefined;
    }
    const trace = await this.probe(spec);
    this.traces.set(spec.id, trace);
    this.cache.set(spec.id, trace.found ?? null);
    return trace.found;
  }

  /** Every candidate tried and why each was rejected. Feeds the doctor tools. */
  async explain(spec: ToolSpec, opts: { refresh?: boolean } = {}): Promise<LocateTrace> {
    if (opts.refresh || !this.traces.has(spec.id)) {
      await this.locate(spec, { refresh: true });
    }
    return this.traces.get(spec.id) ?? { id: spec.id, attempts: [] };
  }

  invalidate(id?: string): void {
    if (id === undefined) {
      this.cache.clear();
      this.traces.clear();
      return;
    }
    this.cache.delete(id);
    this.traces.delete(id);
  }

  private async probe(spec: ToolSpec): Promise<LocateTrace> {
    const attempts: CandidateAttempt[] = [];
    const trace: LocateTrace = { id: spec.id, attempts };

    const override = this.overrideFor(spec);
    if (override) {
      trace.overrideEnv = spec.overrideEnv;
      trace.overrideValue = override;
    }

    const recordScan = (scan: DirectoryScan) => {
      trace.directories = [...(trace.directories ?? []), scan];
    };
    for await (const candidate of this.candidatePaths(spec, override, recordScan)) {
      const attempt = await this.tryCandidate(spec, candidate.path, candidate.source);
      attempts.push(attempt);
      if (attempt.outcome === 'ok') {
        trace.found = {
          id: spec.id,
          path: markResolved(candidate.path),
          version: attempt.detail,
          source: candidate.source,
          probedAt: Date.now(),
        };
        this.options.logger.debug('toolchain located', {
          tool: spec.id,
          path: candidate.path,
          version: attempt.detail,
          source: candidate.source,
        });
        return trace;
      }
      // An explicit override that fails is a hard stop: silently falling back
      // to a different binary than the user named would be worse than failing.
      if (candidate.source === 'override') {
        this.options.logger.warn('configured tool path is unusable', {
          tool: spec.id,
          path: candidate.path,
          outcome: attempt.outcome,
        });
        return trace;
      }
    }

    this.options.logger.debug('toolchain not found', { tool: spec.id, tried: attempts.length });
    return trace;
  }

  private overrideFor(spec: ToolSpec): string | undefined {
    const fromConfig = this.options.overrides?.[spec.id];
    if (fromConfig) return fromConfig;
    if (!spec.overrideEnv) return undefined;
    const raw = this.options.os.env[spec.overrideEnv];
    // MCPB substitutes an unset user_config value as an empty string or leaves
    // the literal placeholder in place; both mean "not configured".
    if (!raw || raw.startsWith('${')) return undefined;
    return raw;
  }

  /**
   * Async so a versioned root is only listed once every cheaper candidate has
   * failed: a tool found on PATH should not cost a directory read per root.
   */
  private async *candidatePaths(
    spec: ToolSpec,
    override: string | undefined,
    recordScan: (scan: DirectoryScan) => void,
  ): AsyncGenerator<{ path: string; source: LocateSource }> {
    if (override) {
      yield { path: override, source: 'override' };
      return;
    }
    const { os } = this.options;
    for (const p of this.pathScan(spec)) yield { path: p, source: 'path' };
    for (const p of spec.candidates(os)) yield { path: p, source: 'well-known' };
    for (const location of spec.versionedCandidates?.(os) ?? []) {
      const { scans, candidates } = await expandVersionedLocation(location, os);
      for (const scan of scans) recordScan(scan);
      for (const p of candidates) yield { path: p, source: 'well-known' };
    }
  }

  /**
   * Scans PATH by hand rather than shelling out to `which`/`where`.
   *
   * That avoids a subprocess per lookup and, more importantly, applies PATHEXT
   * the way Windows actually resolves a bare command name.
   */
  private *pathScan(spec: ToolSpec): Generator<string> {
    const { os } = this.options;
    const entries = (os.env.PATH ?? os.env.Path ?? '').split(os.delimiter).filter(Boolean);
    for (const dir of entries) {
      for (const name of spec.binaryNames) {
        for (const ext of os.pathExt) {
          yield os.path.join(dir, name + ext);
        }
      }
    }
  }

  private async tryCandidate(
    spec: ToolSpec,
    candidate: string,
    source: LocateSource,
  ): Promise<CandidateAttempt> {
    const executable = await this.isExecutable(candidate);
    if (executable === 'missing') return { path: candidate, source, outcome: 'missing' };
    if (executable === 'not-executable') {
      return { path: candidate, source, outcome: 'not-executable' };
    }
    if (executable === 'not-in-pathext') {
      const allowed = this.options.os.pathExt.filter((e) => e !== '').join(';');
      return {
        path: candidate,
        source,
        outcome: 'not-in-pathext',
        detail: `Windows only runs files ending in ${allowed}; use the .exe or .cmd beside it`,
      };
    }

    if (spec.probeVersion) {
      try {
        const version = await spec.probeVersion(candidate);
        return { path: candidate, source, outcome: 'ok', detail: version };
      } catch (err) {
        return {
          path: candidate,
          source,
          outcome: 'version-probe-failed',
          detail: err instanceof Error ? err.message : String(err),
        };
      }
    }

    try {
      const result = await this.options.runner.run(markResolved(candidate), spec.versionArgs, {
        timeoutMs: spec.versionTimeoutMs ?? DEFAULT_VERSION_TIMEOUT_MS,
        maxOutputBytes: 64 * 1024,
      });
      const acceptable = result.code === 0 || spec.acceptNonZeroVersionExit === true;
      if (!acceptable) {
        return {
          path: candidate,
          source,
          outcome: 'version-probe-failed',
          detail: `exit ${result.code}`,
        };
      }
      const version = spec.parseVersion(result.stdout, result.stderr);
      return { path: candidate, source, outcome: 'ok', detail: version };
    } catch (err) {
      return {
        path: candidate,
        source,
        outcome: 'version-probe-failed',
        detail: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private async isExecutable(
    candidate: string,
  ): Promise<'ok' | 'missing' | 'not-executable' | 'not-in-pathext'> {
    try {
      const stat = await fs.stat(candidate);
      if (!stat.isFile()) return 'missing';
    } catch {
      return 'missing';
    }
    const { os } = this.options;
    // Windows has no execute bit: the extension alone decides.
    if (os.platform === 'win32') {
      return hasRunnableWindowsExtension(candidate, os) ? 'ok' : 'not-in-pathext';
    }
    if (isBatchScript(candidate)) return 'ok';
    try {
      await fs.access(candidate, constants.X_OK);
      return 'ok';
    } catch {
      return 'not-executable';
    }
  }
}

/**
 * Expands a directory glob of the form `/base/prefix*` to matching directories, newest first.
 *
 * @deprecated Joins with `/` and accepts any name with the prefix, version or
 * not. Use `ToolSpec.versionedCandidates`, which the locator expands itself and
 * records in the trace.
 */
export async function expandVersionedDirs(base: string, prefix: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(base, { withFileTypes: true });
    return entries
      .filter((e) => (e.isDirectory() || e.isSymbolicLink()) && e.name.startsWith(prefix))
      .map((e) => e.name)
      .sort(compareVersionDesc)
      .map((name) => `${base}/${name}`);
  } catch {
    return [];
  }
}

/**
 * Whether Windows would run `file` at all.
 *
 * CreateProcess and the shell only execute a file whose extension is listed in
 * PATHEXT. npm drops an extensionless POSIX shell script beside every `.cmd`
 * shim in `%APPDATA%\npm`; accepting it would spend a version probe on a file
 * that can never start, and as an override it would block the `.cmd` beside it.
 */
export function hasRunnableWindowsExtension(file: string, os: OsInfo): boolean {
  const ext = os.path.extname(file).toUpperCase();
  if (ext === '') return false;
  return os.pathExt.some((allowed) => allowed.toUpperCase() === ext);
}
