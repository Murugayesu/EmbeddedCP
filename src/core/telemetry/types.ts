/**
 * Numeric telemetry parsed out of a serial session.
 *
 * This is the contract between the capture side, which turns serial lines into
 * samples, and anything that consumes them, such as the dashboard. It lives on
 * its own so a consumer can be built and tested without a parser.
 */

export interface TelemetrySample {
  /** Unix epoch milliseconds, from the host clock when the line arrived. */
  t: number;
  values: Record<string, number | null>;
}

export type TelemetryParser = 'csv' | 'labelled' | 'json';
export type TelemetryState = 'open' | 'suspended' | 'closed' | 'error';

export interface TelemetryReadResult {
  sessionId: string;
  /**
   * Counts records, samples and lines together in arrival order. Pass it back as
   * `sinceCursor` for no gaps or repeats.
   */
  cursor: number;
  /** Empty until the format has been detected. */
  channels: string[];
  samples: TelemetrySample[];
  /** Records overwritten between `sinceCursor` and the oldest one retained. */
  dropped: number;
  /** Always present: `csv` until detection locks. */
  parser: TelemetryParser;
  state: TelemetryState;
  sampleRateHz?: number;
  /** Every non-numeric line in the cursor range, in order. */
  lines?: string[];
}

export interface TelemetryUpdate {
  sessionId: string;
  cursor: number;
  channels: string[];
  samples: TelemetrySample[];
  lines: string[];
  parser: TelemetryParser;
  state: TelemetryState;
}

export interface TelemetrySource {
  /**
   * Has no side effects, so any number of readers can hold their own cursor.
   * `max` counts records.
   */
  read(sessionId: string, sinceCursor?: number, max?: number): TelemetryReadResult;
  /** The sample is buffered before the callback fires. Returns the unsubscribe. */
  subscribe(sessionId: string, cb: (update: TelemetryUpdate) => void): () => void;
  /** Counts as activity for the session's idle sweep, which `read` does not. */
  touch(sessionId: string): void;
}
