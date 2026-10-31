/**
 * CSV export of telemetry samples, and the sample-rate estimate.
 *
 * Channel names come from a board or from JSON keys, so they are untrusted,
 * and exported files get opened in spreadsheets. Header cells are therefore
 * defused against formula evaluation as well as quoted per RFC 4180. Data
 * cells are numbers and are written untouched: a negative reading must stay
 * a number, not become text.
 */

import type { RecordBuffer } from './record-buffer.js';
import type { TelemetrySample } from './types.js';

const RATE_WINDOW = 100;
const RATE_SCAN_RECORDS = 1000;
const FORMULA_LEADERS = new Set(['=', '+', '-', '@', '\t', '\r']);

/**
 * Defuses and quotes one text cell. Also used for the text column of a recording,
 * because a board controls that text as completely as it controls a channel name.
 */
export function headerCell(text: string): string {
  const first = text.charAt(0);
  const safe = FORMULA_LEADERS.has(first) ? `'${text}` : text;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

/** A channel's header text with its unit. The guard runs later, on the final text. */
export function channelLabel(channel: string, units?: Record<string, string>): string {
  return units && Object.hasOwn(units, channel) && units[channel]
    ? `${channel} (${units[channel]})`
    : channel;
}

export function csvHeader(channels: readonly string[], units?: Record<string, string>): string {
  const labelled = channels.map((channel) => channelLabel(channel, units));
  return `${['t_ms', ...labelled].map(headerCell).join(',')}\n`;
}

export function csvRows(samples: readonly TelemetrySample[], channels: readonly string[]): string {
  const rows: string[] = [];
  for (const sample of samples) {
    const cells = channels.map((channel) => {
      const value = Object.hasOwn(sample.values, channel) ? sample.values[channel] : undefined;
      return typeof value === 'number' ? String(value) : '';
    });
    rows.push(`${[String(sample.t), ...cells].join(',')}\n`);
  }
  return rows.join('');
}

export function samplesToCsv(
  samples: readonly TelemetrySample[],
  channels: readonly string[],
  units?: Record<string, string>,
): string {
  return csvHeader(channels, units) + csvRows(samples, channels);
}

/**
 * Undefined when the rate cannot be known: several lines often share a
 * millisecond because USB delivers them in batches, so a zero span says
 * nothing about the rate. The walk is bounded so a log-heavy stream cannot
 * make it scan the whole window.
 */
export function estimateRateHz(buffer: RecordBuffer): number | undefined {
  let count = 0;
  let newestT: number | undefined;
  let oldestT: number | undefined;
  const floor = Math.max(buffer.oldest, buffer.cursor - RATE_SCAN_RECORDS);
  for (let c = buffer.cursor - 1; c >= floor && count < RATE_WINDOW; c--) {
    if (!buffer.isSampleAt(c)) continue;
    const t = buffer.timeAt(c);
    if (t === undefined) continue;
    newestT ??= t;
    oldestT = t;
    count += 1;
  }
  if (count < 2 || newestT === undefined || oldestT === undefined) return undefined;
  const span = newestT - oldestT;
  if (span <= 0) return undefined;
  return Math.round(((count - 1) / span) * 1000 * 100) / 100;
}
