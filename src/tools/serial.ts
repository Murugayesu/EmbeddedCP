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
import type {
  SerialOpenOptions,
  SerialReadResult,
  SerialSessionManager,
  SessionInfo,
} from '../core/serial/types.js';
import type { TelemetryHub } from '../core/telemetry/index.js';
import type { ToolRegistrar } from '../mcp/registrar.js';

export interface SerialToolDeps {
  sessions: SerialSessionManager;
  config: Config;
  telemetry?: TelemetryHub;
}

interface OpenData {
  session?: SessionInfo;
  /** False only when the caller asked for DTR to stay low, which avoids the reset. */
  resetLikely?: boolean;
  dryRun?: { port: string; baud: number; dtr?: boolean; rts?: boolean; telemetry?: boolean };
  telemetry?: boolean;
}

interface WriteData {
  sessionId: string;
  bytes: number;
  dryRun?: { sessionId: string; payload: string; hex: boolean };
}

interface CloseData {
  sessionId: string;
  state: 'closed';
}

interface ListData {
  sessions: SessionInfo[];
}

const NEWLINE = z.enum(['lf', 'crlf', 'cr', 'none']);

export function registerSerialTools(reg: ToolRegistrar, deps: SerialToolDeps): void {
  reg.tool({
    name: 'serial_open',
    title: 'Open a serial session',
    description:
      'Opens a buffered serial session on a port and returns its id. Output is retained from ' +
      'this moment, so read it afterwards with serial_read. Opening a port asserts DTR, which ' +
      'resets most Arduino and ESP32 boards: expect the log to start at a fresh boot. Pass ' +
      'dtr: false to open without resetting the board.',
    destructive: 'normal',
    input: z.object({
      port: z
        .string()
        .optional()
        .describe('Port path from port_list, e.g. /dev/cu.usbmodem1101 or COM7.'),
      baud: z.number().int().min(300).max(4_000_000).optional().describe('Defaults to 115200.'),
      dtr: z.boolean().optional().describe('Assert DTR on open. False avoids resetting the board.'),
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
    }),
    summarize: (data: OpenData) => {
      if (data.dryRun) {
        return `Would open ${data.dryRun.port} at ${data.dryRun.baud} baud. Nothing was opened.`;
      }
      const session = data.session;
      if (!session) return 'No session was opened.';
      return [
        `Session ${session.sessionId} is open on ${session.port} at ${session.baud} baud.`,
        `Read from it with serial_read using sessionId ${session.sessionId}.`,
        ...(data.telemetry
          ? ['Telemetry is running. Read samples with telemetry_read using the same sessionId.']
          : []),
        ...(data.resetLikely
          ? [
              'Opening the port usually resets a board with a USB-serial chip; native USB boards keep running.',
            ]
          : []),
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
      const baud = args.baud ?? deps.config.defaults.baud;
      if (isDryRun(args)) {
        const plan: NonNullable<OpenData['dryRun']> = { port, baud };
        if (args.dtr !== undefined) plan.dtr = args.dtr;
        if (args.rts !== undefined) plan.rts = args.rts;
        if (args.telemetry === true) plan.telemetry = true;
        return { dryRun: plan };
      }

      const options: SerialOpenOptions = { baud };
      if (args.dtr !== undefined) options.dtr = args.dtr;
      if (args.rts !== undefined) options.rts = args.rts;
      if (args.newline !== undefined) options.newline = args.newline;
      if (args.encoding !== undefined) options.encoding = args.encoding;
      if (args.label !== undefined) options.label = args.label;
      const session = await deps.sessions.open(port, options);
      // No await may sit between open and start, or a data event could land
      // before the parser is attached and the first line would be lost.
      if (args.telemetry === true && deps.telemetry) deps.telemetry.start(session.sessionId);
      return {
        session,
        ...(args.telemetry === true ? { telemetry: true } : {}),
        // DTR is asserted on open unless asked otherwise, and on most boards it
        // is wired to reset, so the caller should expect a fresh boot log.
        resetLikely: args.dtr !== false,
      };
    },
  });

  reg.tool({
    name: 'serial_read',
    title: 'Read from a serial session',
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
    description:
      'Sends text to the board over an open session, appending the session line ending unless ' +
      'newline says otherwise. Marked destructive because a board acts on what it receives: a ' +
      'command sent to a bootloader or a shell can erase flash or change configuration.',
    destructive: 'normal',
    input: z.object({
      sessionId: z.string(),
      data: z.string().max(8192).describe('Text to send, or hex digits when hex is true.'),
      newline: NEWLINE.optional().describe('Overrides the line ending for this call only.'),
      hex: z.boolean().optional().describe('Treat data as hex bytes, e.g. "48 65 6c 6c 6f".'),
    }),
    summarize: (data: WriteData) => {
      if (data.dryRun) {
        return `Would send ${data.dryRun.payload} to ${data.dryRun.sessionId}. Nothing was sent.`;
      }
      return `Sent ${data.bytes} bytes to ${data.sessionId}.`;
    },
    handler: async (args): Promise<WriteData> => {
      if (isDryRun(args)) {
        return {
          sessionId: args.sessionId,
          bytes: 0,
          dryRun: { sessionId: args.sessionId, payload: args.data, hex: args.hex ?? false },
        };
      }
      const options: { newline?: (typeof NEWLINE)['options'][number]; hex?: boolean } = {};
      if (args.newline !== undefined) options.newline = args.newline;
      if (args.hex !== undefined) options.hex = args.hex;
      const { bytes } = await deps.sessions.write(args.sessionId, args.data, options);
      return { sessionId: args.sessionId, bytes };
    },
  });

  reg.tool({
    name: 'serial_close',
    title: 'Close a serial session',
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
 * The registrar adds `dryRun` to a destructive tool's schema after the tool has
 * declared its own input, so it is read off the raw arguments rather than typed.
 */
function isDryRun(args: unknown): boolean {
  return (
    typeof args === 'object' && args !== null && (args as { dryRun?: unknown }).dryRun === true
  );
}
