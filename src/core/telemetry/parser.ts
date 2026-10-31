/**
 * Turns the lines a board prints into telemetry samples.
 *
 * Sketches print whatever their author liked, and a boot banner or a stray
 * "Free heap: 12345" looks numeric enough to fool a lenient parser. So the
 * shape rules here are strict (a line that does not fit entirely is a log line,
 * never an error), and in auto mode a shape is only trusted after it repeats.
 * Only readings are held while that is decided. Plain text is emitted at once,
 * so a boot message is never delayed behind a stray number. The cost is that a
 * held line, once confirmed as a sample or demoted to a log, lands after any
 * plain lines that arrived while it was held: arrival order is exact except for
 * held lines, which keep their original arrival time. A candidate expires after
 * MAX_HOLD_LINES lines of any kind, so a stray number cannot hide for long.
 *
 * Scanning is by hand with indexOf rather than regex backtracking, so a hostile
 * 4 KiB line costs linear time.
 */

import { EmbeddedError } from '../errors.js';
import type { ParsedLine, TelemetryOptions, TelemetryParserKind } from './types.js';

export const MAX_CHANNELS = 64;
export const MAX_NAME_CHARS = 64;

const CONFIRM_LINES = 2;
// Higher than CONFIRM_LINES so one foreign line cannot dislodge a working lock,
// while a re-flashed sketch with a new format is still picked up within a moment.
const RELOCK_LINES = 3;
const MAX_HOLD_LINES = 16;

type Value = number | null;

type Reading =
  | { kind: 'csv'; fields: Value[] }
  | { kind: 'labelled' | 'json'; names: string[]; values: Value[] };

type Shape = { kind: 'csv'; arity: number } | { kind: 'labelled' } | { kind: 'json' };

interface Entry {
  line: string;
  t: number;
  reading: Reading;
}

interface Candidate {
  first: Reading;
  queue: Entry[];
  startedAt: number;
}

