/**
 * Turning `idf.py build` output into diagnostics, sizes and hints.
 *
 * Written against output recorded from ESP-IDF 5.5.5 on Windows
 * (test/fixtures/esp-idf/5.5.5/win32). What that taught:
 *
 *   - gcc and ld messages arrive on **stdout** (ninja relays them); CMake errors,
 *     idf.py's HINT block and the "ninja failed" line arrive on **stderr**. Both
 *     streams are read.
 *   - gcc prints absolute paths with forward slashes (`C:/Users/.../main.c:57:16:`),
 *     so a drive-letter colon must not end the file name.
 *   - The linker reports one undefined symbol twice, once against the archive
 *     member and once against `file:line:(section)`; the located copy is kept.
 *   - idf.py colours its HINT block with ANSI escapes and wraps it over lines.
 *   - On Windows a build directory deep enough to push object paths past
 *     MAX_PATH fails as "opening dependency file ...: No such file or directory",
 *     preceded by hundreds of CMake warnings naming CMAKE_OBJECT_PATH_MAX.
 */

import type { Diagnostic } from '../types.js';

export interface BinarySize {
  /** `app` or `bootloader`. */
  kind: 'app' | 'bootloader';
  binary?: string;
  sizeBytes: number;
  /** The smallest partition (app) or region (bootloader) it has to fit in. */
  limitBytes?: number;
  freeBytes: number;
  freePercent: number;
}

export interface BuildOutcome {
  diagnostics: Diagnostic[];
  /** idf.py's own suggestions, ANSI-stripped, in the order printed. */
  hints: string[];
  sizes: BinarySize[];
  /** Set when the failure is the Windows path-length limit. */
  longPath: boolean;
  /** The last line that explains a failure nothing else parsed, e.g. a Python traceback. */
  fallbackMessage?: string;
}

/** Cap on diagnostics returned; a broken header can produce thousands. */
const MAX_DIAGNOSTICS = 60;

// biome-ignore lint/suspicious/noControlCharactersInRegex: matching ANSI escapes is the point.
const ANSI = /\u001b\[[0-9;]*m/g;

const GCC =
  /^(?<file>(?:[A-Za-z]:)?[^:\n]+?):(?<line>\d+):(?:(?<col>\d+):)?\s+(?<sev>fatal error|error|warning|note):\s+(?<msg>.*)$/;
const LD_LOCATED =
  /^(?<file>(?:[A-Za-z]:)?[^:\n]+?):(?<line>\d+):\([^)]*\):\s*(?<msg>undefined reference to .*)$/;
const LD_ANY =
  /(undefined reference to .*|multiple definition of .*|region .* overflowed by \d+ bytes)$/;
const CMAKE_AT =
  /^CMake (?<sev>Error|Warning)(?: \(dev\))? at (?<file>.+?):(?<line>\d+) \((?<cmd>[^)]*)\):\s*$/;
const CMAKE_IN = /^CMake (?<sev>Error|Warning)(?: \(dev\))? in (?<file>.+?):\s*$/;
const CMAKE_BARE = /^CMake (?<sev>Error|Warning)(?: \(dev\))?:\s*(?<msg>.*)$/;
const CALL_FRAME = /^\s+(?<file>.+?):(?<line>\d+) \((?<cmd>[^)]*)\)\s*$/;
const APP_SIZE =
  /^(?<bin>\S+) binary size (?<size>0x[0-9a-fA-F]+) bytes\. Smallest app partition is (?<limit>0x[0-9a-fA-F]+) bytes\. (?<free>0x[0-9a-fA-F]+) bytes \((?<pct>\d+)%\) free\./;
const BOOT_SIZE =
  /^Bootloader binary size (?<size>0x[0-9a-fA-F]+) bytes\. (?<free>0x[0-9a-fA-F]+) bytes \((?<pct>\d+)%\) free\./;
const SIZE_ERROR = /^Error: (.*(?:too small for binary|bootloader binary size).*)$/i;

const LONG_PATH =
  /opening dependency file|CMAKE_OBJECT_PATH_MAX|cannot be safely placed under this directory/;

export function stripAnsi(text: string): string {
  return text.replace(ANSI, '');
}

