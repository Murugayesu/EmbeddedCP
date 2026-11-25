/**
 * Writing sketch source files safely while a human may have them open.
 *
 * Three hazards shape this module:
 *
 *   1. Escaping the project roots. The folder is checked by the shared
 *      `resolveInsideRoots`, re-checked after it is created, and file names are
 *      bare names from a short allowlist, so no name can carry a path. An
 *      existing entry that is a symlink or not a regular file is refused rather
 *      than followed.
 *   2. A half-written file. The Arduino IDE watches the sketch folder and
 *      reloads a changed file; arduino-cli may be compiling it. Each file is
 *      written to a hidden temporary beside it, flushed, then renamed over the
 *      target, so a reader sees the old content or the new, never a mix. Every
 *      file is validated and staged before the first rename, so a refusal
 *      writes nothing.
 *   3. Clobbering a human's edits. With `files.autoSave` on (the IDE's default
 *      and this machine's setting) a person's typing reaches the disk about a
 *      second later. An overwrite therefore needs `overwrite: true`, and is
 *      refused when the file changed since this server last wrote it *and*
 *      changed in the last few seconds, unless the caller proves it has seen
 *      the current content by passing its SHA-256 (`expectedSha256`, which
 *      `arduino_ide_status` reports). A wrong `expectedSha256` is always
 *      refused. The previous content of every overwritten file is copied to a
 *      backup outside the sketch first, so even an approved overwrite is
 *      recoverable.
 *
 * What cannot be seen from outside the IDE is an unsaved editor buffer. That
 * limit is reported to the caller as a warning, not papered over.
 */

import { createHash, randomBytes } from 'node:crypto';
import type { Stats } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { EmbeddedError } from '../../../core/errors.js';
import type { OsInfo } from '../../../core/os/platform.js';
import { resolveInsideRoots } from '../paths.js';
import { resolveForRecipe } from '../recipe-paths.js';

/** Extensions arduino-cli compiles from a sketch folder, as the tool exposes them. */
export const SKETCH_EXTENSIONS = ['.ino', '.h', '.hpp', '.c', '.cpp', '.S'] as const;
export const MAX_FILES = 32;
export const MAX_FILE_BYTES = 256 * 1024;
export const MAX_TOTAL_BYTES = 1024 * 1024;
const MAX_FILE_NAME_LENGTH = 100;
const MAX_SKETCH_NAME_LENGTH = 63;

/**
 * A file modified this recently by something other than this server is
 * treated as being edited right now. Ten autosave delays at the IDE's default.
 */
export const RECENT_EDIT_MS = 10_000;

/**
 * arduino-cli 1.5.1's rule, verified with `arduino-cli sketch new`: "the first
 * character must be alphanumeric or "_", the following ones can also contain
 * "-" and ".". The last one cannot be "."", at most 63 characters, and the
 * Windows device names refused.
 */
const SKETCH_NAME = /^[0-9A-Za-z_](?:[0-9A-Za-z_.-]*[0-9A-Za-z_-])?$/;
const FILE_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
/** Windows opens a device, not a file, for these stems whatever the extension. */
const RESERVED_STEM = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;

export interface SketchFileInput {
  name: string;
  content: string;
  expectedSha256?: string | undefined;
}

