/**
 * Turning `pio run` output into diagnostics and memory use, and shrinking the
 * board list to what an assistant can use.
 *
 * Written against output recorded from PlatformIO Core 6.2.0 on Windows
 * (test/fixtures/platformio). What that taught:
 *
 *   - gcc messages arrive on **stderr** and the size report on **stdout**, so both
 *     are read.
 *   - Paths are relative to the project (`src\main.cpp:2:57:`) with the host's
 *     separator, unlike ESP-IDF's absolute ones; they are made absolute here so
 *     the caller can open them.
 *   - A link failure has no file: `<artificial>:(.text.startup+0x86): undefined
 *     reference to ...` under LTO, followed by `collect2.exe: error:`.
 *   - A missing header prints a registry advert between the error and its caret.
 *   - `pio boards --json-output` has **no upload protocol field**. Boards carry
 *     `debug.tools`; protocols exist only in an installed platform's board manifest.
 */

import type { OsInfo } from '../../core/os/platform.js';
import type { Diagnostic } from '../types.js';

export const PIO_CODES = {
  missingLibrary: 'MISSING_LIBRARY',
  link: 'LINK',
  sizeOverflow: 'SIZE_OVERFLOW',
  pathTooLong: 'PATH_TOO_LONG',
  package: 'PACKAGE_INSTALL',
} as const;

export interface MemoryUse {
  usedBytes: number;
  totalBytes: number;
  percentUsed: number;
}

export interface RunOutcome {
  diagnostics: Diagnostic[];
  ram?: MemoryUse;
  flash?: MemoryUse;
  /** Reached the upload step: the build half of `-t upload` passed. */
  reachedUpload: boolean;
}

/** Cap on diagnostics returned; a broken header can produce thousands. */
const MAX_DIAGNOSTICS = 60;

// biome-ignore lint/suspicious/noControlCharactersInRegex: matching ANSI escapes is the point.
const ANSI = /\u001b\[[0-9;]*m/g;
const GCC =
  /^(?<file>(?:[A-Za-z]:)?[^:\n]+?):(?<line>\d+):(?:(?<col>\d+):)?\s+(?<sev>fatal error|error|warning|note):\s+(?<msg>.*)$/;
const LD_LOCATED =
  /^(?<file>(?:[A-Za-z]:)?[^:\n<]+?):(?<line>\d+):\s*(?:\([^)]*\):\s*)?(?<msg>undefined reference to .*|multiple definition of .*)$/;
const LD_ANY =
  /(undefined reference to .*|multiple definition of .*|region .* overflowed by \d+ bytes)$/;
const COLLECT2 = /^collect2(?:\.exe)?: error: (.*)$/;
const USAGE =
  /^(?<name>RAM|Flash):\s+\[[^\]]*\]\s+(?<pct>[\d.]+)%\s+\(used (?<used>\d+) bytes from (?<total>\d+) bytes\)/;
const PROGRAM_TOO_BIG =
  /^Error: The program size \((\d+) bytes\) is greater than maximum allowed \((\d+) bytes\)/;
const DATA_TOO_BIG = /^Warning! The data size \((\d+) bytes\) is greater than maximum allowed/;
/**
 * PlatformIO only words this as a length problem when its own sum passes 260;
 * below that, the same failure is a bare `[Errno 2]` on a file inside the
 * unpacking folder (both verified on 6.2.0, on framework-arduino-avr and
 * framework-arduino-mbed).
 */
const LONG_PATH = /exceeds Windows length limits|\[Errno 2\] No such file[^\n]*pkg-installing-/;
/** PlatformIO's own failures: `PackageException: Could not install package ...`. */
const PYTHON_ERROR = /^(?<kind>[A-Z]\w*(?:Error|Exception)): (?<msg>.*)$/;
const MISSING_HEADER = /^([\w./\\+-]+\.h(?:pp)?): No such file or directory/;
const TOOLCHAIN_PACKAGE = /[\\/]packages[\\/]toolchain-/i;

export function stripAnsi(text: string): string {
  return text.replace(ANSI, '');
}

