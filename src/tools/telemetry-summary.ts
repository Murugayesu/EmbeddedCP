/**
 * The text blocks of the telemetry tools.
 *
 * A client may read only the text, so each block carries the data, the paths of
 * anything written and any warning, instead of pointing at the structured result.
 */

import type {
  RecordingStatus,
  TelemetryReadResult,
  TelemetrySample,
} from '../core/telemetry/index.js';

/** Rows and log lines quoted in the text block; the structured result has them all. */
const SUMMARY_ROWS = 20;

export function summarizeRead(data: TelemetryReadResult & { warnings?: string[] }): string {
  const rate = data.sampleRateHz === undefined ? '' : `, ${data.sampleRateHz} Hz`;
  const out = [
    `Session ${data.sessionId} (${data.state}), parser ${data.parser}, next cursor ${data.cursor}${rate}.`,
    ...(data.warnings ?? []).map((w) => `WARNING: ${w}`),
  ];
  if (data.windowStartT !== undefined && data.windowEndT !== undefined) {
    const from = new Date(data.windowStartT).toISOString();
    const to = new Date(data.windowEndT).toISOString();
    out.push(`Retained from ${from} to ${to}, capacity ${data.capacity} records.`);
  }
  if (data.dropped > 0) {
    out.push(`${data.dropped} records were overwritten before this read: the buffer wrapped.`);
  }
  const lines = data.lines ?? [];
  if (data.samples.length === 0) {
    if (lines.length === 0) out.push('Nothing new.');
    if (data.channels.length === 0) {
      out.push(
        'No shape has been detected yet. Use serial_read to see the raw lines the board prints.',
      );
    }
  } else {
    for (const channel of data.channels) out.push(channelStats(channel, data.samples, data.units));
    out.push('', `t,${data.channels.join(',')}`);
    for (const sample of data.samples.slice(-SUMMARY_ROWS)) {
      // hasOwn because a board can name a channel `constructor`, which every object inherits.
      const cells = data.channels.map((c) =>
        Object.hasOwn(sample.values, c) ? (sample.values[c] ?? '') : '',
      );
      out.push([sample.t, ...cells].join(','));
    }
  }
  if (lines.length > 0) {
    out.push('', ...lines.slice(-SUMMARY_ROWS).map((line) => `log: ${line}`));
  }
  return out.join('\n');
}

function channelStats(
  channel: string,
  samples: TelemetrySample[],
  units: Record<string, string> | undefined,
): string {
  const values: number[] = [];
  for (const sample of samples) {
    const v = sample.values[channel];
    if (typeof v === 'number') values.push(v);
  }
  const last = values[values.length - 1];
  if (last === undefined) return `${channel}: no numeric values`;
  // A loop rather than Math.min(...values): a spread of a large window can overflow the stack.
  let min = last;
  let max = last;
  for (const v of values) {
    if (v < min) min = v;
    if (v > max) max = v;
  }
  const unit = units && Object.hasOwn(units, channel) ? ` ${units[channel]}` : '';
  return `${channel}: last ${last}${unit}, min ${min}${unit}, max ${max}${unit}`;
}

/** Where the files went, in the text block, since a client may read nothing else. */
export function recordingLines(recording: RecordingStatus | undefined): string[] {
  if (!recording) return [];
  const out = [`Recording CSV: ${recording.csv}`];
  if (recording.report) out.push(`Recording report: ${recording.report}`);
  out.push(`${recording.rows} record(s) recorded.`);
  for (const warning of recording.warnings) out.push(`WARNING: ${warning}`);
  return out;
}
