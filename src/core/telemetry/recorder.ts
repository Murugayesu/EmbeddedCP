/**
 * Streams a telemetry session to a CSV file as records arrive, and writes an
 * HTML report beside it when the recording ends.
 *
 * The hub keeps only its newest few thousand records, so a long run cannot be
 * saved from the buffer afterwards. A recording therefore subscribes once and
 * appends every record itself, independent of that buffer.
 *
 * The file is written only through the handle `createInsideRoots` returned and
 * is never reopened, renamed or read back by path, because a path swapped in
 * mid-run would otherwise redirect writes or put foreign content into a report.
 * So the header is a fixed block overwritten in place as names appear, and the
 * report is accumulated in memory as records arrive instead of read from disk.
 *
 * `TelemetryRecorders` (recorders.ts) owns the set of these. Two failure rules
 * shape the rest. A subscriber's exception is swallowed by the hub, so the
 * recorder catches its own and turns a disk error into a reported state instead
 * of a silent one. And the serial side cannot be slowed down, so rows wait in a
 * bounded queue while the disk catches up, and a full queue counts what it loses
 * instead of growing.
 */

import type { FileHandle } from 'node:fs/promises';
import { renderReport } from '../dashboard/report.js';
import type { ReportData, ReportFacts } from '../dashboard/report-types.js';
import type { Logger } from '../logging.js';
import type { SerialSessionManager } from '../serial/types.js';
import type { TelemetryHub } from './hub.js';
import {
  createUnique,
  HEADER_BYTES,
  lineRow,
  reservedHeader,
  sampleRow,
} from './recording-file.js';
import { ReportAccumulator } from './recording-report.js';
import type { TelemetryParserKind, TelemetryUpdate } from './types.js';

export const DEFAULT_MAX_QUEUE_BYTES = 64 * 1024 * 1024;
const WRITE_BATCH_BYTES = 256 * 1024;

export type RecordingState = 'recording' | 'finishing' | 'finished' | 'failed';

export interface RecordingStatus {
  sessionId: string;
  dir: string;
  csv: string;
  report?: string;
  state: RecordingState;
  /** Records accepted into the file or its queue. */
  rows: number;
  /** Records lost because the queue was full. */
  dropped: number;
  queuedBytes: number;
  /** Why the recording ended early, for example a full disk. */
  error?: string;
  reportError?: string;
  /** Sentences for a person: anything that left the recording incomplete. */
  warnings: string[];
}

export interface RecorderDeps {
  telemetry: Pick<TelemetryHub, 'subscribe' | 'status' | 'touch'>;
  sessions: Pick<SerialSessionManager, 'list'>;
  /** The project roots every file is proved to be inside. */
  roots: readonly string[];
  logger: Logger;
  now?: () => number;
  maxQueueBytes?: number;
  render?: (data: ReportData) => string;
}

function describe(err: unknown): string {
  if (err instanceof Error) {
    const code = (err as NodeJS.ErrnoException).code;
    return code ? `${code}: ${err.message}` : err.message;
  }
  return String(err);
}

export class Recording {
  csv = '';
  private stem = '';
  private handle?: FileHandle;
  private readonly channels: string[] = [];
  private readonly channelSet = new Set<string>();
  private readonly units = new Map<string, string>();
  private readonly facts: Omit<ReportFacts, 'parser'>;
  private readonly maxQueueBytes: number;
  private readonly now: () => number;
  private readonly render: (data: ReportData) => string;
  private readonly unsubscribe: () => void;
  /** Dropped when the report is written: a finished recording stays listed, its samples need not. */
  private report: ReportAccumulator | undefined = new ReportAccumulator();
  private parser: TelemetryParserKind = 'csv';

  private queue: string[] = [];
  private head = 0;
  private queuedBytes = 0;
  private rows = 0;
  private dropped = 0;
  /** Where the next row goes. Tracked here so nothing depends on the OS file position. */
  private offset = HEADER_BYTES;
  private headerDirty = false;
  private headerText?: string;
  private headerOverflow = false;
  private pumping = false;
  private current: Promise<void> = Promise.resolve();
  private handleClosed = false;
  private ended = false;
  private done = false;
  private failure?: string;
  private reportPath?: string;
  private reportError?: string;
  private finishing?: Promise<RecordingStatus>;
  private release: () => void = () => undefined;
  /** Settles when the file exists or the attempt was abandoned, so a finish never races the create. */
  private readonly ready = new Promise<void>((resolve) => {
    this.release = resolve;
  });

