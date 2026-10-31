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
 * A value may carry a trailing unit ("21.5C", "3.3V", "12.5 ms"), which is kept
 * per channel and not folded into the number. Only units on a fixed whitelist
 * count (see units.ts), so "12345 bytes" or "5 errors" is still a log line. In a
 * space separated line a whitelisted token after a value joins that value instead
 * of being a column of its own. In auto mode the units of a CSV line are part of
 * its shape: "12.5 ms" then "13.1 ms" confirm each other, "12 ms" then "3 V" do
 * not. Once a shape is locked, a line of the same width fits whatever its units.
 *
 * A sketch often prints one reading per line: "temp:21", "hum:40", and round
 * again. No two neighbours match, so repetition alone would never trust it, yet
 * an event log of distinct labels has to stay a log. What separates them is that
 * the sketch cycles, so a run of labelled lines that repeats its own pattern of
 * up to MAX_CYCLE_LINES distinct label sets locks as labelled, and each pass of the
 * cycle becomes one sample holding the values seen in that pass and null for the
 * rest. A two-line pattern needs a third pass, because two lines of an event log
 * can alternate twice by chance. Nothing is held while that is decided, because an
 * event log must not wait behind a test it will never pass: the lines go out as
 * logs, and the passes that proved the cycle also become samples, keeping their
 * arrival time. A line that had already gone out as a log therefore appears twice.
 * Once locked, a label the cycle has not seen joins it, while there is room, so a
 * battery reading printed every so often or a channel added by a re-flash is
 * charted rather than logged for ever.
 *
 * Scanning is by hand with indexOf rather than regex backtracking, so a hostile
 * 4 KiB line costs linear time.
 */

import { EmbeddedError } from '../errors.js';
import { MAX_RECORD_CAPACITY } from './record-buffer.js';
import type { ParsedLine, TelemetryOptions, TelemetryParserKind } from './types.js';
import { isUnit, splitValueToken } from './units.js';

export const MAX_CHANNELS = 64;
export const MAX_NAME_CHARS = 64;

const CONFIRM_LINES = 2;
// Higher than CONFIRM_LINES so one foreign line cannot dislodge a working lock,
// while a re-flashed sketch with a new format is still picked up within a moment.
const RELOCK_LINES = 3;
const MAX_HOLD_LINES = 16;
const MAX_CYCLE_LINES = 8;
// Evidence for a cycle goes stale like a held line does. Twice MAX_HOLD_LINES
// leaves room for two passes of the longest cycle with a text line after each reading.
const CYCLE_WINDOW_LINES = 2 * MAX_HOLD_LINES;
const MAX_RECENT_READINGS = 2 * MAX_CYCLE_LINES;

type Value = number | null;
type Unit = string | undefined;

interface Parsed {
  value: Value;
  unit: Unit;
}

type Reading =
  | { kind: 'csv'; fields: Value[]; units: Unit[] }
  | { kind: 'labelled' | 'json'; names: string[]; values: Value[]; units: Unit[] };

type Shape = { kind: 'csv'; arity: number } | { kind: 'labelled' } | { kind: 'json' };

interface Entry {
  line: string;
  t: number;
  reading: Reading;
  lineNo: number;
}

interface Candidate {
  first: Reading;
  queue: Entry[];
  startedAt: number;
}

/** A locked cycle of labelled lines, and the pass of it now being collected. */
interface Cycle {
  keys: string[];
  names: string[];
  /** The position the next line is expected at. */
  next: number;
  values: Map<string, Value>;
  units: Map<string, string>;
  lastT: number;
}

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

function parseToken(token: string): Parsed | typeof NOT_NUMERIC {
  const split = splitValueToken(token);
  if (split === undefined) return NOT_NUMERIC;
  const { value: text, rest } = split;
  if (rest !== '' && !isUnit(rest)) return NOT_NUMERIC;
  const unit = rest === '' ? undefined : rest;
  const n = Number(text);
  if (Number.isNaN(n)) return { value: null, unit };
  return { value: Number.isFinite(n) ? n : null, unit };
}

