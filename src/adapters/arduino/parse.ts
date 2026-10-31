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
 * test/fixtures/arduino-cli/1.5.1/darwin. The `used_libraries` fields read for the
 * Windows long-path case were seen in a 1.5.1 run on Windows 11.
 *
 * Outside AVR the interesting failures look different, recorded on real builds
 * for Xtensa, RISC-V and arm-none-eabi (test/fixtures/arduino-cli/1.5.1/win32/cores):
 * a memory overflow usually never reaches arduino-cli's size check, because the
 * linker stops first. The reason is then only in `compiler_err`, on a line that
 * starts with the linker's whole path, and `diagnostics` is empty.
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
  toolchainPathTooLong: 'TOOLCHAIN_PATH_TOO_LONG',
  buildPathTooLong: 'BUILD_PATH_TOO_LONG',
  noLedBuiltin: 'LED_BUILTIN_UNDEFINED',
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

  const sections = readSections(builder?.executable_sections_size, compilerOut, compilerErr);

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

  const code = recogniseCode(message, (raw.severity ?? '').toUpperCase() === 'FATAL');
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

const MISSING_HEADER =
  /^(?:fatal error:\s*)?([\p{L}\p{N}_./+-]+\.h(?:pp)?):\s*No such file or directory/iu;
const UNDEFINED_REFERENCE = /undefined reference to/i;
/** The generic ESP32 Dev Module variant defines no LED_BUILTIN; seen compiling Blink for it. */
const NO_LED_BUILTIN = /'LED_BUILTIN' was not declared/;
/**
 * Seen for real with a data directory about 200 characters deep. gcc looks up its
 * own `device-specs`, and on Windows reports a path it cannot open as a missing
 * file, which reads like a broken install rather than a long path.
 */
const TOOLCHAIN_PATH_TOO_LONG = /device-specs\/specs-[\w-]+: No such file or directory/;
/**
 * The same limit hit by the build directory: seen with a 226-character build path,
 * where gcc could not create a dependency file deeper inside it. Reported only as
 * `<built-in>: fatal error`, and until recognised reached the caller as "exit status 1".
 */
const BUILD_PATH_TOO_LONG = /opening dependency file .*: No such file or directory/;

/**
 * `fatal` is whether gcc gave up here. A missing include always is, and that cannot
 * be forged: `#pragma GCC error "Evil.h: No such file or directory"` prints the same
 * words as an ordinary error, and a sketch could otherwise name a library to install.
 */
