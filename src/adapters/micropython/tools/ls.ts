/**
 * Listing files on a board, over serial or on a CircuitPython drive.
 *
 * Like `mpy_info`, the serial path has to stop any running program to reach the
 * REPL, so the annotation does not claim to be read-only.
 */

import { z } from 'zod';
import type { ToolRegistrar } from '../../../mcp/registrar.js';
import { assertRemotePath, lsArgv } from '../argv.js';
import { listVolume } from '../drive.js';
import type { RemoteEntry } from '../parse.js';
import { parseLs } from '../parse.js';
import type { MpyToolDeps, SuspendedSession } from './common.js';
import {
  driveField,
  formatBytes,
  holdPort,
  portField,
  readVolume,
  resolvePort,
  stateAfterRelease,
  summarizeSessions,
} from './common.js';

const LS_TIMEOUT_MS = 25_000;

interface LsEntry {
  name: string;
  isDirectory: boolean;
  /** Absent for a drive listing, which reads names only. */
  sizeBytes?: number;
}

interface LsData {
  via: 'mpremote' | 'drive';
  target: string;
  path: string;
  entries: LsEntry[];
  notes: string[];
  suspendedSessions?: SuspendedSession[];
}

export function registerLsTool(reg: ToolRegistrar, deps: MpyToolDeps): void {
  reg.tool({
    name: 'mpy_ls',
    title: 'List files on a MicroPython or CircuitPython board',
    output: z.object({
      via: z.enum(['mpremote', 'drive']),
      target: z.string(),
      path: z.string(),
      entries: z.array(
        z.object({
          name: z.string(),
          isDirectory: z.boolean(),
          sizeBytes: z.number().optional(),
        }),
      ),
      notes: z.array(z.string()),
      suspendedSessions: z
        .array(
          z.object({
            sessionId: z.string(),
            stateAfter: z.string(),
          }),
        )
        .optional(),
    }),
    description:
      'Lists a directory on the board. Over a serial port this stops any running program, such ' +
      'as main.py, and does not restart it. A mounted CIRCUITPY drive is listed without ' +
      'disturbing the board.',
    input: z.object({
      path: z
        .string()
        .optional()
        .describe("Directory on the board, e.g. /lib. Default: the board's current directory."),
      port: portField,
      drive: driveField,
    }),
    annotations: { readOnlyHint: false, destructiveHint: false },
    summarize: (data: LsData) => summarizeLs(data),
    handler: async (args, tool): Promise<LsData> => {
      const path = assertRemotePath(args.path ?? '', 'path');
      const volume = await readVolume(deps, args);
      if (volume) {
        return {
          via: 'drive',
          target: volume.path,
          path,
          entries: await listVolume(deps.ctx.os, volume.path, path, deps.drive),
          // Said aloud because the caller named nothing: a second board that mounts
          // later as `CIRCUITPY 1` must not be mistaken for the one listed here.
          notes:
            args.drive === undefined
              ? [`Listed the only CircuitPython drive mounted, ${volume.path}.`]
              : [],
        };
      }

      const cli = await deps.runtime.require();
      const { port } = await resolvePort(deps, cli, args.port, {
        dryRun: false,
        signal: tool.signal,
      });
      if (port === undefined) throw new Error('resolvePort returned no port outside a dry run');

      const lease = await holdPort(deps, port, 'probe');
      let stdout: string;
      try {
        ({ stdout } = await deps.runtime.run(cli, lsArgv(port, path), {
          timeoutMs: LS_TIMEOUT_MS,
          signal: tool.signal,
          operation: 'file listing',
          port,
        }));
      } finally {
        await lease.release();
      }

      const entries: RemoteEntry[] = parseLs(stdout);
      const data: LsData = {
        via: 'mpremote',
        target: port,
        path,
        entries,
        notes: ['Any program that was running on the board has been stopped.'],
      };
      if (lease.suspendedSessions.length > 0) {
        data.suspendedSessions = stateAfterRelease(deps, lease.suspendedSessions);
      }
      return data;
    },
  });
}

function summarizeLs(data: LsData): string {
  const where = `${data.target}:${data.path === '' ? '.' : data.path}`;
  const lines = data.entries.map((e) => {
    const size = e.sizeBytes === undefined || e.isDirectory ? '' : ` (${formatBytes(e.sizeBytes)})`;
    return `- ${e.name}${e.isDirectory ? '/' : ''}${size}`;
  });
  return [
    data.entries.length === 0
      ? `${where} is empty.`
      : `${data.entries.length} item(s) in ${where}:`,
    ...lines,
    ...data.notes,
    ...summarizeSessions(data.suspendedSessions),
  ].join('\n');
}