/** A field of a comma or tab separated line, where the unit may follow a space. */
function parseField(field: string): Parsed | typeof NOT_NUMERIC {
  const whole = parseToken(field);
  if (whole !== NOT_NUMERIC) return whole;
  const gap = field.indexOf(' ');
  if (gap === -1) return NOT_NUMERIC;
  const value = parseToken(field.slice(0, gap));
  const unit = trimSpaces(field.slice(gap + 1));
  if (value === NOT_NUMERIC || value.unit !== undefined || !isUnit(unit)) return NOT_NUMERIC;
  return { value: value.value, unit };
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

function parseDelimited(fields: string[]): Parsed[] | undefined {
  const parsed: Parsed[] = [];
  for (const field of fields) {
    if (field === '') {
      parsed.push({ value: null, unit: undefined });
      continue;
    }
    const one = parseField(field);
    if (one === NOT_NUMERIC) return undefined;
    parsed.push(one);
  }
  return parsed;
}

function parseSpaced(tokens: string[]): Parsed[] | undefined {
  const parsed: Parsed[] = [];
  for (const token of tokens) {
    if (isUnit(token)) {
      const previous = parsed[parsed.length - 1];
      if (previous === undefined || previous.unit !== undefined) return undefined;
      previous.unit = token;
      continue;
    }
    const one = parseToken(token);
    if (one === NOT_NUMERIC) return undefined;
    parsed.push(one);
  }
  return parsed;
}

function parseCsv(line: string): Reading | undefined {
  const text = trimSpaces(line);
  const fields = splitFields(line);
  if (fields.length === 0) return undefined;
  const delimited = text.includes(',') || text.includes('\t');
  const parsed = delimited ? parseDelimited(fields) : parseSpaced(fields);
  if (parsed === undefined || parsed.length > MAX_CHANNELS) return undefined;
  if (!parsed.some((p) => p.value !== null)) return undefined;
  return {
    kind: 'csv',
    fields: parsed.map((p) => p.value),
    units: parsed.map((p) => p.unit),
  };
}

/**
 * Words split by spaces are a sentence, and a log line of as many words as the
 * stream has columns would otherwise read as a header: "Sensor warm-up complete" on
 * a three-column stream. So only a comma or tab separates a header's names.
 */
function parseHeader(line: string): string[] | undefined {
  if (!line.includes(',') && !line.includes('\t')) return undefined;
  const fields = splitFields(line);
  if (fields.length < 2 || fields.length > MAX_CHANNELS) return undefined;
  if (!fields.every(isValidName) || new Set(fields).size !== fields.length) return undefined;
  return fields;
}

function skipSpaces(line: string, from: number): number {
  let at = from;
  while (at < line.length && line.charCodeAt(at) === 32) at++;
  return at;
}

/**
 * Returns where a whitelisted unit token following `from` ends, or `from` when
 * none does. Only spaces are skipped, never a comma, so "a:1, V:2" is not a unit.
 * A token with a `:` or `=` after it is the next label, which is how
 * "V = 3.3 A = 0.5" keeps both of its channels.
 */
function unitAfter(line: string, from: number): number {
  const start = skipSpaces(line, from);
  let end = start;
  while (end < line.length && !isSeparator(line.charCodeAt(end))) end++;
  if (end === start || !isUnit(line.slice(start, end))) return from;
  const next = line.charAt(skipSpaces(line, end));
  return next === ':' || next === '=' ? from : end;
}

function parseLabelled(line: string): Reading | undefined {
  const n = line.length;
  const names: string[] = [];
  const values: Value[] = [];
  const units: Unit[] = [];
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

    const parsed = parseToken(line.slice(start, end));
    if (parsed === NOT_NUMERIC) return undefined;
    if (parsed.unit === undefined) {
      const unitEnd = unitAfter(line, end);
      if (unitEnd !== end) {
        parsed.unit = line.slice(skipSpaces(line, end), unitEnd);
        end = unitEnd;
      }
    }
    if (parsed.value !== null) finite = true;
    seen.add(label);
    names.push(label);
    values.push(parsed.value);
    units.push(parsed.unit);
    i = end;
  }
  return finite ? { kind: 'labelled', names, values, units } : undefined;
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
  const units: Unit[] = [];
  let finite = false;
  for (const [key, raw] of Object.entries(parsed)) {
    if (key.length === 0 || key.length > MAX_NAME_CHARS || hasControlChar(key)) continue;
    if (names.length >= MAX_CHANNELS) break;
    if (raw === null) {
      names.push(key);
      values.push(null);
      units.push(undefined);
    } else if (typeof raw === 'number') {
      const value = Number.isFinite(raw) ? raw : null;
      if (value !== null) finite = true;
      names.push(key);
      values.push(value);
      units.push(undefined);
    }
  }
  return finite ? { kind: 'json', names, values, units } : undefined;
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
    return (
      reading.kind === 'csv' &&
      first.fields.length === reading.fields.length &&
      first.units.every((unit, i) => unit === reading.units[i])
    );
  }
  if (reading.kind !== first.kind || !('names' in reading)) return false;
  if (first.kind === 'json') return true;
  // Banner lines such as "Free heap: 1" and "Chip rev: 3" must not confirm each other.
  const names = new Set(first.names);
  return reading.names.length === names.size && reading.names.every((name) => names.has(name));
}

/** Which labels a line carries, whatever order it prints them in. */
function labelsKey(reading: Reading): string {
  return reading.kind === 'labelled' ? [...reading.names].sort().join('\0') : '';
}