export function parseBuildOutput(stdout: string, stderr: string): BuildOutcome {
  const lines = stripAnsi(`${stdout}\n${stderr}`).split(/\r?\n/);
  const diagnostics: Diagnostic[] = [];
  const hints: string[] = [];
  const sizes: BinarySize[] = [];
  let longPath = false;
  let longPathWarned = false;

  const push = (d: Diagnostic) => {
    const duplicate = diagnostics.some(
      (e) =>
        e.message === d.message &&
        e.severity === d.severity &&
        (e.file === d.file || d.file === undefined) &&
        e.line === d.line,
    );
    if (!duplicate) diagnostics.push(d);
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';

    const app = APP_SIZE.exec(line)?.groups;
    if (app) {
      sizes.push({
        kind: 'app',
        binary: app.bin,
        sizeBytes: Number(app.size),
        limitBytes: Number(app.limit),
        freeBytes: Number(app.free),
        freePercent: Number(app.pct),
      });
      continue;
    }
    const boot = BOOT_SIZE.exec(line)?.groups;
    if (boot) {
      const size = Number(boot.size);
      const free = Number(boot.free);
      sizes.push({
        kind: 'bootloader',
        sizeBytes: size,
        limitBytes: size + free,
        freeBytes: free,
        freePercent: Number(boot.pct),
      });
      continue;
    }
    const sizeError = SIZE_ERROR.exec(line);
    if (sizeError) {
      const detail = collectIndented(lines, i + 1);
      push({
        severity: 'error',
        message: [sizeError[1] ?? line, ...detail.lines].join('\n'),
        code: 'SIZE_OVERFLOW',
      });
      i = detail.next - 1;
      continue;
    }

    if (line.startsWith('HINT: ')) {
      const block = [line.slice('HINT: '.length)];
      while (i + 1 < lines.length && isHintContinuation(lines[i + 1] ?? '')) {
        i++;
        block.push((lines[i] ?? '').trim());
      }
      hints.push(block.join(' ').trim());
      continue;
    }

    const cmake = CMAKE_AT.exec(line)?.groups ?? CMAKE_IN.exec(line)?.groups;
    if (cmake) {
      const body = collectIndented(lines, i + 1);
      i = body.next - 1;
      const message = body.lines.join(' ').replace(/\s+/g, ' ').trim();
      if (LONG_PATH.test(message)) {
        longPath = true;
        if (longPathWarned) continue;
        longPathWarned = true;
      }
      const context = body.frames;
      const d: Diagnostic = {
        severity: cmake.sev === 'Error' ? 'error' : 'warning',
        message: message || `CMake ${cmake.sev?.toLowerCase()} in ${cmake.cmd ?? 'configuration'}`,
        file: cmake.file,
        code: LONG_PATH.test(message) ? 'LONG_PATH' : 'CMAKE',
      };
      if (cmake.line) d.line = Number(cmake.line);
      if (context.length > 0) d.context = context;
      push(d);
      continue;
    }
    const cmakeBare = CMAKE_BARE.exec(line)?.groups;
    if (cmakeBare) {
      push({
        severity: cmakeBare.sev === 'Error' ? 'error' : 'warning',
        message: cmakeBare.msg || 'CMake reported an error.',
        code: 'CMAKE',
      });
      continue;
    }

    const ldLocated = LD_LOCATED.exec(line)?.groups;
    if (ldLocated) {
      push({
        severity: 'error',
        message: ldLocated.msg ?? line,
        file: ldLocated.file,
        line: Number(ldLocated.line),
        code: 'LINK',
      });
      continue;
    }

    const gcc = GCC.exec(line)?.groups;
    if (gcc) {
      const severity = gcc.sev === 'warning' ? 'warning' : gcc.sev === 'note' ? 'note' : 'error';
      const message = gcc.msg ?? line;
      const previous = diagnostics[diagnostics.length - 1];
      // A note explains the diagnostic just before it; it is not a finding of its own.
      if (severity === 'note' && previous && previous.severity !== 'note') {
        previous.context = [
          ...(previous.context ?? []),
          { file: gcc.file ?? '', line: Number(gcc.line), message },
        ];
        continue;
      }
      const d: Diagnostic = { severity, message, file: gcc.file, line: Number(gcc.line) };
      if (gcc.col) d.column = Number(gcc.col);
      const flag = /\[(-W[^\]]+)\]\s*$/.exec(message)?.[1];
      if (LONG_PATH.test(message)) {
        longPath = true;
        d.code = 'LONG_PATH';
      } else if (flag) {
        d.code = flag;
      }
      push(d);
      continue;
    }

    const ld = LD_ANY.exec(line);
    if (ld && /ld(?:\.exe)?:|collect2/.test(line)) {
      const message = ld[1] ?? line;
      // The archive-member copy of a message already reported with a location.
      if (diagnostics.some((d) => d.message === message)) continue;
      push({
        severity: 'error',
        message,
        code: message.includes('overflowed') ? 'SIZE_OVERFLOW' : 'LINK',
      });
    }
  }

  // Located copies of a linker message arrive after the unlocated one.
  const deduped = diagnostics.filter(
    (d) =>
      d.file !== undefined ||
      !diagnostics.some((o) => o !== d && o.file !== undefined && o.message === d.message),
  );
  const outcome: BuildOutcome = {
    diagnostics: deduped.slice(0, MAX_DIAGNOSTICS),
    hints,
    sizes,
    longPath,
  };
  const fallback = lastFailureLine(lines);
  if (fallback) outcome.fallbackMessage = fallback;
  return outcome;
}

function isHintContinuation(next: string): boolean {
  const t = next.trim();
  if (t.length === 0) return false;
  return !/^(HINT: |ninja failed|ninja:|CMake |FAILED:|\[\d+\/\d+\]|-- |Executing action|Running )/.test(
    t,
  );
}

/**
 * The indented body after a CMake header, and its call stack as context.
 * CMake separates paragraphs of one message with blank lines, so a blank line
 * only ends the body when the next line is not indented.
 */
function collectIndented(
  lines: string[],
  start: number,
): { lines: string[]; frames: NonNullable<Diagnostic['context']>; next: number } {
  const body: string[] = [];
  const frames: NonNullable<Diagnostic['context']> = [];
  let i = start;
  let inStack = false;
  for (; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (line.trim() === '') {
      const following = lines[i + 1] ?? '';
      if (!/^\s+\S/.test(following)) break;
      continue;
    }
    if (line.startsWith('Call Stack')) {
      inStack = true;
      continue;
    }
    if (!/^\s/.test(line)) break;
    if (inStack) {
      const frame = CALL_FRAME.exec(line)?.groups;
      if (frame) {
        frames.push({ file: frame.file ?? '', line: Number(frame.line), message: frame.cmd ?? '' });
      }
      continue;
    }
    body.push(line.trim());
  }
  return { lines: body, frames, next: i };
}

/** For failures no pattern recognises, the last line that looks like an explanation. */
function lastFailureLine(lines: string[]): string | undefined {
  for (let i = lines.length - 1; i >= 0; i--) {
    const t = (lines[i] ?? '').trim();
    if (/^(Error|FatalError|ERROR|FAILED|fatal):?/i.test(t) && !t.startsWith('FAILED:')) return t;
  }
  return undefined;
}
