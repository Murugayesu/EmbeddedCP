/**
 * Turns serial sessions into telemetry channels without disturbing them.
 *
 * The hub attaches a tap to a session instead of calling read(), because read()
 * consumes the session's event log and would steal events from serial_read.
 * Every sample is stamped with the host clock at line arrival, which is the
 * only time a board that has no clock of its own can be given.
 *
 * Reading has no side effects, so a dashboard and a tool can each hold their own
 * cursor on the same session. Only the long-poll tool read counts as caller
 * activity, because that is the one that keeps a graph alive.
 */

import { isDeepStrictEqual } from 'node:util';
import { EmbeddedError } from '../errors.js';
import type { Logger } from '../logging.js';
import type { SerialSessionManager } from '../serial/manager.js';
import { MAX_WAIT_MS } from '../serial/session.js';
import type { SessionEvent, SessionState, SessionTapHandle } from '../serial/types.js';
import { estimateRateHz } from './csv.js';
import { downsample } from './downsample.js';
import { BoundedLineSplitter } from './line-splitter.js';
import { MAX_CHANNELS, TelemetryLineParser, validateTelemetryOptions } from './parser.js';
import type { RecordSlice } from './record-buffer.js';
import { DEFAULT_RECORD_CAPACITY, RecordBuffer } from './record-buffer.js';
import type {
  ParsedLine,
  TelemetryOptions,
  TelemetryParserKind,
  TelemetryReadResult,
  TelemetrySample,
  TelemetrySource,
  TelemetryStatus,
  TelemetryUpdate,
  TelemetryWaitOptions,
} from './types.js';

export type TelemetrySessions = Pick<SerialSessionManager, 'tap' | 'list' | 'touch'>;

export interface TelemetryHubDeps {
  sessions: TelemetrySessions;
  logger: Logger;
  capacity?: number;
  now?: () => number;
}

const DEFAULT_WAIT_WINDOW = 1000;
const MIN_DOWNSAMPLE_TARGET = 2;
/** Room for a result's scalar fields and the envelope the registrar wraps it in. */
const ENVELOPE_CHARS = 256;
/** `,"units":` around the map. */
const UNITS_KEY_CHARS = 10;

type Subscriber = (update: TelemetryUpdate) => void;

interface Shared {
  logger: Logger;
  capacity: number;
  onRetired(sessionId: string, pipeline: Pipeline): void;
}

class Pipeline {
  readonly records: RecordBuffer;
  readonly channels = new Set<string>();
  readonly subscribers = new Set<Subscriber>();
  readonly waiters = new Set<() => void>();
  handle!: SessionTapHandle;
  running = false;
  started = false;
  logLines = 0;
  options: TelemetryOptions = {};
  parser = new TelemetryLineParser();
  private splitter = new BoundedLineSplitter();
  private lastT = 0;
  private capWarned = false;
  private unitWarned = false;
  private readonly unitOf = new Map<string, string>();

  constructor(
    readonly sessionId: string,
    private readonly shared: Shared,
  ) {
    this.records = new RecordBuffer(shared.capacity);
  }

  get kind(): TelemetryParserKind {
    return this.parser.parser ?? 'csv';
  }

  state(): SessionState {
    return this.handle.info().state;
  }

  begin(options: TelemetryOptions): void {
    this.options = options;
    this.parser = new TelemetryLineParser(options);
    this.splitter = new BoundedLineSplitter();
    // A sketch prints its header once in setup(), usually before telemetry starts,
    // and a start in the middle of a line would otherwise parse that line's tail
    // as a sample. The output is discarded because retained bytes carry no
    // arrival time, and samples must carry the host's. That includes a line the
    // parser is still holding, which would otherwise surface on the next match.
    for (const line of this.splitter.push(this.handle.buffered())) this.parser.feed(line, 0);
    this.parser.discardHeld();
    this.started = true;
    this.running = true;
  }

  halt(): void {
    this.running = false;
    this.wake();
  }

  onData(chunk: Buffer, at: number): void {
    if (!this.running) return;
    const batch: TelemetrySample[] = [];
    const lines: string[] = [];
    for (const line of this.splitter.push(chunk)) {
      for (const parsed of this.parser.feed(line, at)) this.apply(parsed, batch, lines);
    }
    if (batch.length === 0 && lines.length === 0) return;
    this.wake();
    this.notify(this.update(batch, lines, this.state()));
  }

  get units(): Record<string, string> | undefined {
    // Not a spread or assignment: a channel named `__proto__` must stay an own property.
    return this.unitOf.size === 0 ? undefined : Object.fromEntries(this.unitOf);
  }