/** Passes a pattern must show to be believed. */
function passesFor(period: number): number {
  return period === 2 ? 3 : 2;
}

/** The shortest period of distinct keys that the tail of `keys` has just repeated. */
function repeatedPeriod(keys: readonly string[]): number | undefined {
  for (let period = 2; period <= MAX_CYCLE_LINES; period++) {
    const start = keys.length - passesFor(period) * period;
    if (start < 0) continue;
    const pass = keys.slice(-period);
    // A repeated key is not a pattern. One key on its own reaches here when held
    // lines expire, and a cycle of it would keep only every other reading.
    if (new Set(pass).size !== pass.length) continue;
    if (keys.slice(start).every((key, i) => key === pass[i % period])) return period;
  }
  return undefined;
}

function collect(cycle: Cycle, reading: Reading, t: number): void {
  if (reading.kind !== 'labelled') return;
  reading.names.forEach((name, i) => {
    cycle.values.set(name, reading.values[i] ?? null);
    const unit = reading.units[i];
    if (unit !== undefined) cycle.units.set(name, unit);
  });
  cycle.lastT = t;
}

/** Empties the pass being collected into a sample, or into nothing if it is empty. */
function flushPass(cycle: Cycle): ParsedLine[] {
  const { names, units, values, lastT } = cycle;
  cycle.next = 0;
  if (values.size === 0) return [];
  const sample: Extract<ParsedLine, { kind: 'sample' }> = {
    kind: 'sample',
    t: lastT,
    values: Object.fromEntries(names.map((name) => [name, values.get(name) ?? null])),
  };
  // Not plain assignment: a channel named `__proto__` must stay an own property.
  if (units.size > 0) sample.units = Object.fromEntries(units);
  cycle.values = new Map();
  cycle.units = new Map();
  return [sample];
}

function logOf(entry: { line: string; t: number }): ParsedLine {
  return { kind: 'log', t: entry.t, line: entry.line };
}

export class TelemetryLineParser {
  private readonly options: TelemetryOptions;
  private readonly explicitNames: string[] | undefined;
  private active: Shape | undefined;
  private candidate: Candidate | undefined;
  private cycle: Cycle | undefined;
  /** Recent labelled lines that fit nothing yet, as evidence of a cycle. */
  private recent: Entry[] = [];
  private header: string[] | undefined;
  private headerNames: string[] | undefined;
  private csvRowsSeen = false;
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

    // Only before the first row: once a stream is running, a line shaped like a header
    // is a log line, or it would rename every channel. A sketch prints its header in
    // setup(), and a new one after a re-flash arrives through reset().
    const headerApplies =
      reading.kind === 'csv' && !this.csvRowsSeen && header?.length === reading.fields.length;
    if (forcedKind !== undefined) {
      if (headerApplies) this.adoptHeader(header);
      return [this.sample(reading, t)];
    }

    // Confirms at once: a header directly above data is far stronger evidence
    // than repetition, and it is how a board that reset and reprinted is renamed.
    if (headerApplies) {
      const out = [...this.leaveCycle(), ...this.demoteCandidate()];
      this.recent = [];
      this.lock(shapeOf(reading));
      this.adoptHeader(header);
      out.push(this.sample(reading, t));
      return out;
    }

