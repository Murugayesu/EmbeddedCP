/**
 * Running Python on the board and reporting what it printed.
 *
 * The hard case is a script that never returns. mpremote follows output with no
 * timeout of its own, so this tool sets one. The runner only hands back stderr
 * when it kills a process, so stdout is gathered line by line as it arrives, and a
 * timeout is returned as a result carrying the output so far rather than as an
 * error that would throw it away.
 *
 * Killing mpremote does not stop the script. It runs on the board, which has no
 * idea its host has gone, and it keeps running until the next Ctrl-C or reset. A
 * result that left this out would have the model assume the board is idle, so the
 * fact is both a field and a line in the summary.
 *
 * A Python exception is an answer, not a tool failure: the mpremote run worked and
 * the script did not, and the model's next step is to fix the script.
 *
 * Running code is the point of this tool, so its code is not filtered, and a filter
 * would be theatre in a language this flexible. `os.remove` deletes files and
 * `machine.mem32` reaches registers. What it does guarantee is the target: a named
 * port, a preview through `dryRun`, and the same confirmation policy as a flash.
 */

import { z } from 'zod';
import { EmbeddedError, isEmbeddedError } from '../../../core/errors.js';
import type { RunResult } from '../../../core/process/runner.js';
import type { ToolRegistrar } from '../../../mcp/registrar.js';
import { resolveInsideRoots } from '../../arduino/index.js';
import type { Diagnostic } from '../../types.js';
import { assertSnippet, runArgv } from '../argv.js';
import { detectVolumes } from '../drive.js';
import { OutputTail, parseTraceback } from '../parse.js';
import type { MpyToolDeps, SuspendedSession } from './common.js';
import {
  holdPort,
  isDryRun,
  portField,
  resolvePort,
  stateAfterRelease,
  summarizeSessions,
  UNRESOLVED_PORT,
} from './common.js';

const DEFAULT_TIMEOUT_S = 30;
const MAX_TIMEOUT_S = 300;
/** Enough for a no-follow run to connect and start the script. */
const NO_FOLLOW_TIMEOUT_MS = 30_000;
const MAX_OUTPUT_CHARS = 20_000;
const SNIPPET_NAME = '<snippet>';

const STILL_RUNNING =
  'The script is still running on the board: stopping mpremote does not stop it. Any later mpy_ ' +
  'call on this port interrupts it, or press the reset button.';

interface RunData {
  executed: boolean;
  source: string;
  port?: string;
  follow: boolean;
  timeoutSeconds: number;
  args: string[];
  display: string;
  notes: string[];
  durationMs?: number;
  output?: string;
  outputTruncated?: boolean;
  /** True when the script ended by itself with no exception. */
  completed?: boolean;
  timedOut?: boolean;
  cancelled?: boolean;
  stillRunningOnBoard?: boolean;
  exception?: { type: string; message: string };
  diagnostics?: Diagnostic[];
  suspendedSessions?: SuspendedSession[];
}

