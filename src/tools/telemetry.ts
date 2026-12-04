/**
 * The telemetry tools: a board's numeric serial output as channels a model can read.
 *
 * Telemetry rides on a serial session rather than owning a port, so these tools
 * take the session id that serial_open returned. Reads are cursor-based for the
 * same reason serial_read is, and every read is sized to fit one tool result,
 * because the registrar caps only the text block and a result that exceeds the
 * cap would otherwise reach a client unbounded.
 */

import { z } from 'zod';
import type { Config } from '../core/config/schema.js';
import { renderReport } from '../core/dashboard/report.js';
import { EmbeddedError, isEmbeddedError } from '../core/errors.js';
import { createInsideRoots, resolveInsideRoots } from '../core/paths.js';
import type { SerialSessionManager } from '../core/serial/types.js';
import type {
  RecordingStatus,
  TelemetryReadResult,
  TelemetryRecorders,
  TelemetryStatus,
  TelemetryWaitOptions,
} from '../core/telemetry/index.js';
import {
  csvHeader,
  csvRows,
  MAX_RECORD_CAPACITY,
  ReportAccumulator,
  type TelemetryHub,
} from '../core/telemetry/index.js';
import type { ToolRegistrar } from '../mcp/registrar.js';
import { captureWith } from './dashboard.js';
import {
  RECORD_CONFIRM_HINT,
  RECORD_TO,
  recordingSentence,
  requireAbsolute,
  requireRecorders,
  resolveRecordTo,
  SECRETS_WARNING,
} from './recording.js';
import { recordingLines, summarizeRead } from './telemetry-summary.js';

export interface TelemetryToolDeps {
  telemetry: TelemetryHub;
  config: Config;
  /** Names the port and baud in a saved report. Without it the report says "unknown". */
  sessions?: Pick<SerialSessionManager, 'list'>;
  recorders?: TelemetryRecorders;
}

interface ExportData {
  sessionId: string;
  format: 'csv' | 'html';
  path: string;
  samples: number;
  channels: string[];
  bytes: number;
  dropped: number;
  /** `session` counts everything this session has overwritten, `cursor` only what follows sinceSample. */
  droppedFrom: 'session' | 'cursor';
  /** The session went away part way, so the file holds only what was read until then. */
  truncated?: boolean;
}

interface StopData extends TelemetryStatus {
  released: boolean;
  recording?: RecordingStatus;
}

type StartData = TelemetryStatus & { recording?: RecordingStatus };
type ReadData = TelemetryReadResult & { warnings?: string[] };

const CAPACITY = z.number().int().min(1).max(MAX_RECORD_CAPACITY);
const EXPORT_PAGE_RECORDS = 4096;

const PARSER = z.enum(['csv', 'labelled', 'json']);
const TELEMETRY_STATUS_OUTPUT = z.object({
  sessionId: z.string(),
  running: z.boolean(),
  parser: PARSER.optional(),
  forced: z.boolean(),
  channels: z.array(z.string()),
  cursor: z.number(),
  dropped: z.number(),
  logLines: z.number(),
  capacity: z.number(),
});
const RECORDING_STATUS_OUTPUT = z.object({
  sessionId: z.string(),
  dir: z.string(),
  csv: z.string(),
  report: z.string().optional(),
  state: z.enum(['recording', 'finishing', 'finished', 'failed']),
  rows: z.number(),
  dropped: z.number(),
  queuedBytes: z.number(),
  error: z.string().optional(),
  reportError: z.string().optional(),
  warnings: z.array(z.string()),
});

