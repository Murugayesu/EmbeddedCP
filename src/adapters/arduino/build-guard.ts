/**
 * Making sure what gets flashed is a build of the sketch as it is now.
 *
 * `arduino-cli upload` builds nothing: it flashes whatever binary sits in the
 * build directory. A failed compile leaves the previous build's binary there
 * untouched, so "edit, compile fails, upload" flashes the old firmware and
 * reports success. An assistant that missed the compile error would then
 * believe its new code is running. This was reproduced against arduino-cli
 * 1.5.1; the sequence is written up in test/fixtures/arduino-cli/1.5.1/win32.
 *
 * `arduino_upload` therefore compiles first by default, and flashes only what
 * that compile produced. For an upload of existing binaries (`compile: false`)
 * this module refuses anything it cannot show corresponds to the current
 * sources, using four signals, all observed on 1.5.1:
 *
 * - The last compile of this sketch for this FQBN, in this server, failed.
 * - `build.options.json` is newer than the binary. Every compile rewrites it,
 *   and every successful one, even with nothing to rebuild, relinks the binary
 *   after it. A newer options file means a compile ran afterwards and did not
 *   produce a binary: it failed, here or in another program.
 * - `build.options.json` names a different FQBN. The default build directory is
 *   per sketch, not per board, so a build for a Nano lands where the UNO
 *   binary was.
 * - A source file is newer than the binary.
 *
 * Library sources are not compared: a library edited after the build is not
 * detected. The compile-first default does not have that blind spot.
 */

import { createHash } from 'node:crypto';
import type { Dirent, Stats } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { EmbeddedError } from '../../core/errors.js';
import type { Diagnostic } from '../types.js';
import type { RawBuildOptions } from './wire.js';

/** What the last compile of a sketch for one FQBN ended in, as this server saw it. */
export interface CompileRecord {
  success: boolean;
  /** When the compile finished, in epoch milliseconds. */
  at: number;
  /** `file:line:col: message` of the first error, for repeating to the caller. */
  firstError?: string;
}

/**
 * Compile outcomes seen by this server, per sketch and FQBN.
 *
 * Held per adapter registration, not per module, so two servers in one process
 * (as in the tests) never see each other's builds.
 */
export class BuildLedger {
  private readonly records = new Map<string, CompileRecord>();

  constructor(private readonly caseInsensitivePaths: boolean) {}

  record(sketch: string, fqbn: string, record: CompileRecord): void {
    this.records.set(this.key(sketch, fqbn), record);
  }

  last(sketch: string, fqbn: string): CompileRecord | undefined {
    return this.records.get(this.key(sketch, fqbn));
  }

  private key(sketch: string, fqbn: string): string {
    const where = this.caseInsensitivePaths ? sketch.toLowerCase() : sketch;
    return `${where}\u0000${fqbn}`;
  }
}

export function compileRecord(success: boolean, diagnostics: Diagnostic[]): CompileRecord {
  const first = diagnostics.find((d) => d.severity === 'error');
  return {
    success,
    at: Date.now(),
    ...(first && !success ? { firstError: formatDiagnostic(first) } : {}),
  };
}

export function formatDiagnostic(d: Diagnostic): string {
  const where = d.file ? `${path.basename(d.file)}:${d.line ?? '?'}:${d.column ?? '?'}: ` : '';
  return `${where}${d.message}`;
}

/** The binary that is, or would be, flashed, as the caller sees it. */
export interface ArtifactReport {
  path: string;
  size: number;
  /** Last-modified time of the file, ISO 8601 in UTC. */
  modified: string;
  sha256: string;
}

export interface BuildReport {
  buildPath: string;
  /** Absent only when the directory holds no binary for this sketch. */
  artifact?: ArtifactReport;
  /** The FQBN `build.options.json` says the directory was last compiled for. */
  builtFor?: string;
}

/** A build directory as read from disk, with the timestamps the checks compare. */
export interface BuildSnapshot {
  report: BuildReport;
  artifactMtimeMs?: number;
  optionsMtimeMs?: number;
  /** Which outputs were looked for, so a later re-read compares the same file. */
  imageExtensions?: readonly string[];
}

/**
 * The flashable output arduino-cli names after the sketch's main file, for when
 * the upload recipe does not say. A build usually leaves several, and they differ
 * by core: in the real matrix SAMD, Renesas and megaAVR all have both `.hex` and
 * `.bin` and flash different ones. So the recipe's own answer, from
 * `upload-profile.ts`, is used when there is one, and it is the only file looked
 * for. Falling back would report another board's leftover as what was flashed:
 * the default build directory is shared between boards, and a `.hex` and a `.uf2`
 * have been seen side by side there. arduino-cli 1.5.1 wiped the directory on every
 * board change when this was tested, but that is its own cleanup, not a guarantee.
 * `with_bootloader`, `merged` and `partitions` variants are not what `upload`
 * flashes as the application; only `<sketch>.ino<ext>` is tried.
 */