  constructor(
    private readonly deps: RecorderDeps,
    readonly sessionId: string,
    readonly dir: string,
    facts: Omit<ReportFacts, 'parser'>,
    seedChannels: readonly string[],
  ) {
    this.facts = facts;
    this.now = deps.now ?? Date.now;
    this.maxQueueBytes = deps.maxQueueBytes ?? DEFAULT_MAX_QUEUE_BYTES;
    this.render = deps.render ?? renderReport;
    for (const name of seedChannels) this.addChannel(name);
    this.unsubscribe = deps.telemetry.subscribe(sessionId, (update) => this.onUpdate(update));
  }

  /**
   * The subscription comes first and the file second, because the opening lines
   * of a boot arrive while the file is still being created. Rows wait in the queue.
   * Resolves once the header is on disk, so the file is valid from the start.
   */
  async attach(file: { handle: FileHandle; path: string; stem: string }): Promise<void> {
    this.handle = file.handle;
    this.csv = file.path;
    this.stem = file.stem;
    this.headerDirty = true;
    this.release();
    this.kick();
    await this.current;
  }

  /** The file could not be created: nothing was recorded, so nothing is left behind. */
  abandon(): void {
    this.ended = true;
    this.done = true;
    this.unsubscribe();
    this.queue = [];
    this.report = undefined;
    this.release();
    void this.closeHandle();
  }

  get recording(): boolean {
    return !this.ended;
  }

  status(): RecordingStatus {
    const state: RecordingState = this.failure
      ? 'failed'
      : this.done
        ? 'finished'
        : this.ended
          ? 'finishing'
          : 'recording';
    const status: RecordingStatus = {
      sessionId: this.sessionId,
      dir: this.dir,
      csv: this.csv,
      state,
      rows: this.rows,
      dropped: this.dropped,
      queuedBytes: this.queuedBytes,
      warnings: this.warnings(),
    };
    if (this.reportPath) status.report = this.reportPath;
    if (this.failure) status.error = this.failure;
    if (this.reportError) status.reportError = this.reportError;
    return status;
  }

  /** Idempotent, so a stop racing a session close yields one report. Never rejects. */
  finish(): Promise<RecordingStatus> {
    this.finishing ??= this.runFinish();
    return this.finishing;
  }

  private warnings(): string[] {
    const out: string[] = [];
    if (this.failure) {
      out.push(
        `The recording stopped early (${this.failure}). The session is still open. ` +
          `${this.csv} holds the records written before that, and may end mid-row.`,
      );
    }
    if (this.dropped > 0) {
      out.push(
        `${this.dropped} record(s) were not recorded because the disk could not keep up with the board.`,
      );
    }
    if (this.headerOverflow) {
      out.push(
        'The channel names did not fit the CSV header, so some columns have no name in the file. ' +
          `Columns after text, in order: ${this.channels.join(', ')}.`,
      );
    }
    if (this.reportError) out.push(this.reportError);
    return out;
  }

  private addChannel(name: string): boolean {
    if (this.channelSet.has(name)) return false;
    this.channelSet.add(name);
    this.channels.push(name);
    return true;
  }

  private onUpdate(update: TelemetryUpdate): void {
    if (!this.ended) this.accept(update);
    // The update that reports a close arrives before the hub drops its subscribers.
    // Checked whatever state this is in: a failed recording still has to finish.
    if (update.state === 'closed' || update.state === 'error') void this.finish();
  }

  /**
   * Incoming data does not count as activity for the idle sweep, so without this
   * an unattended recording is closed ten minutes in, which is the run it exists
   * for. Updates stop when the board does, so a board gone silent is still swept
   * and the recording ends with its report instead of holding the port for ever.
   */
  private keepSessionOpen(): void {
    try {
      this.deps.telemetry.touch(this.sessionId);
    } catch (err) {
      this.deps.logger.debug('a recording could not mark its session as active', {
        sessionId: this.sessionId,
        error: describe(err),
      });
    }
  }

  private accept(update: TelemetryUpdate): void {
    this.keepSessionOpen();
    try {
      this.parser = update.parser;
      // New channels take the next column to the right, so earlier rows stay valid.
      for (const name of update.channels) if (this.addChannel(name)) this.headerDirty = true;
      if (update.units) {
        for (const [k, v] of Object.entries(update.units)) {
          if (this.units.get(k) !== v) this.headerDirty = true;
          this.units.set(k, v);
        }
      }
      // A line carries no time in an update, so it is stamped on arrival. Lines
      // and samples from one USB chunk cannot be ordered exactly among themselves.
      const at = this.now();
      for (const sample of update.samples) {
        if (this.enqueue(sampleRow(sample.t, this.channels, sample.values))) {
          this.report?.addSample(sample.t, sample.values);
        }
      }
      for (const line of update.lines) {
        if (this.enqueue(lineRow(at, line))) this.report?.addLine(line, at);
      }
      this.kick();
    } catch (err) {
      this.fail(err);
    }
  }

