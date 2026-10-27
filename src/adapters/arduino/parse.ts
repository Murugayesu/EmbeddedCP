/**
 * Turning a compile envelope into diagnostics a model can act on.
 *
 * `builder_result.diagnostics[]` is the primary source: it already carries file,
 * line and column, so nothing has to be recovered from text. It is not always
 * present, and the gaps are the interesting cases. A link failure produces
 * `diagnostics: null` and only `compiler_err` text. A flash overflow produces no
 * diagnostic at all, sets `executable_sections_size` to null, and puts the sizes
 * in the human-readable `compiler_out`. A missing platform never reaches the
 * compiler, so only the top-level `error` string exists.
 *
 * Each of those is handled below, and a handful of messages are recognised well
 * enough to carry a code and a concrete next step rather than a wall of gcc.
 *
 * Shapes verified against arduino-cli 1.5.1 output recorded in
 * fixtures/arduino-cli/1.5.1/darwin. The `used_libraries` fields read for the
 * Windows long-path case were seen in a 1.5.1 run on Windows 11.
 */

import type { OsInfo } from '../../core/os/platform.js';
import type { Diagnostic } from '../types.js';
import type { CompileEnvelope } from './cli.js';
import { longIncludePath, WINDOWS_MAX_PATH_CHARS } from './long-paths.js';
import type { RawCompileResult, RawDiagnostic, RawUsedLibrary } from './wire.js';

export interface SectionSize {
  name: string;
  size: number;
  maxSize?: number;
  /** Only meaningful when `maxSize` is known. */
  percentUsed?: number;
}

export interface CompileOutcome {
  success: boolean;
  diagnostics: Diagnostic[];
  sections: SectionSize[];
  buildPath?: string;
  /** Deduplicated next steps for whichever failures were recognised. */
  remediation: string[];
  /** The CLI's own top-level failure string, when it produced one. */
  error?: string;
  compilerOut: string;
  compilerErr: string;
}

/** Structured codes attached to a recognised diagnostic. */
export const COMPILE_CODES = {
  missingLibrary: 'MISSING_LIBRARY',
  missingPlatform: 'PLATFORM_NOT_INSTALLED',
  sizeOverflow: 'SIZE_OVERFLOW',
  linkFailed: 'LINK_FAILED',
  pathTooLong: 'PATH_TOO_LONG',
} as const;

export interface ParseOptions {
  /**
   * The platform the build ran on. Without it nothing platform-specific is
   * recognised, which is the right answer for output recorded elsewhere.
   */
  os?: OsInfo;
}

export function parseCompileEnvelope(
  envelope: CompileEnvelope,
  options: ParseOptions = {},
): CompileOutcome {
  const raw: RawCompileResult = envelope.raw ?? {};
  const builder = raw.builder_result ?? undefined;
  const compilerOut = raw.compiler_out ?? '';
  const compilerErr = raw.compiler_err ?? envelope.run.stderr;

  const structured = (builder?.diagnostics ?? []).map(toDiagnostic);
  const scraped = scrapeCompilerErr(compilerErr).filter((d) => !isCoveredBy(d, structured));
  const diagnostics = [...structured, ...scraped];

  const sections = readSections(builder?.executable_sections_size, compilerOut);

  const overflow = raw.error === undefined ? undefined : sizeOverflowFrom(raw.error, sections);
  if (overflow) diagnostics.push(overflow);

  const missingPlatform = raw.error === undefined ? undefined : missingPlatformFrom(raw.error);
  if (missingPlatform) diagnostics.push(missingPlatform);

  if (options.os) markLongIncludePaths(diagnostics, builder?.used_libraries ?? [], options.os);

  // A failure the CLI reported but nothing above recognised must still surface,
  // or the caller sees "the build failed" with an empty diagnostics list.
  if (raw.error !== undefined && diagnostics.length === 0) {
    diagnostics.push({ severity: 'error', message: stripBuildPrefix(raw.error) });
  }

  const outcome: CompileOutcome = {
    success: raw.success === true && envelope.run.code === 0,
    diagnostics,
    sections,
    remediation: remediationFor(diagnostics),
    compilerOut,
    compilerErr,
  };
  if (builder?.build_path) outcome.buildPath = builder.build_path;
  if (raw.error !== undefined) outcome.error = raw.error;
  return outcome;
}