export function sha256(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function invalid(message: string, remediation: string[], details?: Record<string, unknown>) {
  return new EmbeddedError('INVALID_ARGUMENT', message, {
    remediation,
    ...(details ? { details } : {}),
  });
}

/** Only applied when creating a sketch; an existing folder is the user's to name. */
export function validateSketchName(name: string): void {
  const stem = name.split('.')[0] ?? name;
  if (!SKETCH_NAME.test(name) || name.length > MAX_SKETCH_NAME_LENGTH || RESERVED_STEM.test(stem)) {
    throw invalid(
      `"${name}" is not a valid name for a new sketch folder.`,
      [
        'Start with a letter, digit or underscore; then use letters, digits, "_", "-" or "."; ' +
          'do not end with "."; at most 63 characters (arduino-cli rule).',
        'For example: blink_led, MySensor2.',
      ],
      { sketchName: name },
    );
  }
}

export function validateFileName(name: string): void {
  // [R] The ESP32 core hands `<sketch>/build_opt.h` to every gcc call as `"@{build.opt.path}"`
  // (`recipe.c.o.pattern` and `recipe.cpp.o.pattern` in arduino-esp32's platform.txt, copied
  // from the sketch by `recipe.hooks.prebuild.5`), and gcc reads an `@file` as command-line
  // flags, `-wrapper` included. Read from the repository, not run: no ESP32 core is installed.
  if (name.toLowerCase() === 'build_opt.h') {
    throw new EmbeddedError('INVALID_ARGUMENT', `"${name}" cannot be written by this tool.`, {
      hint:
        "Some Arduino cores, the ESP32 core among them, pass a sketch's build_opt.h to the " +
        'compiler as a file of raw flags, so its content is run as compiler options, not compiled.',
      remediation: [
        'Put the definitions in a normal header or in the sketch, or ask the user to create build_opt.h themselves.',
      ],
      details: { file: name },
    });
  }
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length).split('.')[0] ?? '';
  const ok =
    FILE_NAME.test(name) &&
    name.length <= MAX_FILE_NAME_LENGTH &&
    (SKETCH_EXTENSIONS as readonly string[]).includes(ext) &&
    stem.length > 0 &&
    !RESERVED_STEM.test(stem);
  if (!ok) {
    throw invalid(
      `"${name}" is not an allowed sketch file name.`,
      [
        'Use a bare file name (no folders) of letters, digits, "_", "-" and ".".',
        `The extension must be one of ${SKETCH_EXTENSIONS.join(' ')} (case-sensitive).`,
      ],
      { file: name },
    );
  }
}

export interface ExistingFile {
  bytes: number;
  sha256: string;
  mtimeMs: number;
  text: string;
}

export type FileAction = 'create' | 'overwrite' | 'unchanged';

export interface FilePlan {
  name: string;
  target: string;
  content: Buffer;
  sha256: string;
  action: FileAction;
  existing?: ExistingFile;
  /** Overwriting content this server has not written or been shown. */
  unseen: boolean;
}

export interface SketchPlan {
  sketchDir: string;
  sketchName: string;
  mainIno: string;
  folderExists: boolean;
  /** Whether the main .ino exists already, or is among the files. */
  files: FilePlan[];
}

export type RefusalReason = 'EXISTS' | 'CHANGED_SINCE_READ' | 'RECENTLY_MODIFIED' | 'NOT_A_FILE';

export interface Refusal {
  file: string;
  reason: RefusalReason;
  detail: string;
}

/** Remembers what this server last wrote, so its own writes are not taken for a human's. */
export class SketchWriteLedger {
  private readonly written = new Map<string, string>();

  constructor(private readonly caseInsensitive: boolean) {}

  private key(file: string): string {
    return this.caseInsensitive ? file.toLowerCase() : file;
  }

  record(file: string, hash: string): void {
    this.written.set(this.key(file), hash);
  }

  wroteExactly(file: string, hash: string): boolean {
    return this.written.get(this.key(file)) === hash;
  }
}

export interface PlanOptions {
  roots: readonly string[];
  overwrite: boolean;
  ledger: SketchWriteLedger;
  now: number;
  caseInsensitive: boolean;
  /** Decides which shell characters a folder name may not carry; see `recipe-paths.ts`. */
  host: Pick<OsInfo, 'platform'>;
}

/**
 * Validates everything and decides what each file would do, touching nothing.
 * Throws one error listing every refusal, so the caller fixes them in one go.
 */
