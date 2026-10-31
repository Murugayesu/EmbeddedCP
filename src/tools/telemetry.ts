/**
 * The telemetry tools: a board's numeric serial output as channels a model can read.
 *
 * Telemetry rides on a serial session rather than owning a port, so these tools
 * take the session id that serial_open returned. Reads are cursor-based for the
 * same reason serial_read is, and every read is sized to fit one tool result,
 * because the registrar caps only the text block and a result that exceeds the
 * cap would otherwise reach a client unbounded.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { Config } from '../core/config/schema.js';
import { EmbeddedError } from '../core/errors.js';
import { resolveInsideRoots } from '../core/paths.js';
import type {
  TelemetryReadResult,
  TelemetrySample,
  TelemetryStatus,
  TelemetryWaitOptions,
} from '../core/telemetry/index.js';
import { samplesToCsv, type TelemetryHub } from '../core/telemetry/index.js';
import type { ToolRegistrar } from '../mcp/registrar.js';

export interface TelemetryToolDeps {
  telemetry: TelemetryHub;
  config: Config;
}

interface ExportData {
  sessionId: string;
  path: string;
  samples: number;
  channels: string[];
  bytes: number;
  dropped: number;
}

const PARSER = z.enum(['csv', 'labelled', 'json']);

/** Rows and log lines quoted in the text block; the structured result has them all. */
const SUMMARY_ROWS = 20;

