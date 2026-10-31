/**
 * Turning mpremote's output into data.
 *
 * Formats below were read from mpremote 1.29.0's source and recorded by running
 * it against a simulated raw REPL (see the fixture README). What a real
 * MicroPython firmware prints, the traceback text above all, is [R].
 */

import type { Diagnostic } from '../types.js';

export interface BoardInfo {
  implementation?: string;
  version?: string;
  /** e.g. `Raspberry Pi Pico with RP2040`. */
  machine?: string;
  platform?: string;
  release?: string;
  memFreeBytes?: number;
  memAllocBytes?: number;
  fsTotalBytes?: number;
  fsFreeBytes?: number;
}

const INFO_LINE = /^@mpy:([a-z_]+)=(.*)$/;

export function parseBoardInfo(stdout: string): BoardInfo | undefined {
  const values = new Map<string, string>();
  for (const line of stdout.split(/\r?\n/)) {
    const match = INFO_LINE.exec(line);
    if (match?.[1] !== undefined && match[2] !== undefined) values.set(match[1], match[2]);
  }
  if (values.size === 0) return undefined;

  const info: BoardInfo = {};
  const text = (key: string) => values.get(key);
  const count = (key: string) => {
    const value = Number(values.get(key));
    return values.has(key) && Number.isFinite(value) ? value : undefined;
  };
  const assign = <K extends keyof BoardInfo>(key: K, value: BoardInfo[K] | undefined) => {
    if (value !== undefined) info[key] = value;
  };
  assign('implementation', text('name'));
  assign('version', text('version'));
  assign('machine', text('machine') ?? text('uname_machine'));
  assign('platform', text('platform') ?? text('sysname'));
  assign('release', text('release'));
  assign('memFreeBytes', count('mem_free'));
  assign('memAllocBytes', count('mem_alloc'));
  assign('fsTotalBytes', count('fs_total'));
  assign('fsFreeBytes', count('fs_free'));
  return info;
}

export interface RemoteEntry {
  name: string;
  isDirectory: boolean;
  sizeBytes: number;
}

/** mpremote formats each entry as `{:12} {name}{/}`, after an `ls :path` echo. */
export function parseLs(stdout: string): RemoteEntry[] {
  const entries: RemoteEntry[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^\s*(\d+) (.+)$/.exec(line);
    if (match?.[1] === undefined || match[2] === undefined) continue;
    const isDirectory = match[2].endsWith('/');
    entries.push({
      name: isDirectory ? match[2].slice(0, -1) : match[2],
      isDirectory,
      sizeBytes: Number(match[1]),
    });
  }
  return entries;
}

/** Files mpremote skipped because the board already holds the same hash. */
export function parseUpToDate(stdout: string): string[] {
  return [...stdout.matchAll(/^Up to date: (.+?)\r?$/gm)].flatMap((m) => (m[1] ? [m[1]] : []));
}

export interface HostPort {
  device: string;
  vendorId: string;
  productId: string;
}

/**
 * Parses `connect list`, keeping devices with a USB identity.
 *
 * Verified: `{device} {serial} {vid}:{pid} {manufacturer} {product}`. The serial
 * can be empty or the word `None`, and `0000:0000` marks a port with no USB
 * device behind it, such as the virtual ports Windows creates for Bluetooth.
 */
export function parseDevs(stdout: string): HostPort[] {
  const ports: HostPort[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^(\S+) .*?\b([0-9a-f]{4}):([0-9a-f]{4}) /.exec(line);
    if (!match?.[1] || !match[2] || !match[3]) continue;
    if (match[2] === '0000' && match[3] === '0000') continue;
    ports.push({ device: match[1], vendorId: match[2], productId: match[3] });
  }
  return ports;
}

export interface PythonException {
  type: string;
  message: string;
  diagnostics: Diagnostic[];
}

const TRACEBACK_HEAD = 'Traceback (most recent call last):';
const FRAME = /^\s+File "(.+?)", line (\d+)(?:, in (.+))?$/;
const EXCEPTION = /^([A-Za-z_][\w.]*)(?::\s?(.*))?$/;

/**
 * Finds the traceback a script died with.
 *
 * The board reports the raw-REPL buffer as `<stdin>`, so `stdinFile` puts the
 * caller's own file name back. The last frame is where it was raised: MicroPython
 * prints outermost first, like CPython [R]. The final traceback is taken because
 * a script may print one it caught and then fail for a different reason.
 */
export function parseTraceback(stdout: string, stdinFile?: string): PythonException | undefined {
  const lines = stdout.split(/\r?\n/);
  const head = lines.lastIndexOf(TRACEBACK_HEAD);
  if (head < 0) return undefined;

  const rename = (file: string) => (file === '<stdin>' && stdinFile ? stdinFile : file);
  const frames: Array<{ file: string; line: number; scope?: string }> = [];
  let cursor = head + 1;
  for (; cursor < lines.length; cursor += 1) {
    const frame = FRAME.exec(lines[cursor] ?? '');
    if (!frame?.[1] || !frame[2]) break;
    frames.push({
      file: rename(frame[1]),
      line: Number(frame[2]),
      ...(frame[3] ? { scope: frame[3] } : {}),
    });
  }

  const raw = lines[cursor]?.trim() ?? '';
  const parsed = EXCEPTION.exec(raw);
  const type = parsed?.[1] ?? 'Exception';
  const message = parsed ? (parsed[2]?.trim() ?? '') : raw;
  const raisedAt = frames[frames.length - 1];

  const diagnostic: Diagnostic = {
    severity: 'error',
    message: message.length > 0 ? `${type}: ${message}` : type,
    code: type,
  };
  if (raisedAt) {
    diagnostic.file = raisedAt.file;
    diagnostic.line = raisedAt.line;
  }
  const callers = frames.slice(0, -1).reverse();
  if (callers.length > 0) {
    diagnostic.context = callers.map((f) => ({
      file: f.file,
      line: f.line,
      message: f.scope ? `called from ${f.scope}` : 'called from here',
    }));
  }
  return { type, message, diagnostics: [diagnostic] };
}

/** Keeps the end of a stream: the last output is what explains a stalled script. */
export class OutputTail {
  private text = '';
  private dropped = false;

  constructor(private readonly maxChars: number) {}

  push(line: string): void {
    this.text += `${line}\n`;
    if (this.text.length > this.maxChars) {
      this.text = this.text.slice(this.text.length - this.maxChars);
      this.dropped = true;
    }
  }

  get truncated(): boolean {
    return this.dropped;
  }

  toString(): string {
    return this.text;
  }
}