    if (this.cycle && this.fitsCycle(this.cycle, reading)) {
      return this.feedCycle(this.cycle, reading, t);
    }
    if (!this.cycle && this.active && sameShape(this.active, shapeOf(reading))) {
      const out = this.demoteCandidate();
      this.recent = [];
      out.push(this.sample(reading, t));
      return out;
    }
    return this.holdReading({ line, t, reading, lineNo: this.lineNo });
  }

  /**
   * Forgets held readings but keeps what was learned about the shape. That
   * includes a part-collected pass and the evidence for a cycle, either of which
   * would otherwise turn lines that are only being learned from into samples.
   */
  discardHeld(): void {
    this.candidate = undefined;
    this.recent = [];
    if (this.cycle) {
      this.cycle.values = new Map();
      this.cycle.units = new Map();
    }
  }

  reset(): void {
    this.active = undefined;
    this.candidate = undefined;
    this.cycle = undefined;
    this.recent = [];
    this.header = undefined;
    this.headerNames = undefined;
    this.csvRowsSeen = false;
    this.lineNo = 0;
  }

  private holdReading(entry: Entry): ParsedLine[] {
    const cycled = this.confirmCycle(entry);
    if (cycled) return cycled;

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
    const out = this.leaveCycle();
    this.recent = [];
    this.lock(shapeOf(candidate.first));
    out.push(...candidate.queue.map((entry) => this.sample(entry.reading, entry.t)));
    return out;
  }

  /** Locks a cycle if this line has just repeated one, and returns what that emits. */
  private confirmCycle(entry: Entry): ParsedLine[] | undefined {
    if (entry.reading.kind !== 'labelled') {
      this.recent = [];
      return undefined;
    }
    this.recent.push(entry);
    this.recent = this.recent
      .filter((e) => this.lineNo - e.lineNo < CYCLE_WINDOW_LINES)
      .slice(-MAX_RECENT_READINGS);
    const period = repeatedPeriod(this.recent.map((e) => labelsKey(e.reading)));
    if (period === undefined) return undefined;

    const proof = this.recent.slice(-passesFor(period) * period);
    const first = proof.slice(0, period);
    // Every line before the held one has already gone out as a log.
    const out = [
      ...this.leaveCycle(),
      ...(this.candidate?.queue ?? []).filter((e) => !proof.includes(e)).map(logOf),
    ];
    this.candidate = undefined;
    this.recent = [];
    this.lock({ kind: 'labelled' });
    const names = [
      ...new Set(first.flatMap((e) => (e.reading.kind === 'labelled' ? e.reading.names : []))),
    ];
    const cycle: Cycle = {
      keys: first.map((e) => labelsKey(e.reading)),
      names,
      next: 0,
      values: new Map(),
      units: new Map(),
      lastT: entry.t,
    };
    this.cycle = cycle;
    for (let at = 0; at < proof.length; at += period) {
      for (const line of proof.slice(at, at + period)) collect(cycle, line.reading, line.t);
      out.push(...flushPass(cycle));
    }
    return out;
  }

  /** Whether a line belongs to the cycle, adding its label set if there is room for it. */
  private fitsCycle(cycle: Cycle, reading: Reading): boolean {
    if (reading.kind !== 'labelled') return false;
    const key = labelsKey(reading);
    if (cycle.keys.includes(key)) return true;
    if (cycle.keys.length >= MAX_CYCLE_LINES) return false;
    // Placed where it arrived, so the next line is still the one expected next.
    cycle.keys.splice(cycle.next, 0, key);
    for (const name of reading.names) if (!cycle.names.includes(name)) cycle.names.push(name);
    return true;
  }

  private feedCycle(cycle: Cycle, reading: Reading, t: number): ParsedLine[] {
    const out = this.demoteCandidate();
    this.recent = [];
    const key = labelsKey(reading);
    // Ahead in this pass means a line went missing, which is what the nulls are
    // for. Behind means a new pass began before this one finished.
    let slot = cycle.keys.indexOf(key, cycle.next);
    if (slot === -1) {
      out.push(...flushPass(cycle));
      slot = cycle.keys.indexOf(key);
    }
    collect(cycle, reading, t);
    cycle.next = slot + 1;
    if (cycle.next === cycle.keys.length) out.push(...flushPass(cycle));
    return out;
  }

  /** Stops following a cycle, keeping whatever its unfinished pass collected. */
  private leaveCycle(): ParsedLine[] {
    const out = this.cycle ? flushPass(this.cycle) : [];
    this.cycle = undefined;
    return out;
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
    if (reading.kind === 'csv') this.csvRowsSeen = true;
    const names =
      reading.kind === 'csv'
        ? reading.fields.map(
            (_, i) => (this.explicitNames ?? this.headerNames ?? [])[i] ?? `ch${i}`,
          )
        : reading.names;
    const values = Object.fromEntries(
      names.map((name, i) => {
        const value = reading.kind === 'csv' ? reading.fields[i] : reading.values[i];
        return [name, value ?? null] as const;
      }),
    );
    const units = Object.fromEntries(
      names.flatMap((name, i) => {
        const unit = reading.units[i];
        return unit === undefined ? [] : [[name, unit] as const];
      }),
    );
    // Not plain assignment: a channel named `__proto__` must stay an own property.
    return Object.keys(units).length > 0
      ? { kind: 'sample', t, values, units }
      : { kind: 'sample', t, values };
  }
}

export function validateTelemetryOptions(options: TelemetryOptions): void {
  const fail = (message: string, remediation: string): never => {
    throw new EmbeddedError('INVALID_ARGUMENT', message, { remediation: [remediation] });
  };

  const { capacity } = options;
  if (
    capacity !== undefined &&
    (!Number.isInteger(capacity) || capacity < 1 || capacity > MAX_RECORD_CAPACITY)
  ) {
    fail(
      `capacity is ${capacity}; it must be a whole number from 1 to ${MAX_RECORD_CAPACITY}.`,
      `Pass a capacity of at most ${MAX_RECORD_CAPACITY} records, or omit it for the default.`,
    );
  }

  const names = options.channelNames;
  if (names === undefined) return;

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