export function registerTelemetryTools(reg: ToolRegistrar, deps: TelemetryToolDeps): void {
  reg.tool({
    name: 'telemetry_start',
    title: 'Start parsing telemetry',
    description:
      'Starts turning the numeric lines of an open serial session into channels. Parsing ' +
      'starts now and does not backfill: the header and shape are learned from what is ' +
      'already buffered. It auto-detects CSV, label:value and JSON lines. Two matching lines ' +
      'are needed to confirm a shape, so the first sample can appear a line late. A sketch that ' +
      'prints one label per line in a repeating order is confirmed once the order repeats, and ' +
      'each pass becomes one sample. Pass parser to force one, or channelNames to name CSV ' +
      'columns. serial_read is unaffected. Read ' +
      'samples with telemetry_read. Trailing units such as 21.5C or 12.5 ms are read and kept ' +
      'per channel.',
    // Changes server state only; parsing bytes already arriving needs no prompt.
    annotations: { readOnlyHint: false, idempotentHint: true },
    input: z.object({
      sessionId: z.string().describe('From serial_open or serial_list.'),
      parser: PARSER.optional().describe('Force one parser. Omit to detect it from the lines.'),
      channelNames: z
        .array(z.string().min(1).max(64))
        .max(64)
        .optional()
        .describe('Names CSV columns by position, overriding any header line.'),
    }),
    summarize: (data: TelemetryStatus) => {
      const parser = data.parser ?? 'detecting';
      return [
        `Telemetry for ${data.sessionId} is ${data.running ? 'running' : 'stopped'}, parser: ${parser}.`,
        `Read samples with telemetry_read using sessionId ${data.sessionId}.`,
      ].join('\n');
    },
    handler: async (args): Promise<TelemetryStatus> => {
      const options: Parameters<TelemetryHub['start']>[1] = {};
      if (args.parser !== undefined) options.parser = args.parser;
      if (args.channelNames !== undefined) options.channelNames = args.channelNames;
      return deps.telemetry.start(args.sessionId, options);
    },
  });

  reg.tool({
    name: 'telemetry_read',
    title: 'Read telemetry samples',
    description:
      'Returns the samples and text lines received since a cursor. The cursor counts samples ' +
      'and text lines together, in arrival order. Pass the returned cursor back as sinceSample ' +
      'to continue without gaps or repeats. Use waitMs to wait for a new sample or line ' +
      'instead of polling, and downsampleTo to reduce a long window to a few points that keep ' +
      "each channel's extremes. A non-zero `dropped` count means that many records (samples " +
      'and lines) were overwritten before they were read. Results are sized to fit one tool ' +
      'result, so a long window comes back in pages.',
    input: z.object({
      sessionId: z.string().describe('From serial_open or serial_list.'),
      sinceSample: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe(
          'The cursor from the previous read. It counts samples and text lines together. ' +
            'Omit to read what is buffered.',
        ),
      maxSamples: z
        .number()
        .int()
        .min(1)
        .max(10_000)
        .optional()
        .describe('Most records to return, counting samples and text lines together.'),
      waitMs: z
        .number()
        .int()
        .min(0)
        .max(30_000)
        .optional()
        .describe(
          'Wait up to this long for a new sample or line before returning. Capped at 30000.',
        ),
      downsampleTo: z
        .number()
        .int()
        .min(2)
        .max(10_000)
        .optional()
        .describe('Reduce the window to at most this many points.'),
    }),
    summarize: summarizeRead,
    handler: async (args): Promise<TelemetryReadResult> => {
      const options: TelemetryWaitOptions = { maxChars: deps.config.limits.maxResultChars };
      if (args.sinceSample !== undefined) options.sinceSample = args.sinceSample;
      if (args.maxSamples !== undefined) options.maxSamples = args.maxSamples;
      if (args.waitMs !== undefined) options.waitMs = args.waitMs;
      if (args.downsampleTo !== undefined) options.downsampleTo = args.downsampleTo;
      return deps.telemetry.readWait(args.sessionId, options);
    },
  });

  reg.tool({
    name: 'telemetry_stop',
    title: 'Stop parsing telemetry',
    description:
      "Stops parsing a session's lines into samples. The samples already captured stay " +
      'readable with telemetry_read and exportable with telemetry_export. The serial session ' +
      'itself stays open; close it with serial_close.',
    annotations: { readOnlyHint: false, idempotentHint: true },
    input: z.object({ sessionId: z.string() }),
    summarize: (data: TelemetryStatus) =>
      [
        `Telemetry for ${data.sessionId} is stopped at record cursor ${data.cursor}.`,
        `Channels: ${data.channels.length > 0 ? data.channels.join(', ') : 'none detected'}. ` +
          `${data.logLines} line(s) were not numeric.`,
        'The buffer stays readable with telemetry_read and exportable with telemetry_export.',
      ].join('\n'),
    handler: async (args): Promise<TelemetryStatus> => deps.telemetry.stop(args.sessionId),
  });

  reg.tool({
    name: 'telemetry_export',
    title: 'Export telemetry to CSV',
    description:
      'Writes the retained samples of a session to a new .csv file inside a configured project ' +
      'directory, with a time column in milliseconds and one column per channel. Refuses to ' +
      'overwrite an existing file, so choose a new filename each time.',
    destructive: 'local',
    annotations: { idempotentHint: false },
    input: z.object({
      sessionId: z.string(),
      path: z
        .string()
        .min(1)
        .max(1024)
        .describe('Where to write, ending in .csv, inside a project directory.'),
      sinceSample: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe('Export from this record cursor onward (samples and text lines count together).'),
    }),
    summarize: (data: ExportData) =>
      `Wrote ${data.samples} sample(s) of ${data.channels.length} channel(s) to ${data.path} ` +
      `(${data.bytes} bytes).` +
      (data.dropped > 0 ? ` ${data.dropped} earlier record(s) had been overwritten.` : ''),
    handler: async (args): Promise<ExportData> => {
      // Stops a model being talked into overwriting a source file.
      if (!args.path.toLowerCase().endsWith('.csv')) {
        throw new EmbeddedError('INVALID_ARGUMENT', 'The export path must end in .csv.', {
          remediation: ['Choose a filename ending in .csv, for example telemetry.csv.'],
        });
      }
      const file = await resolveInsideRoots(args.path, deps.config.projectRoots, {
        label: 'export file',
        mustExist: false,
      });
      const { samples, channels, dropped, units } = deps.telemetry.retained(
        args.sessionId,
        args.sinceSample,
      );
      if (samples.length === 0) {
        throw new EmbeddedError('INVALID_ARGUMENT', 'There are no samples to export yet.', {
          remediation: [
            'Wait for the board to print numeric lines, check with telemetry_read, then export again.',
          ],
        });
      }
      const csv = samplesToCsv(samples, channels, units);
      await fs.mkdir(path.dirname(file), { recursive: true });
      try {
        // `wx` never overwrites, and O_EXCL also refuses a dangling symlink
        // planted at the final path, which realpath could not resolve.
        await fs.writeFile(file, csv, { encoding: 'utf8', flag: 'wx' });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
          throw new EmbeddedError('INVALID_ARGUMENT', `A file already exists at \`${file}\`.`, {
            remediation: ['Choose a new filename; export never overwrites an existing file.'],
          });
        }
        throw err;
      }
      return {
        sessionId: args.sessionId,
        path: file,
        samples: samples.length,
        channels,
        bytes: Buffer.byteLength(csv),
        dropped,
      };
    },
  });
}

/**
 * The text block alone must be enough when a client discards structured output,
 * so it carries the data compactly instead of pointing at it.
 */
function summarizeRead(data: TelemetryReadResult): string {
  const rate = data.sampleRateHz === undefined ? '' : `, ${data.sampleRateHz} Hz`;
  const out = [
    `Session ${data.sessionId} (${data.state}), parser ${data.parser}, next cursor ${data.cursor}${rate}.`,
  ];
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