export function registerRunTool(reg: ToolRegistrar, deps: MpyToolDeps): void {
  reg.tool({
    name: 'mpy_run',
    title: 'Run Python on a MicroPython board',
    output: z.object({
      executed: z.boolean(),
      source: z.string(),
      port: z.string().optional(),
      follow: z.boolean(),
      timeoutSeconds: z.number(),
      args: z.array(z.string()),
      display: z.string(),
      notes: z.array(z.string()),
      durationMs: z.number().optional(),
      output: z.string().optional(),
      outputTruncated: z.boolean().optional(),
      completed: z.boolean().optional(),
      timedOut: z.boolean().optional(),
      cancelled: z.boolean().optional(),
      stillRunningOnBoard: z.boolean().optional(),
      exception: z.object({ type: z.string(), message: z.string() }).optional(),
      diagnostics: z
        .array(
          z.object({
            severity: z.enum(['error', 'warning', 'note']),
            message: z.string(),
            file: z.string().optional(),
            line: z.number().optional(),
            column: z.number().optional(),
            context: z
              .array(
                z.object({ file: z.string(), line: z.number().optional(), message: z.string() }),
              )
              .optional(),
            code: z.string().optional(),
          }),
        )
        .optional(),
      suspendedSessions: z
        .array(z.object({ sessionId: z.string(), stateAfter: z.string() }))
        .optional(),
    }),
    description:
      'Runs a local .py file from a project directory, or a short snippet, on the board without ' +
      'saving it there. The code is not filtered and can do anything Python can on that board, ' +
      'including deleting files and writing registers, so both forms need confirm: true. ' +
      'Returns what it printed and any traceback as file, line and exception. ' +
      'Stops whatever was running first. At the timeout mpremote is killed and the output so far ' +
      'is returned, but the script keeps running on the board. follow: false starts it and ' +
      'returns at once. Pass exactly one of `file` or `code`. Not for CircuitPython: put the ' +
      'program on the drive as code.py with mpy_put. Call with dryRun: true first.',
    input: z.object({
      file: z.string().optional().describe('A .py file inside a project directory.'),
      code: z.string().optional().describe('A short Python snippet, instead of `file`.'),
      port: portField,
      timeoutSeconds: z
        .number()
        .int()
        .min(1)
        .max(MAX_TIMEOUT_S)
        .optional()
        .describe(`How long to collect output. Default ${DEFAULT_TIMEOUT_S}.`),
      follow: z
        .boolean()
        .optional()
        .describe('Wait for output. False starts the script and returns. Default true.'),
    }),
    // A project file can contain the same arbitrary Python as an inline snippet.
    destructive: 'high',
    confirmHint:
      'The file or code runs unfiltered Python, which can delete files and write registers.',
    summarize: (data: RunData) => summarizeRun(data),
    handler: async (args, tool): Promise<RunData> => {
      const source = await resolveSource(deps, args);
      const follow = args.follow ?? true;
      const timeoutSeconds = args.timeoutSeconds ?? DEFAULT_TIMEOUT_S;
      const dryRun = isDryRun(args);

      if (args.port === undefined && (await detectVolumes(deps.ctx.os, deps.drive)).length > 0) {
        throw new EmbeddedError('UNSUPPORTED_PLATFORM', 'mpy_run does not support CircuitPython.', {
          hint: 'A CircuitPython drive is mounted, and mpremote is not reliable against that firmware.',
          remediation: [
            'Copy the program to the drive as code.py with mpy_put; the board reloads and runs it.',
            'If this is really a MicroPython board, pass `port` to use it anyway.',
          ],
        });
      }

      const cli = await deps.runtime.require();
      const target = await resolvePort(deps, cli, args.port, { dryRun, signal: tool.signal });
      const argv = runArgv({
        port: target.port ?? UNRESOLVED_PORT,
        follow,
        ...(source.file !== undefined ? { file: source.file } : { code: source.code }),
      });
      const plan: RunData = {
        executed: false,
        source: source.file ?? SNIPPET_NAME,
        follow,
        timeoutSeconds,
        args: argv,
        display: deps.runtime.display(cli, argv),
        notes: [...target.notes, 'mpremote soft-resets the board and stops any running program.'],
      };
      if (target.port !== undefined) plan.port = target.port;
      if (dryRun || target.port === undefined) return plan;

      const port = target.port;
      const stdout = new OutputTail(MAX_OUTPUT_CHARS);
      const lease = await holdPort(deps, port, 'flash');
      const started = Date.now();
      let outcome: RunResult | 'timeout' | 'cancelled';
      try {
        outcome = await deps.runtime.spawn(cli, argv, {
          timeoutMs: follow ? timeoutSeconds * 1000 : NO_FOLLOW_TIMEOUT_MS,
          signal: tool.signal,
          onLine: (line, stream) => {
            if (stream === 'stdout') stdout.push(line);
          },
        });
      } catch (err) {
        if (isEmbeddedError(err, 'TIMEOUT')) outcome = 'timeout';
        else if (isEmbeddedError(err, 'CANCELLED')) outcome = 'cancelled';
        else throw err;
      } finally {
        await lease.release();
      }

      const data: RunData = { ...plan, executed: true, durationMs: Date.now() - started };
      if (lease.suspendedSessions.length > 0) {
        data.suspendedSessions = stateAfterRelease(deps, lease.suspendedSessions);
      }
      if (outcome === 'timeout' || outcome === 'cancelled') {
        return {
          ...data,
          output: stdout.toString(),
          outputTruncated: stdout.truncated,
          completed: false,
          ...(outcome === 'timeout' ? { timedOut: true } : { cancelled: true }),
          stillRunningOnBoard: true,
        };
      }

      const output = outcome.stdout.slice(-MAX_OUTPUT_CHARS);
      const finished: RunData = {
        ...data,
        output,
        outputTruncated: outcome.stdout.length > MAX_OUTPUT_CHARS || outcome.truncated,
      };
      const exception = parseTraceback(outcome.stdout, source.file ?? SNIPPET_NAME);
      if (exception) {
        finished.exception = { type: exception.type, message: exception.message };
        finished.diagnostics = exception.diagnostics;
      }
      // A non-zero exit with no traceback means mpremote itself failed. A traceback
      // with exit 0 is one the script caught and printed, which is not a failure.
      if (outcome.code !== 0 && !exception) {
        throw await deps.runtime.failure(outcome, { operation: 'script run', port });
      }
      if (!follow) return { ...finished, stillRunningOnBoard: true };
      return { ...finished, completed: outcome.code === 0 };
    },
  });
}

