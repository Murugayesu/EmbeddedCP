/**
 * The serial monitor, shaped for a request-response protocol.
 *
 * A model cannot hold a stream open, so it holds a cursor instead: `serial_read`
 * returns everything since the offset it was given and hands back the next one.
 * That is why `serial_open` returns a session rather than output, and why a
 * read can long-poll — waiting inside one call is far cheaper than a model
 * calling the same tool forty times while a board boots.
 */

import { z } from 'zod';
import type { Config } from '../core/config/schema.js';
import { EmbeddedError } from '../core/errors.js';
import { portKey } from '../core/os/ports.js';
import type { SerialPortEnumerator } from '../core/serial/enumerator.js';
import { openResetRisk } from '../core/serial/open-reset.js';
import type {
  SerialOpenOptions,
  SerialReadResult,
  SerialSessionManager,
  SessionInfo,
} from '../core/serial/types.js';
import { type UsbLink, usbLink } from '../core/serial/usb-ids.js';
import {
  MAX_RECORD_CAPACITY,
  type RecordingStatus,
  type TelemetryHub,
  type TelemetryRecorders,
} from '../core/telemetry/index.js';
import type { ToolRegistrar } from '../mcp/registrar.js';
import {
  RECORD_TO,
  recordingSentence,
  requireRecorders,
  resolveRecordTo,
  SECRETS_WARNING,
} from './recording.js';

export interface SerialToolDeps {
  sessions: SerialSessionManager;
  config: Config;
  telemetry?: TelemetryHub;
  recorders?: TelemetryRecorders;
  /** Used to read the port's USB identity, which decides whether opening resets the board. */
  enumerator?: Pick<SerialPortEnumerator, 'list'>;
}

/** A hung platform probe must not hang serial_open. */
const LOOKUP_TIMEOUT_MS = 1500;

interface OpenData {
  session?: SessionInfo;
  /** Whether opening resets the board: true, false, or 'unknown' when it cannot be told. */
  resetLikely?: boolean | 'unknown';
  /** A sentence explaining resetLikely, written to be quoted to a person. */
  resetReason?: string;
  dryRun?: {
    port: string;
    baud: number;
    dtr?: boolean;
    rts?: boolean;
    telemetry?: boolean;
    /** The folder a recording would go to. Nothing is created by a dry run. */
    recordTo?: string;
    telemetryCapacity?: number;
    resetLikely: boolean | 'unknown';
    resetReason: string;
  };
  telemetry?: boolean;
  recording?: RecordingStatus;
  /** The session is open but its recording could not start: it is not closed, so the id is not lost. */
  recordingError?: string;
}

interface WriteData {
  sessionId: string;
  bytes: number;
  dryRun?: { sessionId: string; payload: string; hex: boolean; newline: string };
}

interface CloseData {
  sessionId: string;
  state: 'closed';
}

interface ListData {
  sessions: SessionInfo[];
}

const NEWLINE = z.enum(['lf', 'crlf', 'cr', 'none']);
const SESSION_INFO_OUTPUT = z.object({
  sessionId: z.string(),
  port: z.string(),
  portKey: z.string(),
  state: z.enum(['open', 'suspended', 'closed', 'error']),
  baud: z.number(),
  openedAt: z.number(),
  lastDataAt: z.number().optional(),
  cursor: z.number(),
  bytesTotal: z.number(),
  label: z.string().optional(),
});