export async function planSketchWrite(
  sketch: string,
  files: readonly SketchFileInput[],
  options: PlanOptions,
): Promise<SketchPlan> {
  if (files.length > MAX_FILES) {
    throw invalid(`At most ${MAX_FILES} files can be written in one call.`, [
      'Split the write into several calls.',
    ]);
  }

  // The folder name rule below covers only the last component. A parent can carry a
  // quote too, and a sketch under it would be refused by every build tool anyway.
  const sketchDir = await resolveForRecipe(
    sketch,
    options.roots,
    { label: 'sketch', mustExist: false },
    options.host,
  );
  const sketchName = path.basename(sketchDir);
  const mainIno = `${sketchName}.ino`;
  const same = (a: string, b: string) =>
    options.caseInsensitive ? a.toLowerCase() === b.toLowerCase() : a === b;

  let folderExists = false;
  let entries: string[] = [];
  try {
    const stat = await fs.stat(sketchDir);
    if (!stat.isDirectory()) {
      throw invalid(`\`${sketchDir}\` exists and is not a folder.`, [
        'Pass the sketch folder, not the .ino file inside it.',
      ]);
    }
    folderExists = true;
    entries = await fs.readdir(sketchDir);
  } catch (err) {
    if (err instanceof EmbeddedError) throw err;
  }
  if (!folderExists) validateSketchName(sketchName);

  let total = 0;
  const seen: string[] = [];
  for (const file of files) {
    validateFileName(file.name);
    if (seen.some((s) => same(s, file.name))) {
      throw invalid(`"${file.name}" appears more than once.`, ['List each file once.'], {
        file: file.name,
      });
    }
    seen.push(file.name);
    if (file.name !== mainIno && same(file.name, mainIno)) {
      throw invalid(
        `"${file.name}" differs from the main sketch file "${mainIno}" only by case.`,
        [`Name the main file exactly "${mainIno}", matching the folder name.`],
        { file: file.name, mainIno },
      );
    }
    const bytes = Buffer.byteLength(file.content, 'utf8');
    if (bytes > MAX_FILE_BYTES) {
      throw invalid(
        `"${file.name}" is ${bytes} bytes; the limit is ${MAX_FILE_BYTES}.`,
        ['Split large tables or generated data into several files.'],
        { file: file.name, bytes },
      );
    }
    total += bytes;
  }
  if (total > MAX_TOTAL_BYTES) {
    throw invalid(`The files total ${total} bytes; the limit is ${MAX_TOTAL_BYTES}.`, [
      'Write the sketch in several calls.',
    ]);
  }

  const mainOnDisk = entries.includes(mainIno);
  if (!mainOnDisk && !files.some((f) => f.name === mainIno)) {
    const variant = entries.find((e) => same(e, mainIno) || e === `${sketchName}.pde`);
    throw invalid(
      `A sketch folder must contain "${mainIno}", named after the folder; it would not.`,
      variant
        ? [`The folder has "${variant}". Rename it to "${mainIno}", or write "${mainIno}".`]
        : [`Include a file named "${mainIno}" (the main sketch file must match the folder name).`],
      { sketch: sketchDir, mainIno },
    );
  }

  const refusals: Refusal[] = [];
  const plans: FilePlan[] = [];
  for (const file of files) {
    const target = path.join(sketchDir, file.name);
    const content = Buffer.from(file.content, 'utf8');
    const hash = sha256(content);
    const onDisk = entries.find((e) => same(e, file.name));
    const existing =
      onDisk === undefined ? undefined : await readExisting(path.join(sketchDir, onDisk));

    if (existing === 'not-a-file') {
      refusals.push({
        file: file.name,
        reason: 'NOT_A_FILE',
        detail: 'exists but is a folder, link or device; it is never written through',
      });
      continue;
    }
    if (file.expectedSha256 !== undefined) {
      const actual = existing?.sha256;
      if (actual !== file.expectedSha256.toLowerCase()) {
        refusals.push({
          file: file.name,
          reason: 'CHANGED_SINCE_READ',
          detail: actual
            ? `its current SHA-256 is ${actual}, not the expected ${file.expectedSha256}`
            : 'expectedSha256 was given but the file does not exist',
        });
        continue;
      }
    }
    if (!existing) {
      plans.push({
        name: file.name,
        target,
        content,
        sha256: hash,
        action: 'create',
        unseen: false,
      });
      continue;
    }
    if (existing.sha256 === hash) {
      plans.push({
        name: file.name,
        target,
        content,
        sha256: hash,
        action: 'unchanged',
        existing,
        unseen: false,
      });
      continue;
    }
    if (!options.overwrite) {
      refusals.push({
        file: file.name,
        reason: 'EXISTS',
        detail: `already exists (${existing.bytes} bytes); pass overwrite: true to replace it`,
      });
      continue;
    }
    const verified =
      file.expectedSha256 !== undefined || options.ledger.wroteExactly(target, existing.sha256);
    // A timestamp in the future (clock skew, a network share) counts as recent.
    const ageMs = options.now - existing.mtimeMs;
    if (!verified && ageMs < RECENT_EDIT_MS) {
      refusals.push({
        file: file.name,
        reason: 'RECENTLY_MODIFIED',
        detail:
          `changed ${Math.max(0, Math.round(ageMs / 1000))}s ago by something other than this server ` +
          '(probably the Arduino IDE saving a person’s edits)',
      });
      continue;
    }
    plans.push({
      name: file.name,
      target,
      content,
      sha256: hash,
      action: 'overwrite',
      existing,
      unseen: !verified,
    });
  }

  if (refusals.length > 0) throw refusalError(sketchDir, refusals);
  return { sketchDir, sketchName, mainIno, folderExists, files: plans };
}