function toDiagnostic(raw: RawDiagnostic): Diagnostic {
  // The structured message repeats the offending source line and a caret under
  // it. File, line and column already say where to look, so only the first line
  // is kept: the rest is a second copy of code the caller can read for itself.
  const message = firstLine(raw.message ?? '');

  const context: Diagnostic['context'] = [];
  for (const entry of raw.context ?? []) {
    if (!entry.file) continue;
    context.push({
      file: entry.file,
      message: firstLine(entry.message ?? ''),
      ...(entry.line === undefined ? {} : { line: entry.line }),
    });
  }
  for (const note of raw.notes ?? []) {
    if (!note.file) continue;
    context.push({
      file: note.file,
      message: `note: ${firstLine(note.message ?? '')}`,
      ...(note.line === undefined ? {} : { line: note.line }),
    });
  }

  const diagnostic: Diagnostic = { severity: normalizeSeverity(raw.severity), message };
  if (raw.file) diagnostic.file = raw.file;
  if (raw.line !== undefined) diagnostic.line = raw.line;
  if (raw.column !== undefined) diagnostic.column = raw.column;
  if (context.length > 0) diagnostic.context = context;

  const code = recogniseCode(message);
  if (code) diagnostic.code = code;
  return diagnostic;
}

/** FATAL is gcc's "cannot continue", which is still an error to the caller. */
function normalizeSeverity(severity: string | undefined): Diagnostic['severity'] {
  switch ((severity ?? '').toUpperCase()) {
    case 'WARNING':
      return 'warning';
    case 'INFO':
    case 'NOTE':
      return 'note';
    default:
      return 'error';
  }
}

const MISSING_HEADER = /^(?:fatal error:\s*)?([\w./+-]+\.h(?:pp)?):\s*No such file or directory/i;
const UNDEFINED_REFERENCE = /undefined reference to/i;

function recogniseCode(message: string): string | undefined {
  if (MISSING_HEADER.test(message)) return COMPILE_CODES.missingLibrary;
  if (UNDEFINED_REFERENCE.test(message)) return COMPILE_CODES.linkFailed;
  return undefined;
}

/**
 * gcc's `file:line:col: severity: message`, plus the linker's `file:line: message`
 * form which omits both the column and the severity word.
 *
 * An optional Windows drive letter is consumed before the first colon so
 * `C:\src\x.cpp:9:2:` does not parse as a file called `C`.
 */
const GCC_LINE =
  /^(?<file>(?:[A-Za-z]:)?[^:\n]+):(?<line>\d+)(?::(?<column>\d+))?:\s*(?:(?<severity>fatal error|error|warning|note):\s*)?(?<message>\S.*)$/;

/** `collect2: error: ld returned 1 exit status` and friends: a failure with no file. */
const TOOL_LINE = /^(?<tool>[\w.+-]+):\s*(?:fatal\s+)?error:\s*(?<message>\S.*)$/;

function scrapeCompilerErr(text: string): Diagnostic[] {
  const found: Diagnostic[] = [];
  for (const line of text.split('\n')) {
    const gcc = GCC_LINE.exec(line.trimEnd());
    if (gcc?.groups) {
      const { file, line: lineNo, column, severity, message } = gcc.groups;
      if (!file || !lineNo || !message) continue;
      const diagnostic: Diagnostic = {
        severity: normalizeSeverity(severity === 'fatal error' ? 'FATAL' : severity),
        message,
        file,
        line: Number(lineNo),
      };
      if (column !== undefined) diagnostic.column = Number(column);
      const code = recogniseCode(message);
      if (code) diagnostic.code = code;
      found.push(diagnostic);
      continue;
    }

    const tool = TOOL_LINE.exec(line.trimEnd());
    if (tool?.groups?.message) {
      const diagnostic: Diagnostic = {
        severity: 'error',
        message: `${tool.groups.tool}: ${tool.groups.message}`,
      };
      // ld reports the unresolved symbol on its own line; this one only says the
      // link step failed, so it carries the code that names the phase.
      if (tool.groups.tool === 'collect2' || tool.groups.tool === 'ld') {
        diagnostic.code = COMPILE_CODES.linkFailed;
      }
      found.push(diagnostic);
    }
  }
  return found;
}

/** The scraped copy of a message the structured list already reported. */
function isCoveredBy(candidate: Diagnostic, structured: Diagnostic[]): boolean {
  return structured.some((s) => s.file === candidate.file && s.line === candidate.line);
}

const PROGRAM_STORAGE =
  /Sketch uses (\d+) bytes(?: \((\d+)%\))? of program storage space\.(?: Maximum is (\d+) bytes\.)?/;
const DYNAMIC_MEMORY =
  /Global variables use (\d+) bytes(?: \((\d+)%\))? of dynamic memory.*?(?:Maximum is (\d+) bytes\.)?$/m;

/**
 * `executable_sections_size` is null exactly when the build overflowed, which is
 * when the numbers matter most, so `compiler_out` is scraped as a fallback. The
 * two section names match the ones the structured field uses.
 */
function readSections(
  structured: Array<{ name?: string; size?: number; max_size?: number }> | undefined,
  compilerOut: string,
): SectionSize[] {
  if (structured && structured.length > 0) {
    return structured.flatMap((s) =>
      s.name === undefined || s.size === undefined ? [] : [makeSection(s.name, s.size, s.max_size)],
    );
  }

  const sections: SectionSize[] = [];
  const text = PROGRAM_STORAGE.exec(compilerOut);
  if (text?.[1]) sections.push(makeSection('text', Number(text[1]), numberOrUndefined(text[3])));
  const data = DYNAMIC_MEMORY.exec(compilerOut);
  if (data?.[1]) sections.push(makeSection('data', Number(data[1]), numberOrUndefined(data[3])));
  return sections;
}