  private update(
    samples: TelemetrySample[],
    lines: string[],
    state: SessionState,
  ): TelemetryUpdate {
    const update: TelemetryUpdate = {
      sessionId: this.sessionId,
      cursor: this.records.cursor,
      channels: [...this.channels],
      samples,
      lines,
      parser: this.kind,
      state,
    };
    const units = this.units;
    if (units) update.units = units;
    return update;
  }

  onEvent(event: SessionEvent, state: SessionState): void {
    if (event.type === 'resumed') {
      // The sketch may have changed behind the suspend, and a fragment from before
      // it cannot join what follows. Nor can a unit outlive the sketch that printed it.
      this.parser.reset();
      this.splitter.reset();
      this.unitOf.clear();
    }
    this.wake();
    this.notify(this.update([], [], state));
  }

  onRetired(): void {
    this.running = false;
    this.shared.onRetired(this.sessionId, this);
    this.wake();
    this.subscribers.clear();
  }

  wake(): void {
    for (const waiter of [...this.waiters]) waiter();
  }

  waitForChange(ms: number): Promise<boolean> {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (changed: boolean) => {
        if (settled) return;
        settled = true;
        this.waiters.delete(wake);
        clearTimeout(timer);
        resolve(changed);
      };
      const wake = () => finish(true);
      const timer = setTimeout(() => finish(false), ms);
      this.waiters.add(wake);
    });
  }

  private apply(parsed: ParsedLine, batch: TelemetrySample[], lines: string[]): void {
    if (parsed.kind === 'log') {
      this.records.pushLine(parsed.line);
      this.logLines++;
      lines.push(parsed.line);
      return;
    }
    const values = this.admit(parsed.values);
    if (!values) return;
    // The host clock can step backwards, and a chart axis needs sorted x.
    this.lastT = Math.max(this.lastT, parsed.t);
    const sample: TelemetrySample = { t: this.lastT, values };
    this.records.pushSample(sample);
    batch.push(sample);
    this.recordUnits(parsed.units, values);
  }

  // A rejected channel is absent from `values` and so records no unit.
  private recordUnits(
    units: Record<string, string> | undefined,
    values: Record<string, number | null>,
  ): void {
    if (!units) return;
    for (const [name, unit] of Object.entries(units)) {
      if (!Object.hasOwn(values, name)) continue;
      const previous = this.unitOf.get(name);
      // Auto-ranging firmware prints "950 ms" and then "1.2 s". Values are not
      // converted, so the latest unit wins and the mix is flagged once.
      if (previous !== undefined && previous !== unit && !this.unitWarned) {
        this.unitWarned = true;
        this.shared.logger.warn('a telemetry channel changed unit; values are not converted', {
          sessionId: this.sessionId,
          channel: name,
          from: previous,
          to: unit,
        });
      }
      this.unitOf.set(name, unit);
    }
  }

  /**
   * A board printing an ever-changing label would otherwise grow the channel set,
   * and with it every sample, without bound.
   */
  private admit(
    incoming: Record<string, number | null>,
  ): Record<string, number | null> | undefined {
    const kept: Array<[string, number | null]> = [];
    const fresh: string[] = [];
    for (const [name, value] of Object.entries(incoming)) {
      if (!this.channels.has(name)) {
        if (this.channels.size + fresh.length >= MAX_CHANNELS) {
          this.warnCapped();
          continue;
        }
        fresh.push(name);
      }
      kept.push([name, value]);
    }
    if (kept.length === 0) return undefined;
    for (const name of fresh) this.channels.add(name);
    // Not plain assignment: a channel named `__proto__` must stay an own property.
    return Object.fromEntries(kept);
  }

  private warnCapped(): void {
    if (this.capWarned) return;
    this.capWarned = true;
    this.shared.logger.warn('telemetry channel limit reached; further new names are ignored', {
      sessionId: this.sessionId,
      limit: MAX_CHANNELS,
    });
  }

  private notify(update: TelemetryUpdate): void {
    for (const subscriber of [...this.subscribers]) {
      try {
        subscriber(update);
      } catch (err) {
        this.shared.logger.warn('a telemetry subscriber threw', {
          sessionId: this.sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }
}

export class TelemetryHub implements TelemetrySource {
  private readonly pipelines = new Map<string, Pipeline>();
  private readonly sessions: TelemetrySessions;
  private readonly now: () => number;
  private readonly shared: Shared;

  constructor(deps: TelemetryHubDeps) {
    this.sessions = deps.sessions;
    this.now = deps.now ?? Date.now;
    this.shared = {
      logger: deps.logger,
      capacity: deps.capacity ?? DEFAULT_RECORD_CAPACITY,
      onRetired: (id, pipeline) => {
        if (this.pipelines.get(id) === pipeline) this.pipelines.delete(id);
      },
    };
  }

  start(sessionId: string, options: TelemetryOptions = {}): TelemetryStatus {
    validateTelemetryOptions(options);
    const pipeline = this.ensure(sessionId);
    const normalized = JSON.parse(JSON.stringify(options)) as TelemetryOptions;
    if (pipeline.running && isDeepStrictEqual(pipeline.options, normalized)) {
      return this.statusOf(pipeline);
    }
    pipeline.begin(normalized);
    return this.statusOf(pipeline);
  }

  stop(sessionId: string): TelemetryStatus {
    const pipeline = this.pipelines.get(sessionId);
    if (!pipeline) {
      this.requireKnown(sessionId);
      return this.idleStatus(sessionId);
    }
    pipeline.halt();
    return this.statusOf(pipeline);
  }

  status(sessionId: string): TelemetryStatus {
    const pipeline = this.pipelines.get(sessionId);
    if (pipeline) return this.statusOf(pipeline);
    this.requireKnown(sessionId);
    return this.idleStatus(sessionId);
  }

  list(): TelemetryStatus[] {
    return [...this.pipelines.values()].map((p) => this.statusOf(p));
  }

  read(sessionId: string, sinceCursor?: number, max?: number): TelemetryReadResult {
    const pipeline = this.pipelines.get(sessionId);
    if (!pipeline) {
      const info = this.requireKnown(sessionId);
      return {
        sessionId,
        cursor: 0,
        channels: [],
        samples: [],
        dropped: 0,
        parser: 'csv',
        state: info.state,
      };
    }
    const slice = pipeline.records.read(sinceCursor, max);
    return this.build(pipeline, slice, slice.samples, slice.cursor, slice.lines);
  }

  subscribe(sessionId: string, cb: (update: TelemetryUpdate) => void): () => void {
    const pipeline = this.ensure(sessionId);
    pipeline.subscribers.add(cb);
    return () => {
      pipeline.subscribers.delete(cb);
    };
  }

  async readWait(
    sessionId: string,
    options: TelemetryWaitOptions = {},
  ): Promise<TelemetryReadResult> {
    this.requireKnown(sessionId);
    const pipeline = this.pipelines.get(sessionId);
    if (!pipeline?.started) throw notStarted(sessionId);
    pipeline.handle.touch();

    const downsampling = options.downsampleTo !== undefined;
    const window = Math.max(
      1,
      options.maxSamples ?? (downsampling ? pipeline.records.capacity : DEFAULT_WAIT_WINDOW),
    );
    const waitMs = Math.min(Math.max(options.waitMs ?? 0, 0), MAX_WAIT_MS);
    const deadline = this.now() + waitMs;

    let slice = pipeline.records.read(options.sinceSample, window);
    while (
      slice.samples.length === 0 &&
      slice.lines.length === 0 &&
      slice.dropped === 0 &&
      pipeline.running &&
      pipeline.state() === 'open'
    ) {
      const remaining = deadline - this.now();
      if (remaining <= 0) break;
      const changed = await pipeline.waitForChange(remaining);
      slice = pipeline.records.read(options.sinceSample, window);
      if (!changed) break;
    }

    const budget = recordBudget(pipeline, options.maxChars);
    if (options.downsampleTo !== undefined) {
      return this.downsampled(pipeline, slice, options.downsampleTo, budget);
    }
    return this.paged(pipeline, slice, budget);
  }

  touch(sessionId: string): void {
    this.sessions.touch(sessionId);
  }

  retained(
    sessionId: string,
    sinceSample?: number,
  ): {
    samples: TelemetrySample[];
    channels: string[];
    cursor: number;
    dropped: number;
    units?: Record<string, string>;
  } {
    const pipeline = this.pipelines.get(sessionId);
    if (!pipeline) {
      this.requireKnown(sessionId);
      throw notStarted(sessionId);
    }
    const slice = pipeline.records.read(sinceSample, pipeline.records.capacity);
    const result: ReturnType<TelemetryHub['retained']> = {
      samples: slice.samples,
      channels: [...pipeline.channels],
      cursor: slice.cursor,
      dropped: slice.dropped,
    };
    const units = pipeline.units;
    if (units) result.units = units;
    return result;
  }

  private paged(
    pipeline: Pipeline,
    slice: RecordSlice,
    maxChars: number | undefined,
  ): TelemetryReadResult {
    if (maxChars === undefined) {
      return this.build(pipeline, slice, slice.samples, slice.cursor, slice.lines);
    }
    const samples: TelemetrySample[] = [];
    const lines: string[] = [];
    let used = 0;
    let cursor = slice.from;
    while (cursor < slice.cursor) {
      const record = pipeline.records.at(cursor);
      if (!record) break;
      const cost =
        record.kind === 'sample'
          ? JSON.stringify(record.sample).length + 1
          : record.line.length + 1;
      // A poll that returned nothing could never advance past an oversized record.
      if (cursor > slice.from && used + cost > maxChars) break;
      used += cost;
      if (record.kind === 'sample') samples.push(record.sample);
      else lines.push(record.line);
      cursor++;
    }
    return this.build(pipeline, slice, samples, cursor, lines);
  }

  private downsampled(
    pipeline: Pipeline,
    slice: RecordSlice,
    target: number,
    maxChars: number | undefined,
  ): TelemetryReadResult {
    let points = downsample(slice.samples, target);
    let size = serializedSize(points);
    if (maxChars !== undefined && size > maxChars) {
      const scaled = Math.max(MIN_DOWNSAMPLE_TARGET, Math.floor((target * maxChars) / size));
      points = downsample(slice.samples, scaled);
      size = serializedSize(points);
    }
    const all = slice.lines;
    let lines = all;
    if (maxChars !== undefined) {
      let remaining = maxChars - size;
      const newest: string[] = [];
      for (let i = all.length - 1; i >= 0; i--) {
        const line = all[i];
        if (line === undefined || line.length + 1 > remaining) break;
        remaining -= line.length + 1;
        newest.push(line);
      }
      lines = newest.reverse();
    }
    return this.build(pipeline, slice, points, slice.cursor, lines);
  }

  private build(
    pipeline: Pipeline,
    slice: RecordSlice,
    samples: TelemetrySample[],
    cursor: number,
    lines: string[],
  ): TelemetryReadResult {
    const result: TelemetryReadResult = {
      sessionId: pipeline.sessionId,
      cursor,
      channels: [...pipeline.channels],
      samples,
      dropped: slice.dropped,
      parser: pipeline.kind,
      state: pipeline.state(),
    };
    const rate = estimateRateHz(pipeline.records);
    if (rate !== undefined) result.sampleRateHz = rate;
    if (lines.length > 0) result.lines = lines;
    const units = pipeline.units;
    if (units) result.units = units;
    return result;
  }

  private statusOf(pipeline: Pipeline): TelemetryStatus {
    const status: TelemetryStatus = {
      sessionId: pipeline.sessionId,
      running: pipeline.running,
      forced: pipeline.parser.forced,
      channels: [...pipeline.channels],
      cursor: pipeline.records.cursor,
      dropped: pipeline.records.evicted,
      logLines: pipeline.logLines,
      capacity: pipeline.records.capacity,
    };
    if (pipeline.parser.parser !== undefined) status.parser = pipeline.parser.parser;
    return status;
  }

  private idleStatus(sessionId: string): TelemetryStatus {
    return {
      sessionId,
      running: false,
      forced: false,
      channels: [],
      cursor: 0,
      dropped: 0,
      logLines: 0,
      capacity: this.shared.capacity,
    };
  }

  private ensure(sessionId: string): Pipeline {
    const existing = this.pipelines.get(sessionId);
    if (existing) return existing;
    const pipeline = new Pipeline(sessionId, this.shared);
    pipeline.handle = this.sessions.tap(sessionId, {
      onData: (chunk, at) => pipeline.onData(chunk, at),
      onEvent: (event, state) => pipeline.onEvent(event, state),
      onRetired: () => pipeline.onRetired(),
    });
    this.pipelines.set(sessionId, pipeline);
    return pipeline;
  }

  private requireKnown(sessionId: string) {
    const sessions = this.sessions.list();
    const found = sessions.find((s) => s.sessionId === sessionId);
    if (found) return found;
    throw new EmbeddedError('SESSION_NOT_FOUND', `There is no serial session ${sessionId}.`, {
      remediation: [
        'Call serial_list to see the sessions that exist.',
        'Open a new one with serial_open.',
      ],
      details: { sessionId, known: sessions.map((s) => s.sessionId) },
    });
  }
}

/** The result also carries fixed fields and the channel list, which the cap has to cover. */
function recordBudget(pipeline: Pipeline, maxChars: number | undefined): number | undefined {
  if (maxChars === undefined) return undefined;
  const units = pipeline.units;
  const envelope =
    ENVELOPE_CHARS +
    JSON.stringify([...pipeline.channels]).length +
    (units ? JSON.stringify(units).length + UNITS_KEY_CHARS : 0);
  return Math.max(1, maxChars - envelope);
}

function serializedSize(samples: readonly TelemetrySample[]): number {
  let size = 0;
  for (const sample of samples) size += JSON.stringify(sample).length + 1;
  return size;
}

function notStarted(sessionId: string): EmbeddedError {
  return new EmbeddedError(
    'TELEMETRY_NOT_STARTED',
    `Telemetry is not running on session ${sessionId}.`,
    {
      remediation: [`Call telemetry_start with sessionId ${sessionId}, then read again.`],
      details: { sessionId },
    },
  );
}
