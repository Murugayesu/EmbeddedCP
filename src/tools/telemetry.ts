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
import { EmbeddedError } from '../core/errors.js';
import { createInsideRoots, resolveInsideRoots } from '../core/paths.js';
import type { SerialSessionManager } from '../core/serial/types.js';
import type {
  RecordingStatus,
  TelemetryReadResult,
  TelemetryRecorders,
  TelemetryStatus,
  TelemetryWaitOptions,
} from '../core/telemetry/index.js';
import { reportFromBuffer, samplesToCsv, type TelemetryHub } from '../core/telemetry/index.js';
import type { ToolRegistrar } from '../mcp/registrar.js';
import { captureWith } from './dashboard.js';
import {
  RECORD_CONFIRM_HINT,
  RECORD_TO,
  recordingSentence,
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
}

type StartData = TelemetryStatus & { recording?: RecordingStatus };
type StopData = TelemetryStatus & { recording?: RecordingStatus };
type ReadData = TelemetryReadResult & { warnings?: string[] };

const PARSER = z.enum(['csv', 'labelled', 'json']);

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
      'per channel. Pass recordTo to also save everything to disk as it arrives, which is not ' +
      `limited by the read buffer. ${SECRETS_WARNING}`,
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
    }),
    summarize: (data: StartData) => {
      const parser = data.parser ?? 'detecting';
      return [
        `Telemetry for ${data.sessionId} is ${data.running ? 'running' : 'stopped'}, parser: ${parser}.`,
        `Read samples with telemetry_read using sessionId ${data.sessionId}.`,
        ...(data.recording ? [recordingSentence(data.recording)] : []),
      ].join('\n');
    },
    handler: async (args): Promise<StartData> => {
      const options: Parameters<TelemetryHub['start']>[1] = {};
      if (args.parser !== undefined) options.parser = args.parser;
      if (args.channelNames !== undefined) options.channelNames = args.channelNames;
      if (args.recordTo === undefined) return deps.telemetry.start(args.sessionId, options);

      const recorders = requireRecorders(deps.recorders);
      const dir = await resolveRecordTo(args.recordTo, deps.config);
      // Before touching the parser, so a refusal changes nothing.
      recorders.check(args.sessionId, dir);
      // Default options would reset a parser the user forced, so they are only applied when given.
      if (options.parser !== undefined || options.channelNames !== undefined) {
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
    handler: async (args): Promise<ReadData> => {
      const options: TelemetryWaitOptions = { maxChars: deps.config.limits.maxResultChars };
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
    description:
      "Stops parsing a session's lines into samples. The samples already captured stay " +
      'readable with telemetry_read and exportable with telemetry_export. The serial session ' +
      'itself stays open; close it with serial_close. If the session was recording (recordTo), ' +
      'this finishes the recording and returns the CSV and report paths.',
    annotations: { readOnlyHint: false, idempotentHint: true },
    input: z.object({ sessionId: z.string() }),
    summarize: (data: StopData) =>
      [
        `Telemetry for ${data.sessionId} is stopped at record cursor ${data.cursor}.`,
        `Channels: ${data.channels.length > 0 ? data.channels.join(', ') : 'none detected'}. ` +
          `${data.logLines} line(s) were not numeric.`,
        'The buffer stays readable with telemetry_read and exportable with telemetry_export.',
        ...recordingLines(data.recording),
      ].join('\n'),
    handler: async (args): Promise<StopData> => {
      let status: TelemetryStatus | undefined;
      let failure: unknown;
      try {
        status = deps.telemetry.stop(args.sessionId);
      } catch (err) {
        failure = err;
      }
      const recording = await deps.recorders?.stop(args.sessionId);
      if (status) return recording ? { ...status, recording } : status;
      // A session that has ended is unknown to the hub, but its recording still has paths to give.
      if (
        !recording ||
        !(failure instanceof EmbeddedError) ||
        failure.code !== 'SESSION_NOT_FOUND'
      ) {
        throw failure;
      }
      return {
        sessionId: args.sessionId,
        running: false,
        forced: false,
        channels: [],
        cursor: 0,
        dropped: 0,
        logLines: 0,
        capacity: 0,
        recording,
      };
    },
  });

  reg.tool({
    name: 'telemetry_export',
    title: 'Export telemetry to CSV or an HTML report',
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
          'Where to write, ending in .csv (or .html for format html), inside a project directory.',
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
      (data.dropped > 0 ? ` ${data.dropped} earlier record(s) had been overwritten.` : ''),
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
      const file = await resolveInsideRoots(args.path, deps.config.projectRoots, {
        label: 'export file',
        mustExist: false,
      });
      const { samples, channels, dropped, units } = deps.telemetry.retained(
        args.sessionId,
        args.sinceSample,
      );
      // Same tick as `retained`, so the lines cover the same records as the samples.
      const window = deps.telemetry.read(
        args.sessionId,
        args.sinceSample,
        deps.telemetry.status(args.sessionId).capacity,
      );
      const lines = window.lines ?? [];
      if (samples.length === 0 && (format === 'csv' || lines.length === 0)) {
        throw new EmbeddedError('INVALID_ARGUMENT', 'There are no samples to export yet.', {
          remediation: [
            'Wait for the board to print numeric lines, check with telemetry_read, then export again.',
          ],
        });
      }
      const content =
        format === 'html'
          ? renderReport(
              reportFromBuffer({
                facts: {
                  sessionId: args.sessionId,
                  parser: window.parser,
                  ...sessionFacts(deps, args.sessionId),
                },
                channels,
                units: units ?? {},
                dropped,
                samples,
                lines,
              }),
            )
          : samplesToCsv(samples, channels, units);
      const created = await createInsideRoots(file, deps.config.projectRoots, {
        label: 'export file',
      });
      try {
        await created.handle.writeFile(content, 'utf8');
      } finally {
        await created.handle.close();
      }
      return {
        sessionId: args.sessionId,
        format,
        path: created.path,
        samples: samples.length,
        channels,
        bytes: Buffer.byteLength(content),
        dropped,
      };
    },
  });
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