export function registerTelemetryTools(reg: ToolRegistrar, deps: TelemetryToolDeps): void {
  reg.tool({
    name: 'telemetry_start',
    title: 'Start parsing telemetry',
    output: z.object({
      ...TELEMETRY_STATUS_OUTPUT.shape,
      recording: RECORDING_STATUS_OUTPUT.optional(),
    }),
    description:
      'Starts turning the numeric lines of an open serial session into channels. Parsing ' +
      'starts now and does not backfill: the header and shape are learned from what is ' +
      'already buffered. It auto-detects CSV, label:value and JSON lines. Two matching lines ' +
      'are needed to confirm a shape, so the first sample can appear a line late. A sketch that ' +
      'prints one label per line in a repeating order is confirmed once the order repeats, and ' +
      'each pass becomes one sample. Pass parser to force one, or channelNames to name CSV ' +
      'columns, and capacity to retain more than the default 10000 records (up to 1000000). ' +
      'serial_read is unaffected. Read samples with telemetry_read. Trailing units such as 21.5C ' +
      'or 12.5 ms are read and kept per channel. Pass recordTo to also save everything to disk ' +
      `as it arrives, which is not limited by the read buffer. ${SECRETS_WARNING}`,
    // Parsing bytes already arriving needs no prompt. `local` exists so recordTo, which
    // writes files, can be gated; the annotations stay honest because nothing is destroyed.
    destructive: 'local',
    tierForCall: (args) => (args.recordTo !== undefined ? 'local' : 'none'),
    confirmHint: RECORD_CONFIRM_HINT,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    input: z.object({
      sessionId: z.string().describe('From serial_open or serial_list.'),
      parser: PARSER.optional().describe('Force one parser. Omit to detect it from the lines.'),
      channelNames: z
        .array(z.string().min(1).max(64))
        .max(64)
        .optional()
        .describe('Names CSV columns by position, overriding any header line.'),
      recordTo: RECORD_TO,
      capacity: CAPACITY.optional().describe(
        'Most records to retain, counting samples and text lines. Omit to keep what the ' +
          'session has, or the default of 10000.',
      ),
    }),
    summarize: (data: StartData) => {
      const parser = data.parser ?? 'detecting';
      return [
        `Telemetry for ${data.sessionId} is ${data.running ? 'running' : 'stopped'}, parser: ${parser}, capacity ${data.capacity} records.`,
        `Read samples with telemetry_read using sessionId ${data.sessionId}.`,
        ...(data.recording ? [recordingSentence(data.recording)] : []),
      ].join('\n');
    },
    handler: async (args): Promise<StartData> => {
      const options: Parameters<TelemetryHub['start']>[1] = {};
      if (args.parser !== undefined) options.parser = args.parser;
      if (args.channelNames !== undefined) options.channelNames = args.channelNames;
      if (args.capacity !== undefined) options.capacity = args.capacity;
      if (args.recordTo === undefined) return deps.telemetry.start(args.sessionId, options);

      const recorders = requireRecorders(deps.recorders);
      const dir = await resolveRecordTo(args.recordTo, deps.config);
      // Before touching the parser, so a refusal changes nothing.
      recorders.check(args.sessionId, dir);
      // Default options would reset a parser the user forced, so they are only applied when given.
      if (Object.keys(options).length > 0) {
        deps.telemetry.start(args.sessionId, options);
      } else {
        captureWith(deps.telemetry)(args.sessionId);
      }
      const recording = await recorders.start(args.sessionId, dir);
      return { ...deps.telemetry.status(args.sessionId), recording };
    },
  });

  reg.tool({
    name: 'telemetry_read',
    title: 'Read telemetry samples',
    output: z.object({
      sessionId: z.string(),
      cursor: z.number(),
      channels: z.array(z.string()),
      samples: z.array(
        z.object({
          t: z.number(),
          values: z.record(z.string(), z.number().nullable()),
        }),
      ),
      dropped: z.number(),
      parser: PARSER,
      state: z.enum(['open', 'suspended', 'closed', 'error']),
      sampleRateHz: z.number().optional(),
      lines: z.array(z.string()).optional(),
      units: z.record(z.string(), z.string()).optional(),
      capacity: z.number().optional(),
      windowStartT: z.number().optional(),
      windowEndT: z.number().optional(),
      warnings: z.array(z.string()).optional(),
    }),
    description:
      'Returns the samples and text lines received since a cursor. The cursor counts samples ' +
      'and text lines together, in arrival order. Pass the returned cursor back as sinceSample ' +
      'to continue without gaps or repeats. Use waitMs to wait for a new sample or line ' +
      'instead of polling, and downsampleTo to reduce a long window to a few points that keep ' +
      "each channel's extremes. A non-zero `dropped` count means that many records (samples " +
      'and lines) were overwritten before they were read. Results are sized to fit one tool ' +
      'result, so a long window comes back in pages. Startup lines printed before telemetry ' +
      'begins remain in serial_read, so use serial_read as well when boot logs matter.',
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
    handler: async (args): Promise<ReadData> => {
      // The hub budgets records only. Leave room for the text summary and
      // MCP envelope, which share the same on-wire limit.
      const options: TelemetryWaitOptions = {
        maxChars: Math.max(100, Math.floor(deps.config.limits.maxResultChars / 4)),
      };
      if (args.sinceSample !== undefined) options.sinceSample = args.sinceSample;
      if (args.maxSamples !== undefined) options.maxSamples = args.maxSamples;
      if (args.waitMs !== undefined) options.waitMs = args.waitMs;
      if (args.downsampleTo !== undefined) options.downsampleTo = args.downsampleTo;
      const read = await deps.telemetry.readWait(args.sessionId, options);
      const warnings = deps.recorders?.warnings(args.sessionId) ?? [];
      return warnings.length > 0 ? { ...read, warnings } : read;
    },
  });

  reg.tool({
    name: 'telemetry_stop',
    title: 'Stop parsing telemetry',
    output: z.object({
      ...TELEMETRY_STATUS_OUTPUT.shape,
      released: z.boolean(),
      recording: RECORDING_STATUS_OUTPUT.optional(),
    }),
    description:
      "Stops parsing a session's lines into samples. The samples already captured stay " +
      'readable with telemetry_read and exportable with telemetry_export, unless release is ' +
      'true, which frees them. The serial session itself stays open; close it with serial_close. ' +
      'If the session was recording (recordTo), this finishes the recording and returns the CSV ' +
      'and report paths.',
    annotations: { readOnlyHint: false, idempotentHint: true },
    input: z.object({
      sessionId: z.string(),
      release: z
        .boolean()
        .optional()
        .describe('Free the retained records. They cannot be read or exported afterwards.'),
    }),
    summarize: (data: StopData) =>
      [
        `Telemetry for ${data.sessionId} is stopped at record cursor ${data.cursor}.`,
        `Channels: ${data.channels.length > 0 ? data.channels.join(', ') : 'none detected'}. ` +
          `${data.logLines} line(s) were not numeric.`,
        data.released
          ? 'The retained records were freed.'
          : 'The buffer stays readable with telemetry_read and exportable with telemetry_export.',
        ...recordingLines(data.recording),
      ].join('\n'),
    handler: async (args): Promise<StopData> => {
      const released = args.release === true;
      let status: TelemetryStatus | undefined;
      let failure: unknown;
      try {
        status = deps.telemetry.stop(args.sessionId, { release: released });
      } catch (err) {
        failure = err;
      }
      const recording = await deps.recorders?.stop(args.sessionId);
      if (status) return { ...status, released, ...(recording ? { recording } : {}) };
      // A session that has ended is unknown to the hub, but its recording still has paths to give.
      if (!recording || !isEmbeddedError(failure, 'SESSION_NOT_FOUND')) throw failure;
      return {
        sessionId: args.sessionId,
        running: false,
        forced: false,
        channels: [],
        cursor: 0,
        dropped: 0,
        logLines: 0,
        capacity: 0,
        released: false,
        recording,
      };
    },
  });

  reg.tool({
    name: 'telemetry_export',
    title: 'Export telemetry to CSV or an HTML report',
    output: z.object({
      sessionId: z.string(),
      format: z.enum(['csv', 'html']),
      path: z.string(),
      samples: z.number(),
      channels: z.array(z.string()),
      bytes: z.number(),
      dropped: z.number(),
      droppedFrom: z.enum(['session', 'cursor']),
      truncated: z.boolean().optional(),
    }),
    description:
      'Writes the retained samples of a session to a new file inside a configured project ' +
      'directory. format csv (the default) writes a .csv with a time column in milliseconds and ' +
      'one column per channel. format html writes a self-contained .html report with a chart, ' +
      'per-channel statistics and the text lines. Only the retained buffer is exported: to keep ' +
      'a long run, record it with recordTo on telemetry_start. Refuses to overwrite an existing ' +
      `file, so choose a new filename each time. ${SECRETS_WARNING}`,
    destructive: 'local',
    annotations: { idempotentHint: false },
    input: z.object({
      sessionId: z.string(),
      path: z
        .string()
        .min(1)
        .max(1024)
        .describe(
          'An absolute path to write to, ending in .csv (or .html for format html), inside a ' +
            'project directory.',
        ),
      format: z
        .enum(['csv', 'html'])
        .optional()
        .describe('csv (default) or html. The path must end in the matching extension.'),
      sinceSample: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe('Export from this record cursor onward (samples and text lines count together).'),
    }),
    summarize: (data: ExportData) =>
      `Wrote ${data.format === 'html' ? 'an HTML report of ' : ''}${data.samples} sample(s) of ` +
      `${data.channels.length} channel(s) to ${data.path} (${data.bytes} bytes).` +
      droppedText(data) +
      (data.truncated ? ' The session closed part way, so the file stops early.' : ''),
    handler: async (args): Promise<ExportData> => {
      const format = args.format ?? 'csv';
      const extension = format === 'html' ? '.html' : '.csv';
      // Stops a model being talked into overwriting a source file.
      if (!args.path.toLowerCase().endsWith(extension)) {
        throw new EmbeddedError(
          'INVALID_ARGUMENT',
          `The export path must end in ${extension} for format ${format}.`,
          {
            remediation: [
              `Choose a filename ending in ${extension}, for example telemetry${extension}.`,
            ],
          },
        );
      }
      requireAbsolute(args.path, 'The export path');
      const file = await resolveInsideRoots(args.path, deps.config.projectRoots, {
        label: 'export file',
        mustExist: false,
      });
      if (format === 'html') return exportReport(deps, args.sessionId, args.sinceSample, file);

      // Paged, because a full buffer built into one string would cost far more than
      // the buffer itself. The end is fixed now, so a running board cannot extend the
      // export for ever, and every channel in that range is already known.
      const end = deps.telemetry.status(args.sessionId).cursor;
      const lostEarlier = lostBeforeExport(deps, args.sessionId, args.sinceSample);
      let page = deps.telemetry.retained(args.sessionId, args.sinceSample, EXPORT_PAGE_RECORDS);
      const { channels, units } = page;
      let dropped = page.dropped;
      while (page.samples.length === 0 && page.cursor < end) {
        page = deps.telemetry.retained(args.sessionId, page.cursor, EXPORT_PAGE_RECORDS);
        dropped += page.dropped;
      }
      if (page.samples.length === 0) {
        throw new EmbeddedError('INVALID_ARGUMENT', 'There are no samples to export yet.', {
          remediation: [
            'Wait for the board to print numeric lines, check with telemetry_read, then export again.',
          ],
        });
      }

      const created = await createInsideRoots(file, deps.config.projectRoots, {
        label: 'export file',
      });
      let samples = 0;
      let bytes = 0;
      let truncated = false;
      const write = async (text: string) => {
        await created.handle.appendFile(text, 'utf8');
        bytes += Buffer.byteLength(text);
      };
      try {
        await write(csvHeader(channels, units));
        for (;;) {
          await write(csvRows(page.samples, channels));
          samples += page.samples.length;
          if (page.cursor >= end) break;
          const left = end - page.cursor;
          try {
            page = deps.telemetry.retained(
              args.sessionId,
              page.cursor,
              Math.min(left, EXPORT_PAGE_RECORDS),
            );
          } catch (err) {
            // The session can be swept between pages. What was read is good data,
            // and nothing can safely unlink the file, so it is finished and flagged.
            if (!isEmbeddedError(err, 'SESSION_NOT_FOUND')) throw err;
            truncated = true;
            break;
          }
          dropped += page.dropped;
        }
      } finally {
        await created.handle.close();
      }
      return {
        sessionId: args.sessionId,
        format,
        path: created.path,
        samples,
        channels,
        bytes,
        // Paging counts only what went while it ran, which `lostEarlier` cannot include.
        dropped: lostEarlier + dropped,
        droppedFrom: droppedScope(args.sinceSample),
        ...(truncated ? { truncated } : {}),
      };
    },
  });
}

