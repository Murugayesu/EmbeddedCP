/**
 * The contract between the dashboard's server, its page and its tool.
 *
 * The wire shapes are here rather than in the server because the page is a
 * string the compiler cannot see into: this file is the only place a change to
 * either side shows up as a diff the other side has to answer.
 *
 * Routes, all under `/<token>/s/<sessionId>/`:
 *   `GET .`         the HTML page
 *   `GET snapshot`  `DashboardSnapshot` as JSON
 *   `GET events?since=<cursor>&lineSince=<lineCursor>`  Server-Sent Events
 *
 * Event names are the keys of `DashboardEvents`. Each `batch` event carries an
 * SSE `id` of `<cursor>.<lineCursor>`, so a browser reconnecting with
 * `Last-Event-ID` resumes exactly where it stopped; that header wins over the
 * query string, which only describes where the snapshot ended.
 *
 * There are two cursors because samples and lines have different sources.
 * Samples come from `read()` by cursor. Lines come from the server's own numbered
 * ring, fed by `subscribe`, which keeps the last 2000 however many samples arrive
 * after them.
 */

import type { SessionState } from '../serial/types.js';
import type {
  TelemetryParserKind,
  TelemetryReadResult,
  TelemetrySample,
} from '../telemetry/index.js';

/**
 * The buffered session, for a page that arrives late.
 *
 * `lines` is the newest 2000 the dashboard holds, not what `read()` returned.
 * `lineCursor` counts every line ever appended, including ones since trimmed, so
 * a page can tell from a jump that lines were lost.
 */
export type DashboardSnapshot = Omit<TelemetryReadResult, 'lines'> & {
  lines: string[];
  lineCursor: number;
};

export interface DashboardBatch {
  samples: TelemetrySample[];
  /** Non-numeric lines. Numeric lines are the samples. */
  lines: string[];
  cursor: number;
  lineCursor: number;
  /** Records overwritten before this reader saw them. */
  dropped: number;
}

export interface DashboardStateChange {
  state: SessionState;
  /** Empty until the format has been detected: show the waiting state. */
  channels: string[];
  /** Meaningless while `channels` is empty, because it reads `csv` until detection locks. */
  parser: TelemetryParserKind;
  sampleRateHz?: number;
  /** Channel name to the unit the board printed. Absent when none did. */
  units?: Record<string, string>;
}

export interface DashboardEvents {
  batch: DashboardBatch;
  state: DashboardStateChange;
}

export interface DashboardSessionLink {
  sessionId: string;
  url: string;
}

export interface DashboardStatus {
  running: boolean;
  /** Only ever loopback. Present while running. */
  host?: string;
  port?: number;
  sessions: DashboardSessionLink[];
  /** Pages connected to the event stream right now. */
  clients: number;
  /** How long the server stays up with no page connected before it stops itself. */
  idleStopMs: number;
}

/** What the tool needs from the server, so it can be tested without a socket. */
export interface DashboardControl {
  /** Starts the server if needed and adds the session. Safe to call again. */
  start(sessionId: string): Promise<DashboardSessionLink>;
  /**
   * A single-use link for the browser launcher, which redirects to the session.
   *
   * A launcher's argv outlives it: on Linux the browser's command line stays
   * readable by other users for as long as the browser runs. The real URL must
   * never be put there, and this link is spent by the time anyone could use it.
   */
  launchUrl(sessionId: string): string;
  stop(): Promise<void>;
  status(): DashboardStatus;
}