function recogniseCode(message: string, fatal: boolean): string | undefined {
  if (fatal && MISSING_HEADER.test(message)) return COMPILE_CODES.missingLibrary;
  if (UNDEFINED_REFERENCE.test(message)) return COMPILE_CODES.linkFailed;
  if (NO_LED_BUILTIN.test(message)) return COMPILE_CODES.noLedBuiltin;
  if (TOOLCHAIN_PATH_TOO_LONG.test(message)) return COMPILE_CODES.toolchainPathTooLong;
  if (BUILD_PATH_TOO_LONG.test(message)) return COMPILE_CODES.buildPathTooLong;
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
const TOOL_LINE = /^(?<tool><built-in>|[\w.+-]+):\s*(?<fatal>fatal\s+)?error:\s*(?<message>\S.*)$/;

/**
 * The linker prints its own full path, which on Windows starts with a drive
 * letter and so would otherwise read as `file:line`. Every core's gcc does this:
 * `.../bin/ld.exe: region `FLASH' overflowed by 13977592 bytes`. RP2040 omits the
 * space when the next word is a path.
 */
const LINKER_LINE = /^(?:.*[\\/])?ld(?:\.exe)?:\s*(?<message>\S.*)$/;
const REGION_OVERFLOWED = /region [`']([\w.-]+)' overflowed by (\d+) bytes/;
/**
 * RAM exhaustion has several spellings, and only some cores print the "overflowed
 * by" line as well: RP2040 says only "cannot move location counter backward" and
 * Teensy only "is not within region". All recorded on real builds.
 */
const OUT_OF_MEMORY =
  /will not fit in region|segment data does not fit|cannot move location counter backward|is not within region|overflowed with stack/;
/**
 * Neither says anything new: the first repeats the overflow once per section pair,
 * the second only introduces the `undefined reference` line that follows it.
 */
const LINKER_NOISE = /section \S+ VMA .* overlaps section|: in function [`']/;

/**
 * With no debug info in the object, as STM32's core builds by default, the
 * reference has a section offset where gcc's line number would be, so GCC_LINE
 * cannot match it: `LinkErr.ino.cpp:(.text.setup+0x0): undefined reference to...`
 */
const UNRESOLVED_NO_LINE =
  /^(?<file>(?:[A-Za-z]:)?[^:\n]+):\([^)]*\):\s*(?<message>undefined reference to .*)$/;

/** Null when the line is not the linker's; empty when it is but adds nothing. */
function linkerDiagnostic(
  line: string,
  regions: Set<string>,
): { diagnostic?: Diagnostic; outOfMemory?: string } | null {
  const message = LINKER_LINE.exec(line)?.groups?.message;
  if (!message) return null;

  const region = REGION_OVERFLOWED.exec(message);
  if (region?.[1]) {
    if (regions.has(region[1])) return {};
    regions.add(region[1]);
    const by = Number(region[2]);
    return {
      diagnostic: {
        severity: 'error',
        message:
          by > 0
            ? `The sketch does not fit: the ${region[1]} memory region is ${by} bytes too small.`
            : `The sketch does not fit in the ${region[1]} memory region.`,
        code: COMPILE_CODES.sizeOverflow,
      },
    };
  }
  if (OUT_OF_MEMORY.test(message)) return { outOfMemory: message };
  if (LINKER_NOISE.test(message)) return {};
  return {
    diagnostic: { severity: 'error', message: `ld: ${message}`, code: COMPILE_CODES.linkFailed },
  };
}

function scrapeCompilerErr(text: string): Diagnostic[] {
  const found: Diagnostic[] = [];
  const regions = new Set<string>();
  let outOfMemory: string | undefined;
  for (const line of text.split('\n')) {
    const linker = linkerDiagnostic(line.trimEnd(), regions);
    if (linker) {
      if (linker.diagnostic) found.push(linker.diagnostic);
      outOfMemory ??= linker.outOfMemory;
      continue;
    }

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
      const code = recogniseCode(message, severity === 'fatal error');
      if (code) diagnostic.code = code;
      found.push(diagnostic);
      continue;
    }

    const unresolved = UNRESOLVED_NO_LINE.exec(line.trimEnd())?.groups;
    if (unresolved?.message && unresolved.file) {
      found.push({
        severity: 'error',
        message: unresolved.message,
        file: unresolved.file,
        code: COMPILE_CODES.linkFailed,
      });
      continue;
    }

    const tool = TOOL_LINE.exec(line.trimEnd());
    if (tool?.groups?.message) {
      // Windows spells it `collect2.exe`, which is the same step.
      const name = (tool.groups.tool ?? '').replace(/\.exe$/i, '');
      const diagnostic: Diagnostic = {
        severity: 'error',
        message: `${name}: ${tool.groups.message}`,
      };
      // ld reports the unresolved symbol on its own line; this one only says the
      // link step failed, so it carries the code that names the phase.
      const code = recogniseCode(tool.groups.message, tool.groups.fatal !== undefined);
      if (code) diagnostic.code = code;
      else if (name === 'collect2' || name === 'ld') diagnostic.code = COMPILE_CODES.linkFailed;
      found.push(diagnostic);
    }
  }

  // Only when no region was named: then this is the single explanation there is,
  // and it goes first because the first error is the one repeated to the caller.
  if (outOfMemory && regions.size === 0) {
    found.unshift({
      severity: 'error',
      message: `The sketch does not fit in this board's memory (linker: ${outOfMemory}).`,
      code: COMPILE_CODES.sizeOverflow,
    });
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
 * esp8266:esp8266 3.1.2 reports neither the structured field nor the usual lines.
 * Its `sizes.py` runs as a build step with stdout pointed at stderr, so on a
 * successful build the only numbers are in `compiler_err`, as:
 * `. Code in flash (default, ICACHE_FLASH_ATTR), used 232148 / 1048576 bytes (22%)`
 */
const ESP8266_USAGE = /^\. (.+?), used (\d+) \/ (\d+) bytes/gm;

function esp8266SectionName(label: string): string {
  if (label.startsWith('Code in flash')) return 'text';
  if (label.startsWith('Instruction RAM')) return 'iram';
  return 'data';
}

/**
 * `executable_sections_size` is null exactly when the build overflowed, which is
 * when the numbers matter most, so `compiler_out` is scraped as a fallback. The
 * two section names match the ones the structured field uses. Teensy's names are
 * its own (FLASH, RAM1, RAM2) and are kept as they are.
 */
function readSections(
  structured: Array<{ name?: string; size?: number; max_size?: number }> | undefined,
  compilerOut: string,
  compilerErr: string,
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
  if (sections.length > 0) return sections;

  for (const match of compilerErr.matchAll(ESP8266_USAGE)) {
    if (!match[1]) continue;
    sections.push(
      makeSection(esp8266SectionName(match[1]), Number(match[2]), numberOrUndefined(match[3])),
    );
  }
  // sizes.py prints flash last; the other cores all lead with it.
  return sections.reverse();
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

/**
 * The headers a failed build could not find, each once.
 *
 * Only ever a first look: gcc stops at the first missing header in a file, so a
 * sketch missing three libraries reports one per compile.
 */
export function missingHeaders(diagnostics: readonly Diagnostic[]): string[] {
  const headers = diagnostics.flatMap((diagnostic) => {
    if (diagnostic.code !== COMPILE_CODES.missingLibrary) return [];
    const header = MISSING_HEADER.exec(diagnostic.message)?.[1];
    return header ? [header] : [];
  });
  return [...new Set(headers)];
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
          'arduino_install_core knows the Board Manager URL of the well-known third-party cores; ' +
            'for any other, pass its URL as additionalUrls.',
        );
        break;
      }
      case COMPILE_CODES.noLedBuiltin:
        steps.add(
          'This board defines no LED_BUILTIN pin, which is true of generic boards such as the ' +
            'ESP32 Dev Module. Define it for your hardware before it is used, e.g. ' +
            '`#define LED_BUILTIN 2` at the top of the sketch.',
        );
        break;
      case COMPILE_CODES.toolchainPathTooLong:
        steps.add(
          'The core is installed, but the compiler cannot open its own files: on Windows that ' +
            'means the path to them is too long. Point directories.data in arduino-cli.yaml at a ' +
            'shorter folder and install the core there.',
        );
        break;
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
      case COMPILE_CODES.buildPathTooLong:
        steps.add(
          'The build folder is too deep for the compiler on Windows, which fails on paths over ' +
            '260 characters. Pass a shorter buildPath, or move the sketch to a shorter path.',
        );
        break;
      case COMPILE_CODES.sizeOverflow:
        steps.add('Remove code or data from the sketch, or pick a board with more flash.');
        steps.add('On AVR, moving constant tables into PROGMEM frees RAM but not program storage.');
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