function droppedScope(since: number | undefined): ExportData['droppedFrom'] {
  return since === undefined ? 'session' : 'cursor';
}

/**
 * What a plain export has already lost.
 *
 * An omitted cursor starts at the oldest record still held, so a read finds nothing
 * skipped however much went before it, and a file missing the start of a run would
 * not say so. Given a cursor, the read itself reports what was skipped after it.
 */
function lostBeforeExport(
  deps: TelemetryToolDeps,
  sessionId: string,
  since: number | undefined,
): number {
  return since === undefined ? deps.telemetry.status(sessionId).dropped : 0;
}

function droppedText(data: ExportData): string {
  if (data.dropped === 0) return '';
  const whose = data.droppedFrom === 'session' ? 'of this session' : 'after sinceSample';
  return ` ${data.dropped} record(s) ${whose} had been overwritten and are not in this file.`;
}

/**
 * Paged like the CSV, and the accumulator keeps what it holds bounded, so a full
 * buffer at the largest capacity costs no more than a small one. There is no await
 * until the file is written, so the session cannot be swept part way.
 */
async function exportReport(
  deps: TelemetryToolDeps,
  sessionId: string,
  since: number | undefined,
  file: string,
): Promise<ExportData> {
  const { channels, units } = deps.telemetry.retained(sessionId, since, 1);
  const end = deps.telemetry.status(sessionId).cursor;
  const report = new ReportAccumulator();
  let cursor = since;
  let dropped = lostBeforeExport(deps, sessionId, since);
  let parser: TelemetryReadResult['parser'] = 'csv';
  for (;;) {
    const page = deps.telemetry.read(sessionId, cursor, EXPORT_PAGE_RECORDS);
    parser = page.parser;
    dropped += page.dropped;
    for (const sample of page.samples) report.addSample(sample.t, sample.values);
    for (const line of page.lines ?? []) report.addLine(line);
    if (page.cursor >= end || page.cursor === cursor) break;
    cursor = page.cursor;
  }
  if (report.samples === 0 && report.lineCount === 0) {
    throw new EmbeddedError('INVALID_ARGUMENT', 'There are no samples to export yet.', {
      remediation: [
        'Wait for the board to print numeric lines, check with telemetry_read, then export again.',
      ],
    });
  }
  const html = renderReport(
    report.build({
      facts: { sessionId, parser, ...sessionFacts(deps, sessionId) },
      channels,
      units: units ?? {},
      dropped,
    }),
  );
  const created = await createInsideRoots(file, deps.config.projectRoots, {
    label: 'export file',
  });
  try {
    await created.handle.writeFile(html, 'utf8');
  } finally {
    await created.handle.close();
  }
  return {
    sessionId,
    format: 'html',
    path: created.path,
    samples: report.samples,
    channels,
    bytes: Buffer.byteLength(html),
    dropped,
    droppedFrom: droppedScope(since),
  };
}

/** Absent once the session has been swept: the report then says "unknown". */
function sessionFacts(
  deps: TelemetryToolDeps,
  sessionId: string,
): { label?: string; port?: string; baud?: number } {
  const info = deps.sessions?.list().find((s) => s.sessionId === sessionId);
  if (!info) return {};
  return {
    port: info.port,
    baud: info.baud,
    ...(info.label !== undefined ? { label: info.label } : {}),
  };
}
