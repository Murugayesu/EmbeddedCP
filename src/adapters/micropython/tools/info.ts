/**
 * What is this board running?
 *
 * Reading from a MicroPython board is not passive, and the tool says so.
 * mpremote has to reach the REPL, which means sending Ctrl-C to whatever is
 * running, and nothing restarts that program afterwards. That is why this tool
 * is annotated not-read-only even though its tier is `none`.
 */

import { z } from 'zod';
import type { ToolRegistrar } from '../../../mcp/registrar.js';
import { infoArgv } from '../argv.js';
import type { CircuitPyVolume } from '../drive.js';
import { detectVolumes } from '../drive.js';
import type { BoardInfo } from '../parse.js';
import { parseBoardInfo } from '../parse.js';
import type { MpyToolDeps, SuspendedSession } from './common.js';
import {
  candidatePorts,
  formatBytes,
  holdPort,
  portField,
  resolvePort,
  stateAfterRelease,
  summarizeSessions,
} from './common.js';

const INFO_TIMEOUT_MS = 25_000;

const INTERRUPT_NOTE =
  'Any program that was running, such as main.py, has been stopped and stays stopped until the ' +
  'board is reset.';

interface InfoData {
  via: 'mpremote' | 'none';
  port?: string;
  /** Ports to choose from, when none was named. Listed without opening any. */
  candidatePorts?: string[];
  board?: BoardInfo;
  circuitPython: CircuitPyVolume[];
  notes: string[];
  suspendedSessions?: SuspendedSession[];
}

export function registerInfoTool(reg: ToolRegistrar, deps: MpyToolDeps): void {
  reg.tool({
    name: 'mpy_info',
    title: 'Identify a MicroPython or CircuitPython board',
    output: z.object({
      via: z.enum(['mpremote', 'none']),
      port: z.string().optional(),
      candidatePorts: z.array(z.string()).optional(),
      board: z
        .object({
          implementation: z.string().optional(),
          version: z.string().optional(),
          machine: z.string().optional(),
          platform: z.string().optional(),
          release: z.string().optional(),
          memFreeBytes: z.number().optional(),
          memAllocBytes: z.number().optional(),
          fsTotalBytes: z.number().optional(),
          fsFreeBytes: z.number().optional(),
        })
        .optional(),
      circuitPython: z.array(
        z.object({
          path: z.string(),
          version: z.string().optional(),
          boardId: z.string().optional(),
        }),
      ),
      notes: z.array(z.string()),
      suspendedSessions: z
        .array(z.object({ sessionId: z.string(), stateAfter: z.string() }))
        .optional(),
    }),
    description:
      'Reports the firmware, version, board, free memory and free flash of the MicroPython board ' +
      'on `port`, and lists mounted CircuitPython drives. This stops any program running on ' +
      'that board, such as main.py, and does not restart it. Without `port` nothing is opened: ' +
      'it lists the candidate ports and drives so the user can choose.',
    input: z.object({ port: portField }),
    annotations: { readOnlyHint: false, destructiveHint: false },
    summarize: (data: InfoData) => summarizeInfo(data),
    handler: async (args, tool): Promise<InfoData> => {
      const circuitPython = await detectVolumes(deps.ctx.os, deps.drive);
      if (args.port === undefined) {
        return {
          via: 'none',
          candidatePorts: await candidatePorts(deps, await deps.runtime.locate(), tool.signal),
          circuitPython,
          notes: ['No port was named, so no board was opened or disturbed.'],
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
        ({ stdout } = await deps.runtime.run(cli, infoArgv(port), {
          timeoutMs: INFO_TIMEOUT_MS,
          signal: tool.signal,
          operation: 'board query',
          port,
        }));
      } finally {
        await lease.release();
      }

      const board = parseBoardInfo(stdout);
      const data: InfoData = {
        via: 'mpremote',
        port,
        circuitPython,
        notes: [
          INTERRUPT_NOTE,
          ...(board ? [] : ['The board answered, but printed none of the expected facts.']),
        ],
      };
      if (board) data.board = board;
      if (lease.suspendedSessions.length > 0) {
        data.suspendedSessions = stateAfterRelease(deps, lease.suspendedSessions);
      }
      return data;
    },
  });
}

function summarizeInfo(data: InfoData): string {
  const volumes = data.circuitPython.map(
    (v) =>
      `CircuitPython ${v.version ?? '(version unknown)'} drive at ${v.path}` +
      `${v.boardId ? ` (${v.boardId})` : ''}.`,
  );
  const b = data.board;
  const candidates =
    data.candidatePorts && data.candidatePorts.length > 0
      ? [`Ports to choose from: ${data.candidatePorts.join(', ')}. Pass one as \`port\`.`]
      : [];
  const lines = b
    ? [
        `${b.implementation ?? 'Python'} ${b.version ?? ''} on ${data.port}: ${b.machine ?? 'unknown board'}.`.replace(
          '  ',
          ' ',
        ),
        b.memFreeBytes !== undefined ? `Free memory: ${formatBytes(b.memFreeBytes)}.` : '',
        b.fsFreeBytes !== undefined && b.fsTotalBytes !== undefined
          ? `Free flash: ${formatBytes(b.fsFreeBytes)} of ${formatBytes(b.fsTotalBytes)}.`
          : '',
      ]
    : [];
  return [
    ...lines,
    ...candidates,
    ...volumes,
    ...data.notes,
    ...summarizeSessions(data.suspendedSessions),
  ]
    .filter((line) => line.length > 0)
    .join('\n');
}