// Written without an ambiguous `\d+\.?\d*` so a long digit run cannot backtrack.
const NUMBER_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
// [R] Arduino's Serial.print(float) prints these for non-finite values, per its
// Print.cpp. Not yet seen from a real board.
const NULL_TOKENS = new Set(['nan', 'inf', '+inf', '-inf', 'ovf']);
// Must start with a letter so a name cannot begin with = + - @, which a
// spreadsheet would run as a formula once the data is exported.
const NAME_RE = /^[\p{L}_][\p{L}\p{N}_ .%/()[\]#°-]*$/u;
const NOT_NUMERIC = Symbol('not-numeric');

function hasControlChar(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

function isValidName(name: string): boolean {
  return name.length > 0 && name.length <= MAX_NAME_CHARS && NAME_RE.test(name);
}

function isWhitespace(code: number): boolean {
  return code === 32 || (code >= 9 && code <= 13);
}

function isSeparator(code: number): boolean {
  return isWhitespace(code) || code === 44;
}

function trimSpaces(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && text.charCodeAt(start) === 32) start++;
  while (end > start && text.charCodeAt(end - 1) === 32) end--;
  return text.slice(start, end);
}

function parseToken(token: string): Value | typeof NOT_NUMERIC {
  if (NUMBER_RE.test(token)) {
    const n = Number(token);
    return Number.isFinite(n) ? n : null;
  }
  if (NULL_TOKENS.has(token.toLowerCase())) return null;
  return NOT_NUMERIC;
}

function splitFields(line: string): string[] {
  const text = trimSpaces(line);
  if (text.includes(',') || text.includes('\t')) {
    const fields = text.split(/[,\t]/).map(trimSpaces);
    if (fields[fields.length - 1] === '') fields.pop();
    return fields;
  }
  return text.split(' ').filter((field) => field !== '');
}

function parseCsv(line: string): Reading | undefined {
  const fields = splitFields(line);
  if (fields.length === 0 || fields.length > MAX_CHANNELS) return undefined;
  const values: Value[] = [];
  let finite = false;
  for (const field of fields) {
    if (field === '') {
      values.push(null);
      continue;
    }
    const value = parseToken(field);
    if (value === NOT_NUMERIC) return undefined;
    if (value !== null) finite = true;
    values.push(value);
  }
  return finite ? { kind: 'csv', fields: values } : undefined;
}

function parseHeader(line: string): string[] | undefined {
  const fields = splitFields(line);
  if (fields.length < 2 || fields.length > MAX_CHANNELS) return undefined;
  if (!fields.every(isValidName) || new Set(fields).size !== fields.length) return undefined;
  return fields;
}

function parseLabelled(line: string): Reading | undefined {
  const n = line.length;
  const names: string[] = [];
  const values: Value[] = [];
  const seen = new Set<string>();
  let finite = false;
  let nextColon = line.indexOf(':');
  let nextEquals = line.indexOf('=');
  let i = 0;

  while (i < n) {
    if (isSeparator(line.charCodeAt(i))) {
      i++;
      continue;
    }
    if (nextColon !== -1 && nextColon < i) nextColon = line.indexOf(':', i);
    if (nextEquals !== -1 && nextEquals < i) nextEquals = line.indexOf('=', i);
    const candidates = [nextColon, nextEquals].filter((p) => p !== -1);
    if (candidates.length === 0) return undefined;
    const sep = Math.min(...candidates);

    const label = line.slice(i, sep).trim();
    if (!isValidName(label) || seen.has(label) || names.length >= MAX_CHANNELS) return undefined;

    let start = sep + 1;
    while (start < n && line.charCodeAt(start) === 32) start++;
    let end = start;
    while (end < n && !isSeparator(line.charCodeAt(end))) end++;
    if (end === start) return undefined;

    const value = parseToken(line.slice(start, end));
    if (value === NOT_NUMERIC) return undefined;
    if (value !== null) finite = true;
    seen.add(label);
    names.push(label);
    values.push(value);
    i = end;
  }
  return finite ? { kind: 'labelled', names, values } : undefined;
}

function parseJson(line: string): Reading | undefined {
  const text = line.trim();
  if (!text.startsWith('{') || !text.endsWith('}')) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;

  const names: string[] = [];
  const values: Value[] = [];
  let finite = false;
  for (const [key, raw] of Object.entries(parsed)) {
    if (key.length === 0 || key.length > MAX_NAME_CHARS || hasControlChar(key)) continue;
    if (names.length >= MAX_CHANNELS) break;
    if (raw === null) {
      names.push(key);
      values.push(null);
    } else if (typeof raw === 'number') {
      const value = Number.isFinite(raw) ? raw : null;
      if (value !== null) finite = true;
      names.push(key);
      values.push(value);
    }
  }
  return finite ? { kind: 'json', names, values } : undefined;
}

function readLine(line: string, kind: TelemetryParserKind | undefined): Reading | undefined {
  if (kind === 'json') return parseJson(line);
  if (kind === 'labelled') return parseLabelled(line);
  if (kind === 'csv') return parseCsv(line);
  return parseJson(line) ?? parseLabelled(line) ?? parseCsv(line);
}

function shapeOf(reading: Reading): Shape {
  return reading.kind === 'csv'
    ? { kind: 'csv', arity: reading.fields.length }
    : { kind: reading.kind };
}

function sameShape(a: Shape | undefined, b: Shape): boolean {
  if (a === undefined || a.kind !== b.kind) return false;
  return a.kind !== 'csv' || (b.kind === 'csv' && a.arity === b.arity);
}

function matchesCandidate(first: Reading, reading: Reading): boolean {
  if (first.kind === 'csv') {
    return reading.kind === 'csv' && first.fields.length === reading.fields.length;
  }
  if (reading.kind !== first.kind || !('names' in reading)) return false;
  if (first.kind === 'json') return true;
  // Banner lines such as "Free heap: 1" and "Chip rev: 3" must not confirm each other.
  const names = new Set(first.names);
  return reading.names.length === names.size && reading.names.every((name) => names.has(name));
}

function logOf(entry: { line: string; t: number }): ParsedLine {
  return { kind: 'log', t: entry.t, line: entry.line };
}

export class TelemetryLineParser {
  private readonly options: TelemetryOptions;
  private readonly explicitNames: string[] | undefined;
  private active: Shape | undefined;
  private candidate: Candidate | undefined;
  private header: string[] | undefined;
  private headerNames: string[] | undefined;
  private lineNo = 0;

  constructor(options: TelemetryOptions = {}) {
    this.options = options;
    this.explicitNames =
      options.channelNames && options.channelNames.length > 0
        ? [...options.channelNames]
        : undefined;
  }

  get parser(): TelemetryParserKind | undefined {
    return this.options.parser ?? this.active?.kind;
  }

  get forced(): boolean {
    return this.options.parser !== undefined;
  }

  feed(line: string, t: number): ParsedLine[] {
    if (line.trim() === '') return [];
    this.lineNo++;
    const out = this.process(line, t);
    if (this.candidate && this.lineNo - this.candidate.startedAt >= MAX_HOLD_LINES) {
      out.push(...this.demoteCandidate());
    }
    return out;
  }

  private process(line: string, t: number): ParsedLine[] {
    const forcedKind = this.options.parser;
    const reading = readLine(line, forcedKind);
    const header = this.header;
    this.header = undefined;

    if (reading === undefined) {
      if (forcedKind === undefined || forcedKind === 'csv') this.header = parseHeader(line);
      return [logOf({ line, t })];
    }

    const headerApplies = reading.kind === 'csv' && header?.length === reading.fields.length;
    if (forcedKind !== undefined) {
      if (headerApplies) this.adoptHeader(header);
      return [this.sample(reading, t)];
    }

    // Confirms at once: a header directly above data is far stronger evidence
    // than repetition, and it is how a board that reset and reprinted is renamed.
    if (headerApplies) {
      const out = this.demoteCandidate();
      this.lock(shapeOf(reading));
      this.adoptHeader(header);
      out.push(this.sample(reading, t));
      return out;
    }

    if (this.active && sameShape(this.active, shapeOf(reading))) {
      const out = this.demoteCandidate();
      out.push(this.sample(reading, t));
      return out;
    }
    return this.holdReading({ line, t, reading });
  }

  /** Forgets held readings but keeps what was learned about the shape. */
  discardHeld(): void {
    this.candidate = undefined;
  }

  reset(): void {
    this.active = undefined;
    this.candidate = undefined;
    this.header = undefined;
    this.headerNames = undefined;
    this.lineNo = 0;
  }

  private holdReading(entry: Entry & { reading: Reading }): ParsedLine[] {
    const out: ParsedLine[] = [];
    if (this.candidate && matchesCandidate(this.candidate.first, entry.reading)) {
      this.candidate.queue.push(entry);
    } else {
      out.push(...this.demoteCandidate());
      this.candidate = { first: entry.reading, queue: [entry], startedAt: this.lineNo };
    }

    const { first, queue } = this.candidate;
    const readings = queue.length;
    // An object of numbers is unambiguous, so JSON needs no repetition.
    const needed = this.active ? RELOCK_LINES : first.kind === 'json' ? 1 : CONFIRM_LINES;
    if (readings >= needed) out.push(...this.confirmCandidate());
    return out;
  }

  private demoteCandidate(): ParsedLine[] {
    const queue = this.candidate?.queue ?? [];
    this.candidate = undefined;
    return queue.map(logOf);
  }

  private confirmCandidate(): ParsedLine[] {
    const candidate = this.candidate;
    this.candidate = undefined;
    if (!candidate) return [];
    this.lock(shapeOf(candidate.first));
    return candidate.queue.map((entry) => this.sample(entry.reading, entry.t));
  }

  private lock(shape: Shape): void {
    // Names from an old header would mislabel a stream of a different width.
    if (!sameShape(this.active, shape)) this.headerNames = undefined;
    this.active = shape;
  }

  private adoptHeader(header: string[] | undefined): void {
    if (!this.explicitNames) this.headerNames = header;
  }

  private sample(reading: Reading, t: number): ParsedLine {
    if (reading.kind === 'csv') {
      const names = this.explicitNames ?? this.headerNames ?? [];
      const values = Object.fromEntries(
        reading.fields.map((value, i) => [names[i] ?? `ch${i}`, value] as const),
      );
      return { kind: 'sample', t, values };
    }
    const values = Object.fromEntries(
      reading.names.map((name, i) => [name, reading.values[i] ?? null] as const),
    );
    return { kind: 'sample', t, values };
  }
}

export function validateTelemetryOptions(options: TelemetryOptions): void {
  const names = options.channelNames;
  if (names === undefined) return;

  const fail = (message: string, remediation: string): never => {
    throw new EmbeddedError('INVALID_ARGUMENT', message, { remediation: [remediation] });
  };

  if (names.length > MAX_CHANNELS) {
    fail(
      `channelNames has ${names.length} entries; the limit is ${MAX_CHANNELS}.`,
      `Pass at most ${MAX_CHANNELS} channel names.`,
    );
  }
  const seen = new Set<string>();
  for (const name of names) {
    if (name.length === 0) {
      fail(
        'channelNames contains an empty name.',
        'Give every channel a non-empty name, or omit channelNames.',
      );
    }
    if (name.length > MAX_NAME_CHARS) {
      fail(
        `A channel name is ${name.length} characters; the limit is ${MAX_NAME_CHARS}.`,
        `Shorten each channel name to ${MAX_NAME_CHARS} characters or fewer.`,
      );
    }
    if (hasControlChar(name)) {
      fail(
        'A channel name contains a control character.',
        'Use printable characters only in channel names.',
      );
    }
    if (seen.has(name)) {
      fail(
        `The channel name "${name}" appears more than once.`,
        'Give each channel a different name.',
      );
    }
    seen.add(name);
  }
}