async function readExisting(file: string): Promise<ExistingFile | 'not-a-file' | undefined> {
  let stat: Stats;
  try {
    stat = await fs.lstat(file);
  } catch {
    return undefined;
  }
  if (!stat.isFile()) return 'not-a-file';
  const data = await fs.readFile(file);
  return {
    bytes: data.length,
    sha256: sha256(data),
    mtimeMs: stat.mtimeMs,
    text: data.toString('utf8'),
  };
}

function refusalError(sketchDir: string, refusals: Refusal[]): EmbeddedError {
  const reasons = new Set(refusals.map((r) => r.reason));
  const remediation: string[] = [];
  if (reasons.has('EXISTS')) {
    remediation.push(
      'Confirm with the user that replacing the existing file is intended, then call again with overwrite: true.',
    );
  }
  if (reasons.has('RECENTLY_MODIFIED') || reasons.has('CHANGED_SINCE_READ')) {
    remediation.push(
      'Read the current content with arduino_ide_status (sketch, includeContent: true), merge your ' +
        'change into it, and pass that file’s sha256 as expectedSha256.',
      'If the user is typing in the Arduino IDE, ask them to pause and save before you write.',
    );
  }
  if (reasons.has('NOT_A_FILE')) {
    remediation.push('Choose a different file name, or ask the user to remove that entry.');
  }
  return new EmbeddedError(
    'INVALID_ARGUMENT',
    `Nothing was written to ${path.basename(sketchDir)}: ${refusals
      .map((r) => `${r.file} ${r.detail}`)
      .join('; ')}.`,
    { remediation, details: { sketch: sketchDir, refused: refusals } },
  );
}

export interface LineChange {
  linesBefore: number;
  linesAfter: number;
  added: number;
  removed: number;
  /** True when the files were too large for an exact count. */
  approximate: boolean;
}

const LCS_CELL_LIMIT = 1_000_000;

/**
 * How many lines an edit added and removed, as a unified diff would count them.
 * Common leading and trailing lines are trimmed first, which makes the usual
 * single-region edit exact and cheap even for a large file.
 */
export function lineChange(before: string, after: string): LineChange {
  const a = splitLines(before);
  const b = splitLines(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);

  let common: number;
  let approximate = false;
  if (midA.length * midB.length <= LCS_CELL_LIMIT) {
    common = lcsLength(midA, midB);
  } else {
    approximate = true;
    const pool = new Map<string, number>();
    for (const line of midA) pool.set(line, (pool.get(line) ?? 0) + 1);
    common = 0;
    for (const line of midB) {
      const n = pool.get(line) ?? 0;
      if (n > 0) {
        common++;
        pool.set(line, n - 1);
      }
    }
  }
  return {
    linesBefore: a.length,
    linesAfter: b.length,
    added: midB.length - common,
    removed: midA.length - common,
    approximate,
  };
}

