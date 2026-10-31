/**
 * What a saved telemetry report contains.
 *
 * Two things produce reports: `telemetry_export`, from the retained buffer, and a
 * recording, from its CSV when it finishes. This shape is the seam between them
 * and the renderer, so neither has to know how the page is built.
 *
 * Every string here can come from a device, which can print anything, so the
 * renderer treats all of it as untrusted.
 */

import type { TelemetryParserKind, TelemetrySample } from '../telemetry/index.js';

export interface ReportChannelSummary {
  name: string;
  unit?: string;
  /** Null when the channel never had a finite reading. */
  min: number | null;
  max: number | null;
  mean: number | null;
  last: number | null;
  /** Finite readings. A reported nan and a line without the channel do not count. */
  count: number;
}

export interface ReportFacts {
  sessionId: string;
  label?: string;
  /** Absent once the session has been swept: shown as "unknown", never a failure. */
  port?: string;
  baud?: number;
  parser: TelemetryParserKind;
  /** Unix epoch milliseconds of the first and last record. */
  startedAt?: number;
  endedAt?: number;
}

export interface ReportData {
  facts: ReportFacts;
  channels: string[];
  units: Record<string, string>;
  /** The points to draw. Every sample unless `decimated` is true. */
  samples: TelemetrySample[];
  /** Non-numeric lines, oldest first. */
  lines: string[];
  /** Over every sample of the run, including any not embedded. */
  summary: ReportChannelSummary[];
  /** Records lost before they could be saved. Shown as a banner when above zero. */
  dropped: number;
  /** Samples in the whole run, which exceeds `samples.length` when decimated. */
  totalSamples: number;
  /**
   * The run was too long to embed, so `samples` holds synthetic min and max
   * points. The file says so: they are for drawing, not raw readings.
   */
  decimated: boolean;
  /** Older non-numeric lines left out to bound the file. Zero when none were. */
  linesOmitted: number;
}

/** Above this a report embeds decimated points, because a browser could not load the file. */
export const REPORT_MAX_SAMPLES = 200_000;
/**
 * The same limit in readings, because rows alone do not bound memory: a row of 64
 * channels costs twenty times one of three. A wide run decimates sooner.
 */
export const REPORT_CELL_BUDGET = 2_000_000;
/** The newest lines a report embeds. The CSV keeps them all. */
export const REPORT_MAX_LINES = 20_000;
/** Lines are bounded in length, but twenty thousand of the longest would still be 80 MiB. */
export const REPORT_MAX_LINE_CHARS = 8 * 1024 * 1024;