const PRIMARY_EXTENSIONS = ['.hex', '.bin', '.uf2', '.elf'];
const MAIN_FILE_EXTENSIONS = ['.ino', '.pde'];

function imagesToTry(imageExtensions: readonly string[]): readonly string[] {
  const named = imageExtensions[0];
  return named ? [named] : PRIMARY_EXTENSIONS;
}

export async function snapshotBuild(
  buildPath: string,
  sketch: string,
  imageExtensions: readonly string[] = [],
): Promise<BuildSnapshot> {
  const name = path.basename(sketch);
  const snapshot: BuildSnapshot = { report: { buildPath }, imageExtensions };

  for (const ext of imagesToTry(imageExtensions)) {
    const found = await firstExisting(
      MAIN_FILE_EXTENSIONS.map((m) => `${name}${m}${ext}`),
      buildPath,
    );
    if (!found) continue;
    const content = await fs.readFile(found.path);
    snapshot.report.artifact = {
      path: found.path,
      size: found.stat.size,
      modified: found.stat.mtime.toISOString(),
      sha256: createHash('sha256').update(content).digest('hex'),
    };
    snapshot.artifactMtimeMs = found.stat.mtimeMs;
    break;
  }

  const optionsFile = path.join(buildPath, 'build.options.json');
  try {
    const [stat, text] = await Promise.all([
      fs.stat(optionsFile),
      fs.readFile(optionsFile, 'utf8'),
    ]);
    snapshot.optionsMtimeMs = stat.mtimeMs;
    const options = JSON.parse(text) as RawBuildOptions;
    if (typeof options.fqbn === 'string' && options.fqbn.length > 0) {
      snapshot.report.builtFor = options.fqbn;
    }
  } catch {
    // A build directory from --output-dir or a hand-made one has no options
    // file; the remaining checks still apply.
  }
  return snapshot;
}

async function firstExisting(
  names: string[],
  dir: string,
): Promise<{ path: string; stat: Stats } | undefined> {
  for (const candidate of names) {
    const full = path.join(dir, candidate);
    try {
      const stat = await fs.stat(full);
      if (stat.isFile()) return { path: full, stat };
    } catch {
      // Not this one.
    }
  }
  return undefined;
}

export type StaleReason =
  | 'other-board'
  | 'last-compile-failed'
  | 'compile-failed-since'
  | 'sources-newer'
  | 'changed-before-upload';

export interface FreshnessInput {
  snapshot: BuildSnapshot;
  sketch: string;
  fqbn: string;
  lastCompile?: CompileRecord;
}

/**
 * Throws unless the binary in the snapshot can be shown to be a build of the
 * current sources for this FQBN. Every reason found is reported, not only the
 * first, so the caller sees the whole picture in one call.
 */