function splitLines(text: string): string[] {
  if (text === '') return [];
  const lines = text.split(/\r?\n/);
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function lcsLength(a: readonly string[], b: readonly string[]): number {
  let prev = new Uint32Array(b.length + 1);
  let curr = new Uint32Array(b.length + 1);
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      curr[j] =
        a[i - 1] === b[j - 1] ? (prev[j - 1] ?? 0) + 1 : Math.max(prev[j] ?? 0, curr[j - 1] ?? 0);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[b.length] ?? 0;
}

/** Windows refuses a rename while another process (the IDE, an indexer, antivirus) has the file open. */
const RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const RENAME_ATTEMPTS = 8;

export interface WriteOutcome {
  written: string[];
  backups: Map<string, string>;
}

export interface CommitOptions {
  roots: readonly string[];
  /** Where previous versions are copied before they are replaced. */
  backupDir: string;
  caseInsensitive: boolean;
  ledger: SketchWriteLedger;
  /** For tests: replaces fs.rename. */
  rename?: (from: string, to: string) => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Carries out a plan: creates the folder, re-proves it is inside the roots,
 * backs up what will be replaced, stages every file, then renames them in.
 */
export async function commitSketchWrite(
  plan: SketchPlan,
  options: CommitOptions,
): Promise<WriteOutcome> {
  const toWrite = plan.files.filter((f) => f.action !== 'unchanged');
  const outcome: WriteOutcome = { written: [], backups: new Map() };
  if (toWrite.length === 0) return outcome;

  await fs.mkdir(plan.sketchDir, { recursive: true });
  // The folder now exists, so its real path can be checked: this catches a
  // link planted in the gap between planning and creating it.
  const real = await resolveInsideRoots(plan.sketchDir, options.roots, { label: 'sketch' });
  const sameDir = options.caseInsensitive
    ? real.toLowerCase() === plan.sketchDir.toLowerCase()
    : real === plan.sketchDir;
  if (!sameDir) {
    throw new EmbeddedError(
      'PATH_NOT_ALLOWED',
      `The sketch folder resolved to \`${real}\` after it was created, not \`${plan.sketchDir}\`.`,
      { remediation: ['Check the folder for a symbolic link or junction and remove it.'] },
    );
  }

  const overwritten = toWrite.filter((f) => f.action === 'overwrite' && f.existing);
  if (overwritten.length > 0) {
    await fs.mkdir(options.backupDir, { recursive: true });
    for (const file of overwritten) {
      const copy = path.join(options.backupDir, file.name);
      await fs.writeFile(copy, file.existing?.text ?? '', 'utf8');
      outcome.backups.set(file.name, copy);
    }
  }

  const staged: Array<{ plan: FilePlan; temp: string }> = [];
  try {
    for (const file of toWrite) {
      const temp = path.join(
        plan.sketchDir,
        `.${file.name}.${process.pid}-${randomBytes(4).toString('hex')}.tmp`,
      );
      const handle = await fs.open(temp, 'wx');
      try {
        await handle.writeFile(file.content);
        await handle.sync();
      } finally {
        await handle.close();
      }
      staged.push({ plan: file, temp });
    }

    const rename = options.rename ?? ((from: string, to: string) => fs.rename(from, to));
    const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    while (staged.length > 0) {
      const next = staged[0];
      if (!next) break;
      await renameWithRetry(next.temp, next.plan.target, rename, sleep);
      staged.shift();
      options.ledger.record(next.plan.target, next.plan.sha256);
      outcome.written.push(next.plan.name);
    }
  } catch (err) {
    await Promise.all(staged.map((s) => fs.rm(s.temp, { force: true })));
    const message = err instanceof Error ? err.message : String(err);
    throw new EmbeddedError(
      'TOOL_FAILED',
      outcome.written.length === 0
        ? `Could not write the sketch files: ${message}`
        : `Wrote ${outcome.written.join(', ')}, then failed: ${message}`,
      {
        remediation: [
          'If the Arduino IDE or an antivirus scanner has the file locked, wait a moment and retry.',
        ],
        details: {
          written: outcome.written,
          notWritten: toWrite.map((f) => f.name).filter((n) => !outcome.written.includes(n)),
          backups: Object.fromEntries(outcome.backups),
        },
        retryable: true,
        cause: err,
      },
    );
  }
  return outcome;
}

async function renameWithRetry(
  from: string,
  to: string,
  rename: (from: string, to: string) => Promise<void>,
  sleep: (ms: number) => Promise<void>,
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await rename(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (attempt >= RENAME_ATTEMPTS || !code || !RENAME_RETRY_CODES.has(code)) throw err;
      await sleep(25 * attempt);
    }
  }
}

/**
 * `<cache>/sketch-backups/<name>-<hash of path>/<timestamp>`. The path hash
 * keeps two sketches with one name apart; old snapshots beyond `keep` are
 * pruned so the cache does not grow without bound.
 */
export function backupDirFor(cacheDir: string, sketchDir: string, now: Date): string {
  const id = `${path.basename(sketchDir)}-${sha256(sketchDir.toLowerCase()).slice(0, 8)}`;
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  return path.join(cacheDir, 'sketch-backups', id, stamp);
}

export async function pruneBackups(backupDir: string, keep = 20): Promise<void> {
  const parent = path.dirname(backupDir);
  try {
    const entries = (await fs.readdir(parent)).sort();
    for (const old of entries.slice(0, Math.max(0, entries.length - keep))) {
      await fs.rm(path.join(parent, old), { recursive: true, force: true });
    }
  } catch {
    // Pruning is housekeeping; a failure must not fail the write.
  }
}