async function resolveSource(
  deps: MpyToolDeps,
  args: { file?: string | undefined; code?: string | undefined },
): Promise<{ file: string; code?: undefined } | { file?: undefined; code: string }> {
  if ((args.file === undefined) === (args.code === undefined)) {
    throw new EmbeddedError('INVALID_ARGUMENT', 'Pass exactly one of `file` or `code`.', {
      remediation: ['`file` for a .py file in a project directory, `code` for a short snippet.'],
    });
  }
  if (args.code !== undefined) return { code: assertSnippet(args.code) };

  const file = await resolveInsideRoots(args.file ?? '', deps.ctx.config.projectRoots, {
    label: 'file',
  });
  if (deps.ctx.os.path.extname(file).toLowerCase() !== '.py') {
    throw new EmbeddedError('INVALID_ARGUMENT', `\`${file}\` is not a .py file.`, {
      remediation: ['Pass a Python source file. Compiled .mpy files cannot be run this way.'],
      details: { file },
    });
  }
  return { file };
}

function summarizeRun(data: RunData): string {
  if (!data.executed) {
    return [
      'Dry run. Nothing was sent to the board.',
      `Would run ${data.source} on ${data.port ?? 'the port named on the real run'}` +
        `${data.follow ? `, collecting output for up to ${data.timeoutSeconds}s` : ' and return at once'}.`,
      ...data.notes,
      `Command: ${data.display}`,
      'Call again without dryRun to run it.',
    ].join('\n');
  }

  const output = data.output?.trimEnd();
  const printed = output ? [`Output:\n${output}`] : ['It printed nothing.'];
  const sessions = summarizeSessions(data.suspendedSessions);
  if (data.timedOut || data.cancelled) {
    const why = data.timedOut
      ? `Stopped waiting after ${data.timeoutSeconds}s and killed mpremote.`
      : 'Cancelled, and mpremote was killed.';
    return [why, STILL_RUNNING, ...printed, ...sessions].join('\n');
  }
  if (data.exception) {
    const first = data.diagnostics?.[0];
    const where = first?.file ? ` at ${first.file}:${first.line}` : '';
    return [
      `${data.source} raised ${data.exception.type}${where}: ${data.exception.message}`,
      ...printed,
      ...sessions,
    ].join('\n');
  }
  if (!data.follow) {
    return [
      `Started ${data.source} on ${data.port}. It is still running on the board.`,
      'Open a serial session to see what it prints.',
      ...sessions,
    ].join('\n');
  }
  return [`${data.source} finished.`, ...printed, ...sessions].join('\n');
}