function makeSection(name: string, size: number, maxSize: number | undefined): SectionSize {
  const section: SectionSize = { name, size };
  if (maxSize !== undefined && maxSize > 0) {
    section.maxSize = maxSize;
    section.percentUsed = Math.round((size / maxSize) * 100);
  }
  return section;
}

function numberOrUndefined(raw: string | undefined): number | undefined {
  return raw === undefined ? undefined : Number(raw);
}

const SECTION_OVERFLOW = /(\w+) section exceeds available space in board/;

function sizeOverflowFrom(error: string, sections: SectionSize[]): Diagnostic | undefined {
  const match = SECTION_OVERFLOW.exec(error);
  if (!match?.[1]) return undefined;
  const name = match[1];
  const section = sections.find((s) => s.name === name);
  const detail =
    section?.maxSize === undefined
      ? ''
      : ` The sketch needs ${section.size} bytes and the board has ${section.maxSize}.`;
  return {
    severity: 'error',
    message: `The ${name} section does not fit on this board.${detail}`,
    code: COMPILE_CODES.sizeOverflow,
  };
}

const MISSING_PLATFORM = /Platform '([^']+)' not found/;
/** Recovers the id from the message this module wrote, not from the CLI's. */
const QUOTED_PLATFORM = /platform '([^']+)'/i;

function missingPlatformFrom(error: string): Diagnostic | undefined {
  const match = MISSING_PLATFORM.exec(error);
  if (!match?.[1]) return undefined;
  return {
    severity: 'error',
    message: `The platform '${match[1]}' is not installed, so this FQBN cannot be built.`,
    code: COMPILE_CODES.missingPlatform,
  };
}

/** Reclassifies a "missing" header that is really a header Windows could not open. */
function markLongIncludePaths(
  diagnostics: Diagnostic[],
  libraries: readonly RawUsedLibrary[],
  os: OsInfo,
): void {
  for (const diagnostic of diagnostics) {
    if (diagnostic.code !== COMPILE_CODES.missingLibrary) continue;
    const header = MISSING_HEADER.exec(diagnostic.message)?.[1];
    if (!header) continue;
    const found = longIncludePath(header, libraries, os);
    if (!found) continue;
    diagnostic.code = COMPILE_CODES.pathTooLong;
    diagnostic.context = [
      ...(diagnostic.context ?? []),
      {
        file: found.path,
        message:
          `${found.library} provides ${header} here, but this path is ${found.length} characters ` +
          `and the compiler cannot open a path longer than ${WINDOWS_MAX_PATH_CHARS} on Windows.`,
      },
    ];
  }
}

function remediationFor(diagnostics: Diagnostic[]): string[] {
  const steps = new Set<string>();
  for (const diagnostic of diagnostics) {
    switch (diagnostic.code) {
      case COMPILE_CODES.missingLibrary: {
        const header = MISSING_HEADER.exec(diagnostic.message)?.[1] ?? 'the header';
        steps.add(
          `Find the library providing ${header} with arduino_lib_search, then install it with arduino_lib_install.`,
        );
        steps.add('If the library is already on disk, pass its folder in `libraries`.');
        break;
      }
      case COMPILE_CODES.missingPlatform: {
        const platform = QUOTED_PLATFORM.exec(diagnostic.message)?.[1];
        steps.add(
          platform
            ? `Install the core with arduino_install_core, core: "${platform}".`
            : 'Install the missing core with arduino_install_core.',
        );
        steps.add(
          'A third-party core also needs its board-manager URL in the arduino-cli config first.',
        );
        break;
      }
      case COMPILE_CODES.pathTooLong:
        steps.add(
          'The library is installed, but its folder is too deep for the compiler on Windows ' +
            '(the path is in the diagnostic context). Move the library to a folder with a short ' +
            'path inside a project directory, and pass that folder in `libraries`.',
        );
        steps.add(
          'Reinstalling the library or changing buildPath will not help: library headers are ' +
            'read from where the library lives, not from the build directory.',
        );
        break;
      case COMPILE_CODES.sizeOverflow:
        steps.add('Remove code or data from the sketch, or pick a board with more flash.');
        steps.add('Moving constant tables into PROGMEM frees RAM but not program storage.');
        break;
      case COMPILE_CODES.linkFailed:
        steps.add(
          'Define every function that is declared and called, or include the library that defines it.',
        );
        break;
      default:
        break;
    }
  }
  return [...steps];
}

function stripBuildPrefix(error: string): string {
  return error.replace(/^Error during build:\s*/, '');
}

function firstLine(text: string): string {
  return (text.split('\n')[0] ?? '').trim();
}