export function parseRunOutput(
  stdout: string,
  stderr: string,
  project: string,
  os: OsInfo,
): RunOutcome {
  const out = stripAnsi(stdout);
  const lines = `${out}\n${stripAnsi(stderr)}`.split(/\r?\n/);
  const absolute = (file: string) =>
    os.path.isAbsolute(file) ? file : os.path.join(project, file);

  const diagnostics: Diagnostic[] = [];
  const outcome: RunOutcome = {
    diagnostics,
    reachedUpload: /^Configuring upload protocol/m.test(out),
  };

  const push = (d: Diagnostic) => {
    const duplicate = diagnostics.some(
      (e) => e.message === d.message && e.file === d.file && e.line === d.line,
    );
    if (!duplicate) diagnostics.push(d);
  };

  for (const line of lines) {
    const usage = USAGE.exec(line)?.groups;
    if (usage) {
      const use: MemoryUse = {
        usedBytes: Number(usage.used),
        totalBytes: Number(usage.total),
        percentUsed: Number(usage.pct),
      };
      if (usage.name === 'RAM') outcome.ram = use;
      else outcome.flash = use;
      continue;
    }

    const tooBig = PROGRAM_TOO_BIG.exec(line);
    if (tooBig) {
      push({
        severity: 'error',
        message: `The firmware is ${tooBig[1]} bytes and this board holds ${tooBig[2]}.`,
        code: PIO_CODES.sizeOverflow,
      });
      continue;
    }
    if (DATA_TOO_BIG.test(line)) {
      push({ severity: 'warning', message: line, code: PIO_CODES.sizeOverflow });
      continue;
    }
    if (LONG_PATH.test(line)) {
      push({
        severity: 'error',
        message: 'A package could not be unpacked because its path is too long for Windows.',
        code: PIO_CODES.pathTooLong,
      });
      continue;
    }

    const located = LD_LOCATED.exec(line)?.groups;
    if (located?.file) {
      push({
        severity: 'error',
        message: located.msg ?? line,
        file: absolute(located.file),
        line: Number(located.line),
        code: PIO_CODES.link,
      });
      continue;
    }

    const gcc = GCC.exec(line)?.groups;
    if (gcc?.file) {
      const severity = gcc.sev === 'warning' ? 'warning' : gcc.sev === 'note' ? 'note' : 'error';
      const message = gcc.msg ?? line;
      const file = absolute(gcc.file);
      const previous = diagnostics[diagnostics.length - 1];
      // A note explains the diagnostic just before it; it is not a finding of its own.
      if (severity === 'note' && previous && previous.severity !== 'note') {
        previous.context = [...(previous.context ?? []), { file, line: Number(gcc.line), message }];
        continue;
      }
      const d: Diagnostic = { severity, message, file, line: Number(gcc.line) };
      if (gcc.col) d.column = Number(gcc.col);
      const flag = /\[(-W[^\]]+)\]\s*$/.exec(message)?.[1];
      if (MISSING_HEADER.test(message)) {
        // A toolchain does not miss its own headers. Seen on a real pico build:
        // the file was on disk and gcc still could not open it, past MAX_PATH.
        // Telling the user to add a library would send them the wrong way.
        if (!TOOLCHAIN_PACKAGE.test(file)) d.code = PIO_CODES.missingLibrary;
        else if (os.platform === 'win32') d.code = PIO_CODES.pathTooLong;
      } else if (flag) {
        d.code = flag;
      }
      push(d);
      continue;
    }

    const ld = LD_ANY.exec(line);
    if (ld?.[1]) {
      const message = ld[1];
      if (diagnostics.some((d) => d.message === message)) continue;
      push({
        severity: 'error',
        message,
        code: message.includes('overflowed') ? PIO_CODES.sizeOverflow : PIO_CODES.link,
      });
      continue;
    }

    const collect = COLLECT2.exec(line);
    // It only repeats that the link failed; it matters when nothing else said why.
    if (collect?.[1] && !diagnostics.some((d) => d.code === PIO_CODES.link)) {
      push({ severity: 'error', message: `collect2: ${collect[1]}`, code: PIO_CODES.link });
      continue;
    }

    const python = PYTHON_ERROR.exec(line)?.groups;
    if (python?.msg) {
      push({
        severity: 'error',
        message: python.msg,
        ...(python.kind === 'PackageException' ? { code: PIO_CODES.package } : {}),
      });
    }
  }

  outcome.diagnostics = diagnostics.slice(0, MAX_DIAGNOSTICS);
  return outcome;
}

export function missingHeader(diagnostic: Diagnostic): string | undefined {
  return MISSING_HEADER.exec(diagnostic.message)?.[1];
}

/** The last lines of a run, for an error that no pattern recognised. */
export function tailLines(text: string, count: number): string {
  return stripAnsi(text).trim().split(/\r?\n/).slice(-count).join('\n');
}

export interface BoardSummary {
  id: string;
  name: string;
  platform: string;
  vendor?: string;
  mcu?: string;
  frequencyMHz?: number;
  flashBytes?: number;
  ramBytes?: number;
  frameworks: string[];
  /** Hardware debug and flash tools the board's listing names. */
  debugTools: string[];
  /** Read from the installed platform; absent until that platform is installed. */
  uploadProtocols?: string[];
  defaultUploadProtocol?: string;
}

interface RawBoard {
  id?: unknown;
  name?: unknown;
  platform?: unknown;
  vendor?: unknown;
  mcu?: unknown;
  fcpu?: unknown;
  rom?: unknown;
  ram?: unknown;
  frameworks?: unknown;
  debug?: { tools?: unknown };
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && value > 0 ? value : undefined;
}

export function summarizeBoard(raw: RawBoard): BoardSummary | undefined {
  const id = text(raw.id);
  const platform = text(raw.platform);
  if (!id || !platform) return undefined;
  const board: BoardSummary = {
    id,
    name: text(raw.name) ?? id,
    platform,
    frameworks: Array.isArray(raw.frameworks) ? raw.frameworks.map(String) : [],
    debugTools:
      typeof raw.debug?.tools === 'object' && raw.debug.tools !== null
        ? Object.keys(raw.debug.tools)
        : [],
  };
  const vendor = text(raw.vendor);
  const mcu = text(raw.mcu);
  const fcpu = count(raw.fcpu);
  const rom = count(raw.rom);
  const ram = count(raw.ram);
  if (vendor) board.vendor = vendor;
  if (mcu) board.mcu = mcu;
  if (fcpu) board.frequencyMHz = Math.round(fcpu / 1_000_000);
  if (rom) board.flashBytes = rom;
  if (ram) board.ramBytes = ram;
  return board;
}
