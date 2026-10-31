/**
 * Telemetry contracts.
 *
 * Telemetry turns the lines a board prints into numeric channels, so a client
 * can graph analog readings while the board runs. These shapes are shared with
 * the dashboard, which is built against them in parallel, so a change here is a
 * change to a wire format and not an internal refactor.
 *
 * The model mirrors the serial session on purpose: records have absolute
 * cursors that never reset, a reader holds a cursor rather than a stream, and
 * anything lost to the bounded buffer is reported rather than papered over.
 *
 * A record is one sample or one non-numeric line, in arrival order. Lines share
 * the cursor with samples so that a board printing only text is visible through
 * a read, and a boot message appears at once instead of waiting for a sample.
 */

import type { SessionState } from '../serial/types.js';

export type TelemetryParserKind = 'csv' | 'labelled' | 'json';

export interface TelemetrySample {
  /** Unix epoch milliseconds, from the host clock when the line arrived. */
  t: number;
  /** A value is null when the board printed `nan`, `inf`, `ovf` or an empty field. */
  values: Record<string, number | null>;
}

export interface TelemetryReadResult {
  sessionId: string;
  /** Counts records, not samples. Pass this back as the next `sinceCursor`. */
  cursor: number;
  /** Empty until a shape has been detected or the first sample has been stored. */
  channels: string[];
  samples: TelemetrySample[];
  /**
   * Records overwritten between the requested cursor and the oldest one retained.
   * Counted in records because that is the only exact figure for an arbitrary
   * cursor: what an evicted record was is no longer known.
   */
  dropped: number;
  /** Required on the wire, so it reads `csv` until detection locks. */
  parser: TelemetryParserKind;
  state: SessionState;
  sampleRateHz?: number;
  /** The non-numeric lines in this record range, in order. Absent when there are none. */
  lines?: string[];
  /** Channel name to the unit the board printed after its values. Absent when none did. */
  units?: Record<string, string>;
  /** Most records this session retains. Absent until telemetry has been started. */
  capacity?: number;
  /** Arrival time of the oldest retained record, in epoch ms. Absent when none is retained. */
  windowStartT?: number;
  /** Arrival time of the newest retained record, in epoch ms. Absent when none is retained. */
  windowEndT?: number;
}

/** One delivery to a subscriber, sent after its samples are already readable. */
export interface TelemetryUpdate {
  sessionId: string;
  cursor: number;
  channels: string[];
  samples: TelemetrySample[];
  lines: string[];
  parser: TelemetryParserKind;
  state: SessionState;
  /** Same meaning and omit-when-empty rule as on a read result. */
  units?: Record<string, string>;
}

/** What the dashboard consumes in-process. `sessionId` is the serial session id. */
export interface TelemetrySource {
  /**
   * Has no side effects, so any number of readers can hold their own cursors.
   * Throws SESSION_NOT_FOUND for a session the serial manager does not hold.
   * `sinceCursor` and `max` count records, and the range is half-open, so
   * passing back the returned cursor neither repeats nor skips anything.
   */
  read(sessionId: string, sinceCursor?: number, max?: number): TelemetryReadResult;
  /** Returns the unsubscribe function. History comes from `read`, not from here. */
  subscribe(sessionId: string, cb: (update: TelemetryUpdate) => void): () => void;
  /**
   * Marks the session as in use. `read` cannot do this, since it has no side
   * effects, so a viewer that only reads calls it to stop the idle sweep closing
   * the session it is watching.
   */
  touch(sessionId: string): void;
}

export interface TelemetryOptions {
  /** Forces one parser. Omitted means detect it from the lines. */
  parser?: TelemetryParserKind;
  /** Names CSV columns by position, overriding any header line. */
  channelNames?: string[];
  /** Most records to retain. Omitted keeps what the session has, or the default. */
  capacity?: number;
}

export interface TelemetryStatus {
  sessionId: string;
  running: boolean;
  /** Absent until detection locks, unless a parser was forced. */
  parser?: TelemetryParserKind;
  forced: boolean;
  channels: string[];
  cursor: number;
  dropped: number;
  /** Lines that were not numeric, so a run with no samples can be explained. */
  logLines: number;
  /** Most records retained. Samples and lines share it. */
  capacity: number;
}

/** What one line became. A held numeric line resolves later, keeping its arrival time. */
export type ParsedLine =
  | {
      kind: 'sample';
      t: number;
      values: Record<string, number | null>;
      units?: Record<string, string>;
    }
  | { kind: 'log'; t: number; line: string };

export interface TelemetryWaitOptions {
  /** A record cursor. Named for the tool argument it carries. */
  sinceSample?: number;
  /** Counts records. Named for the tool argument it carries. */
  maxSamples?: number;
  /** Long-poll for up to this long if nothing new has arrived. Capped at 30s. */
  waitMs?: number;
  /** Reduces the window to at most this many points, keeping each channel's extremes. */
  downsampleTo?: number;
  /** Budget for the whole serialized result, so a read fits one tool result. */
  maxChars?: number;
}