  private enqueue(row: string): boolean {
    const bytes = Buffer.byteLength(row);
    if (this.queuedBytes + bytes > this.maxQueueBytes) {
      this.dropped += 1;
      return false;
    }
    this.queue.push(row);
    this.queuedBytes += bytes;
    this.rows += 1;
    return true;
  }

  private kick(): void {
    if (this.pumping || this.failure || !this.handle) return;
    this.pumping = true;
    this.current = this.pump();
  }

  // `pumping` is cleared in the same step as the last queue check, so a row
  // queued between the check and the end of the function cannot be stranded.
  private async pump(): Promise<void> {
    try {
      while (!this.failure && (this.headerDirty || this.head < this.queue.length)) {
        // The header goes through the same ordered loop as the rows, so a name
        // is on disk before any row that uses its column.
        if (this.headerDirty) {
          this.headerDirty = false;
          await this.writeHeader();
          continue;
        }
        const parts: string[] = [];
        let size = 0;
        while (this.head < this.queue.length && size < WRITE_BATCH_BYTES) {
          const row = this.queue[this.head++] ?? '';
          const bytes = Buffer.byteLength(row);
          this.queuedBytes -= bytes;
          size += bytes;
          parts.push(row);
        }
        if (this.head > 1024 && this.head * 2 > this.queue.length) {
          this.queue = this.queue.slice(this.head);
          this.head = 0;
        }
        const data = Buffer.from(parts.join(''), 'utf8');
        await this.writeAt(data, this.offset);
        this.offset += data.length;
      }
    } catch (err) {
      this.fail(err);
    } finally {
      this.pumping = false;
    }
  }

  private async writeHeader(): Promise<void> {
    const { text, named } = reservedHeader(this.channels, Object.fromEntries(this.units));
    // Never lose data over a name: the columns past `named` are recorded, unnamed.
    if (named < this.channels.length) this.headerOverflow = true;
    if (text === this.headerText) return;
    this.headerText = text;
    await this.writeAt(Buffer.from(text, 'utf8'), 0);
  }

  // write() may write less than asked, and the position is explicit so that no
  // platform's handling of the file position after a positional write matters.
  private async writeAt(data: Buffer, position: number): Promise<void> {
    const handle = this.handle;
    if (!handle) return;
    let done = 0;
    while (done < data.length) {
      const { bytesWritten } = await handle.write(data, done, data.length - done, position + done);
      if (bytesWritten === 0) throw new Error('a write made no progress');
      done += bytesWritten;
    }
  }

  private fail(err: unknown): void {
    if (this.failure) return;
    this.failure = describe(err);
    this.ended = true;
    // Still subscribed: the session ending is what finishes a failed recording.
    this.queue = [];
    this.head = 0;
    this.queuedBytes = 0;
    this.report = undefined;
    this.deps.logger.warn('a telemetry recording failed; the session keeps running', {
      sessionId: this.sessionId,
      csv: this.csv,
      error: this.failure,
    });
    void this.closeHandle();
  }

  private async closeHandle(): Promise<void> {
    if (this.handleClosed) return;
    this.handleClosed = true;
    await this.handle?.close().catch((err: unknown) => {
      if (!this.failure) this.fail(err);
    });
  }

  private async runFinish(): Promise<RecordingStatus> {
    try {
      this.ended = true;
      this.unsubscribe();
      await this.ready;
      if (!this.handle) return this.status();
      this.kick();
      await this.current;
      await this.closeHandle();
      if (this.failure) {
        this.reportError = 'No report was written because the recording failed.';
      } else {
        await this.writeReport();
      }
    } catch (err) {
      this.reportError = `Finishing the recording failed (${describe(err)}). ${this.csv} is intact.`;
    }
    this.report = undefined;
    this.done = true;
    return this.status();
  }

  private async writeReport(): Promise<void> {
    const report = this.report;
    if (!report) return;
    let target: Awaited<ReturnType<typeof createUnique>> | undefined;
    try {
      const html = this.render(
        report.build({
          facts: { ...this.facts, parser: this.parser },
          channels: [...this.channels],
          units: Object.fromEntries(this.units),
          dropped: this.dropped,
        }),
      );
      target = await createUnique(this.dir, this.stem, '.html', this.deps.roots);
      await target.handle.writeFile(html, 'utf8');
      this.reportPath = target.path;
    } catch (err) {
      this.reportError = `The report could not be written (${describe(err)}). ${this.csv} is intact.`;
    } finally {
      await target?.handle.close().catch(() => undefined);
    }
  }
}