export function registerSerialTools(reg: ToolRegistrar, deps: SerialToolDeps): void {
  reg.tool({
    name: 'serial_open',
    title: 'Open a serial session',
    output: z.object({
      session: SESSION_INFO_OUTPUT.optional(),
      resetLikely: z.union([z.boolean(), z.literal('unknown')]).optional(),
      resetReason: z.string().optional(),
      dryRun: z
        .object({
          port: z.string(),
          baud: z.number(),
          dtr: z.boolean().optional(),
          rts: z.boolean().optional(),
          telemetry: z.boolean().optional(),
          recordTo: z.string().optional(),
          telemetryCapacity: z.number().optional(),
          resetLikely: z.union([z.boolean(), z.literal('unknown')]),
          resetReason: z.string(),
        })
        .optional(),
      telemetry: z.boolean().optional(),
      recording: z
        .object({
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
        })
        .optional(),
      recordingError: z.string().optional(),
    }),
    description:
      'Opens a buffered serial session on a port and returns its id. Output is retained from ' +
      'this moment, so read it afterwards with serial_read. Opening a port asserts DTR, which ' +
      'resets most Arduino and ESP32 boards: expect the log to start at a fresh boot. dtr: false ' +
      'only helps on boards behind a USB-to-UART bridge. It does not avoid a reset on ' +
      'USB-Serial-JTAG (ESP32-C3/S3/C6/H2) or native USB CDC boards. The result says whether a ' +
      'reset is likely. With telemetry: true, recordTo also saves every sample and line to a CSV ' +
      `and a report. ${SECRETS_WARNING}`,
    destructive: 'normal',
    // Opening is the usual `normal` action; only recordTo, which writes files, is gated as `local`.
    tierForCall: (args) => (args.recordTo !== undefined ? 'local' : 'normal'),
    confirmHint:
      'Opening a port can reset the board, and recordTo writes a CSV and a report into that folder.',
    input: z.object({
      port: z
        .string()
        .optional()
        .describe('Port path from port_list, e.g. /dev/cu.usbmodem1101 or COM7.'),
      baud: z.number().int().min(300).max(4_000_000).optional().describe('Defaults to 115200.'),
      dtr: z
        .boolean()
        .optional()
        .describe(
          'Assert DTR on open. False stops a USB-to-UART bridge resetting the board, but not a ' +
            'USB-Serial-JTAG or native USB board.',
        ),
      rts: z.boolean().optional().describe('Assert RTS on open. Drives EN on many ESP32 boards.'),
      newline: NEWLINE.optional().describe('Line ending appended by serial_write. Defaults to lf.'),
      encoding: z.enum(['utf8', 'latin1', 'hex']).optional(),
      label: z.string().max(80).optional().describe('A name for this session in serial_list.'),
      telemetry: z
        .boolean()
        .optional()
        .describe(
          'Start parsing numeric telemetry from the first line, so boot-time samples are not ' +
            'missed. Use telemetry_start to force a parser or name channels.',
        ),
      recordTo: RECORD_TO,
      telemetryCapacity: z
        .number()
        .int()
        .min(1)
        .max(MAX_RECORD_CAPACITY)
        .optional()
        .describe(
          'With telemetry: true, the most records to retain. Defaults to 10000, at most 1000000.',
        ),
    }),
    summarize: (data: OpenData) => {
      if (data.dryRun) {
        const plan = data.dryRun;
        return [
          `Would open ${plan.port} at ${plan.baud} baud. Nothing was opened.`,
          ...(plan.recordTo ? [`Would record to ${plan.recordTo}. Nothing was created.`] : []),
          ...(plan.resetLikely === false ? [] : [plan.resetReason]),
        ].join('\n');
      }
      const session = data.session;
      if (!session) return 'No session was opened.';
      return [
        `Session ${session.sessionId} is open on ${session.port} at ${session.baud} baud.`,
        `Read from it with serial_read using sessionId ${session.sessionId}.`,
        ...(data.telemetry
          ? ['Telemetry is running. Read samples with telemetry_read using the same sessionId.']
          : []),
        ...(data.recording ? [recordingSentence(data.recording)] : []),
        ...(data.recordingError ? [`WARNING: ${data.recordingError}`] : []),
        ...(data.resetLikely !== false && data.resetReason ? [data.resetReason] : []),
      ].join('\n');
    },
    handler: async (args): Promise<OpenData> => {
      const port = args.port ?? deps.config.defaults.port;
      if (port === undefined) {
        throw new EmbeddedError('INVALID_ARGUMENT', 'No port was given and none is configured.', {
          remediation: [
            'Call port_list and pass one of the paths it reports as `port`.',
            'Or set a default with EMBEDDED_MCP_DEFAULT_PORT.',
          ],
        });
      }
      if (args.telemetry === true && deps.telemetry === undefined) {
        throw new EmbeddedError('INVALID_ARGUMENT', 'Telemetry is not available on this server.', {
          remediation: [
            'Call serial_open without `telemetry`, then read the raw lines with serial_read.',
          ],
        });
      }
      if (args.telemetryCapacity !== undefined && args.telemetry !== true) {
        throw new EmbeddedError(
          'INVALID_ARGUMENT',
          '`telemetryCapacity` needs `telemetry: true`.',
          {
            remediation: ['Pass telemetry: true as well, or leave telemetryCapacity out.'],
          },
        );
      }
      if (args.recordTo !== undefined && args.telemetry !== true) {
        throw new EmbeddedError('INVALID_ARGUMENT', 'recordTo needs telemetry: true.', {
          remediation: [
            'Call serial_open again with telemetry: true and recordTo, or open without recordTo.',
          ],
        });
      }
      // Checked before the port is touched, so a bad folder cannot leave a session the model never hears about.
      let recordDir: string | undefined;
      if (args.recordTo !== undefined) {
        requireRecorders(deps.recorders);
        recordDir = await resolveRecordTo(args.recordTo, deps.config);
      }
      const baud = args.baud ?? deps.config.defaults.baud;
      // Before the open: a native USB board can leave the bus when it resets, and
      // a lookup afterwards would then miss it.
      const risk = openResetRisk(await lookupLink(deps.enumerator, port), args.dtr);
      if (isDryRun(args)) {
        const plan: NonNullable<OpenData['dryRun']> = {
          port,
          baud,
          resetLikely: risk.resetLikely,
          resetReason: risk.reason,
        };
        if (args.dtr !== undefined) plan.dtr = args.dtr;
        if (args.rts !== undefined) plan.rts = args.rts;
        if (args.telemetry === true) plan.telemetry = true;
        if (recordDir !== undefined) plan.recordTo = recordDir;
        if (args.telemetryCapacity !== undefined) plan.telemetryCapacity = args.telemetryCapacity;
        return { dryRun: plan };
      }

      const options: SerialOpenOptions = { baud };
      if (args.dtr !== undefined) options.dtr = args.dtr;
      if (args.rts !== undefined) options.rts = args.rts;
      if (args.newline !== undefined) options.newline = args.newline;
      if (args.encoding !== undefined) options.encoding = args.encoding;
      if (args.label !== undefined) options.label = args.label;
      const session = await deps.sessions.open(port, options);
      // No await may sit between open, start and the recording, or a data event could land
      // before the parser is attached and the first line would be lost.
      if (args.telemetry === true && deps.telemetry) {
        deps.telemetry.start(
          session.sessionId,
          args.telemetryCapacity === undefined ? {} : { capacity: args.telemetryCapacity },
        );
      }
      const result: OpenData = {
        session,
        ...(args.telemetry === true ? { telemetry: true } : {}),
        resetLikely: risk.resetLikely,
        resetReason: risk.reason,
      };
      if (recordDir !== undefined && deps.recorders) {
        try {
          result.recording = await deps.recorders.start(session.sessionId, recordDir);
        } catch (err) {
          result.recordingError = `Recording could not start: ${err instanceof Error ? err.message : String(err)}`;
        }
      }
      return result;
    },
  });

  reg.tool({
    name: 'serial_read',
    title: 'Read from a serial session',
    output: z.object({
      sessionId: z.string(),
      cursor: z.number(),
      lines: z.array(z.string()),
      partial: z.string(),
      dropped: z.number(),
      matched: z.object({ pattern: z.string(), line: z.string() }).optional(),
      state: z.enum(['open', 'suspended', 'closed', 'error']),
      events: z.array(
        z.object({
          at: z.number(),
          type: z.enum(['opened', 'suspended', 'resumed', 'closed', 'error', 'disconnected']),
          detail: z.string().optional(),
        }),
      ),
    }),
    description:
      'Returns everything received since a cursor, as complete lines plus any trailing ' +
      'fragment. Pass the returned cursor back as sinceCursor to continue without gaps or ' +
      'repeats. Use waitMs to wait for output instead of polling, and until to return as soon ' +
      'as a line matches a regular expression. A non-zero `dropped` count means the board ' +
      'produced more than the buffer holds and that much output was lost.',
    input: z.object({
      sessionId: z.string().describe('From serial_open or serial_list.'),
      sinceCursor: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe('The cursor from the previous read. Omit to read what is buffered.'),
      maxBytes: z.number().int().min(1).max(1_000_000).optional(),
      waitMs: z
        .number()
        .int()
        .min(0)
        .max(30_000)
        .optional()
        .describe('Wait up to this long for new output before returning. Capped at 30000.'),
      until: z
        .string()
        .max(200)
        .optional()
        .describe('Regular expression; returns as soon as a complete line matches it.'),
    }),
    summarize: (data: SerialReadResult) => {
      const head = [`Session ${data.sessionId} (${data.state}), next cursor ${data.cursor}.`];
      if (data.dropped > 0) {
        head.push(`${data.dropped} bytes were lost before this read: the buffer wrapped.`);
      }
      if (data.matched) head.push(`Matched /${data.matched.pattern}/ on: ${data.matched.line}`);
      for (const event of data.events) head.push(`[${event.type}] ${event.detail ?? ''}`.trim());
      if (data.lines.length === 0 && data.partial.length === 0) {
        head.push('No new output.');
        return head.join('\n');
      }
      return [...head, '', ...data.lines, ...(data.partial ? [`${data.partial} (partial)`] : [])]
        .join('\n')
        .trimEnd();
    },
    handler: async (args): Promise<SerialReadResult> => {
      const options: Parameters<SerialSessionManager['read']>[1] = {};
      if (args.sinceCursor !== undefined) options.sinceCursor = args.sinceCursor;
      if (args.maxBytes !== undefined) options.maxBytes = args.maxBytes;
      if (args.waitMs !== undefined) options.waitMs = args.waitMs;
      if (args.until !== undefined) options.until = args.until;
      return deps.sessions.read(args.sessionId, options);
    },
  });

  reg.tool({
    name: 'serial_write',
    title: 'Write to a serial session',
    output: z.object({
      sessionId: z.string(),
      bytes: z.number(),
      dryRun: z
        .object({
          sessionId: z.string(),
          payload: z.string(),
          hex: z.boolean(),
          newline: z.string(),
        })
        .optional(),
    }),
    description:
      'Sends text to the board over an open session, appending the session line ending unless ' +
      'newline says otherwise. Marked destructive because a board acts on what it receives: a ' +
      'command sent to a bootloader or a shell can erase flash or change configuration. ' +
      'Call with dryRun: true to preview, then confirm: true to send.',
    destructive: 'high',
    confirmHint: 'Serial input can be an arbitrary command to a bootloader or shell.',
    input: z.object({
      sessionId: z.string(),
      data: z.string().max(8192).describe('Text to send, or hex digits when hex is true.'),
      newline: NEWLINE.optional().describe('Overrides the line ending for this call only.'),
      hex: z.boolean().optional().describe('Treat data as hex bytes, e.g. "48 65 6c 6c 6f".'),
    }),
    summarize: (data: WriteData) => {
      if (data.dryRun) {
        const plan = data.dryRun;
        return `Would send ${plan.hex ? 'hex bytes' : 'text'} ${JSON.stringify(plan.payload)} to ${plan.sessionId}${plan.hex ? '' : ` with ${plan.newline} line ending`}. Nothing was sent.`;
      }
      return `Sent ${data.bytes} bytes to ${data.sessionId}.`;
    },
    handler: async (args): Promise<WriteData> => {
      const options: { newline?: (typeof NEWLINE)['options'][number]; hex?: boolean } = {};
      if (args.newline !== undefined) options.newline = args.newline;
      if (args.hex !== undefined) options.hex = args.hex;
      if (isDryRun(args)) {
        const { payload, newline } = deps.sessions.prepareWrite(args.sessionId, args.data, options);
        return {
          sessionId: args.sessionId,
          bytes: 0,
          dryRun: {
            sessionId: args.sessionId,
            payload: args.hex ? payload.toString('hex') : payload.toString('utf8'),
            hex: args.hex ?? false,
            newline,
          },
        };
      }
      const { bytes } = await deps.sessions.write(args.sessionId, args.data, options);
      return { sessionId: args.sessionId, bytes };
    },
  });

  reg.tool({
    name: 'serial_close',
    title: 'Close a serial session',
    output: z.object({ sessionId: z.string(), state: z.literal('closed') }),
    description:
      'Closes a session and releases the port. Buffered output stays readable for a while ' +
      'afterwards, so a final serial_read still works. Close sessions when finished: an open ' +
      'one blocks the next upload to that board.',
    // Not read-only, but nothing about releasing a port warrants a confirmation
    // prompt, so the hints are corrected rather than the tier raised.
    annotations: { readOnlyHint: false, idempotentHint: true },
    input: z.object({ sessionId: z.string() }),
    summarize: (data: CloseData) => `Session ${data.sessionId} is closed and the port is free.`,
    handler: async (args): Promise<CloseData> => {
      await deps.sessions.close(args.sessionId);
      return { sessionId: args.sessionId, state: 'closed' };
    },
  });

  reg.tool({
    name: 'serial_list',
    title: 'List serial sessions',
    output: z.object({ sessions: z.array(SESSION_INFO_OUTPUT) }),
    description:
      'Lists the serial sessions this server holds, with the port, state and cursor of each. ' +
      'A suspended session is one that was set aside so a flash could use the port.',
    input: z.object({}),
    summarize: (data: ListData) => {
      if (data.sessions.length === 0) return 'No serial sessions are open.';
      const rows = data.sessions.map((s) => {
        const label = s.label ? ` "${s.label}"` : '';
        return `- ${s.sessionId}${label} — ${s.port} @ ${s.baud} — ${s.state}, cursor ${s.cursor}`;
      });
      return [`${data.sessions.length} serial session(s):`, ...rows].join('\n');
    },
    handler: async (): Promise<ListData> => ({ sessions: deps.sessions.list() }),
  });
}

/**
 * Never throws and never waits past the timeout: failing to identify a port only
 * costs precision in the reset warning, and must not stop the open.
 */
async function lookupLink(
  enumerator: SerialToolDeps['enumerator'],
  port: string,
): Promise<UsbLink> {
  if (!enumerator) return 'unknown';
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeout = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), LOOKUP_TIMEOUT_MS);
    });
    const entries = await Promise.race([enumerator.list({ includeAll: true }), timeout]);
    const wanted = portKey(port);
    const entry = entries?.find(
      (e) => e.key === wanted || (e.aliases ?? []).some((alias) => portKey(alias) === wanted),
    );
    return entry ? usbLink(entry.vendorId, entry.productId) : 'unknown';
  } catch {
    return 'unknown';
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The registrar adds `dryRun` to a destructive tool's schema after the tool has
 * declared its own input, so it is read off the raw arguments rather than typed.
 */
function isDryRun(args: unknown): boolean {
  return (
    typeof args === 'object' && args !== null && (args as { dryRun?: unknown }).dryRun === true
  );
}