export async function assertFreshBuild(input: FreshnessInput): Promise<void> {
  const { snapshot, sketch, fqbn, lastCompile } = input;
  const { report } = snapshot;
  const artifact = report.artifact;
  const name = path.basename(sketch);

  if (!artifact || snapshot.artifactMtimeMs === undefined) {
    const failed = lastCompile && !lastCompile.success;
    throw new EmbeddedError(
      'ARTIFACT_INVALID',
      `There is no compiled binary for ${name} in ${report.buildPath}, so there is nothing to upload.` +
        (failed
          ? ` The last compile failed${lastCompile.firstError ? `: ${lastCompile.firstError}` : '.'}`
          : ''),
      {
        remediation: [
          'Call arduino_upload without compile: false; it compiles the sketch and uploads only if the build succeeds.',
        ],
        details: { buildPath: report.buildPath, sketch, fqbn },
      },
    );
  }

  const reasons: Array<{ reason: StaleReason; explanation: string }> = [];

  if (report.builtFor !== undefined && report.builtFor !== fqbn) {
    reasons.push({
      reason: 'other-board',
      explanation: `The build directory was last compiled for ${report.builtFor}, not ${fqbn}.`,
    });
  }

  if (lastCompile && !lastCompile.success && snapshot.artifactMtimeMs <= lastCompile.at) {
    reasons.push({
      reason: 'last-compile-failed',
      explanation:
        `The last compile of ${name} for ${fqbn} failed` +
        (lastCompile.firstError ? ` (${lastCompile.firstError})` : '') +
        ', so the binary on disk is from an earlier build.',
    });
  } else if (
    snapshot.optionsMtimeMs !== undefined &&
    snapshot.optionsMtimeMs > snapshot.artifactMtimeMs
  ) {
    reasons.push({
      reason: 'compile-failed-since',
      explanation:
        `A compile ran at ${new Date(snapshot.optionsMtimeMs).toISOString()} after the binary was ` +
        `made (${artifact.modified}) and did not replace it, so it most likely failed.`,
    });
  }

  const newer = await sourcesNewerThan(sketch, snapshot.artifactMtimeMs);
  if (newer.length > 0) {
    const shown = newer.slice(0, 5).map((f) => path.relative(sketch, f) || path.basename(f));
    reasons.push({
      reason: 'sources-newer',
      explanation:
        `${newer.length} source file(s) changed after the binary was built (${artifact.modified}): ` +
        `${shown.join(', ')}${newer.length > shown.length ? ', ...' : ''}.`,
    });
  }

  const first = reasons[0];
  if (!first) return;

  throw new EmbeddedError(
    'BUILD_STALE',
    `Refusing to upload: the binary in ${report.buildPath} is not a build of the current ` +
      `${name} for ${fqbn}. ${first.explanation} Nothing was written to the board.`,
    {
      hint: 'Flashing it would leave the board running different code from the sources.',
      remediation: [
        'Call arduino_upload without compile: false. It compiles the current sources and ' +
          'uploads only if that build succeeds, returning the compile errors otherwise.',
        'Or run arduino_compile, fix every error it reports, and upload again.',
      ],
      details: {
        sketch,
        fqbn,
        build: report,
        reasons: reasons.map((r) => r.reason),
        explanations: reasons.map((r) => r.explanation),
      },
    },
  );
}

/**
 * Re-reads the binary just before it is flashed. A compile for another board
 * started by a concurrent call can overwrite the shared build directory while
 * this call waits for the port.
 */
export async function assertUnchanged(snapshot: BuildSnapshot, sketch: string): Promise<void> {
  const before = snapshot.report.artifact;
  if (!before) return;
  const now = await snapshotBuild(snapshot.report.buildPath, sketch, snapshot.imageExtensions);
  if (now.report.artifact?.sha256 === before.sha256) return;
  throw new EmbeddedError(
    'BUILD_STALE',
    `The binary in ${snapshot.report.buildPath} changed while waiting for the port, so it is no ` +
      'longer the one that was checked. Nothing was written to the board.',
    {
      remediation: [
        'Another compile wrote to the same build directory. Call arduino_upload again once it has finished.',
      ],
      retryable: true,
      details: { before, after: now.report.artifact, reasons: ['changed-before-upload'] },
    },
  );
}

/**
 * What arduino-cli compiles: the files at the top of the sketch folder and,
 * recursively, under `src/`. Other subfolders (`data/`, `docs/`, the
 * `build/` that --export-binaries writes) are not built and are not compared.
 */
const SOURCE_EXTENSIONS = new Set([
  '.ino',
  '.pde',
  '.c',
  '.cc',
  '.cpp',
  '.cxx',
  '.h',
  '.hh',
  '.hpp',
  '.hxx',
  '.s',
  '.tpp',
  '.ipp',
]);
/** Profiles and the default FQBN change what is built without touching code. */
const SOURCE_FILES = new Set(['sketch.yaml', 'sketch.json']);
const MAX_SOURCE_FILES = 5_000;

async function sourcesNewerThan(sketch: string, thresholdMs: number): Promise<string[]> {
  const newer: Array<{ file: string; mtimeMs: number }> = [];
  let seen = 0;

  const visit = async (dir: string, recurse: boolean): Promise<void> => {
    let entries: Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (seen >= MAX_SOURCE_FILES || entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (recurse) await visit(full, true);
        continue;
      }
      const lower = entry.name.toLowerCase();
      if (!SOURCE_EXTENSIONS.has(path.extname(lower)) && !SOURCE_FILES.has(lower)) continue;
      seen++;
      try {
        const stat = await fs.stat(full);
        if (stat.mtimeMs > thresholdMs) newer.push({ file: full, mtimeMs: stat.mtimeMs });
      } catch {
        // Deleted while walking; it cannot be newer than anything now.
      }
    }
  };

  await visit(sketch, false);
  await visit(path.join(sketch, 'src'), true);
  return newer.sort((a, b) => b.mtimeMs - a.mtimeMs).map((n) => n.file);
}
