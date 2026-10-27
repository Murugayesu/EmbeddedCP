/**
 * Flashing a sketch to a board.
 *
 * Two things make this the riskiest tool in the adapter, and both are handled
 * before anything runs. The port is a physical device that the wrong guess can
 * write firmware to, so a port is either given explicitly or inferred only when
 * exactly one connected board matches the requested FQBN. And the sketch path
 * is checked against the allowed roots, like every other path this server takes.
 *
 * `dryRun` returns the resolved plan (port, FQBN and the exact argument vector)
 * without executing, which is what the model should show a user before asking
 * them to confirm. It takes no port lease, so a dry run never pauses a monitor.
 *
 * A real upload runs under a 'flash' lease from the port coordinator. An open
 * serial session of ours on the same port is suspended for the upload and
 * resumed afterwards, because avrdude and esptool fail on a port someone else
 * has open with a message that names neither the monitor nor the port.
 */

import { z } from 'zod';
import { EmbeddedError } from '../../../core/errors.js';
import { toCliPath } from '../../../core/os/ports.js';
import type { RunResult } from '../../../core/process/runner.js';
import { displayCommand } from '../../../core/process/runner.js';
import type { ToolRegistrar } from '../../../mcp/registrar.js';
import type { UploadRequest } from '../argv.js';
import { uploadArgv } from '../argv.js';
import { resolveInsideRoots } from '../paths.js';
import type { DetectedPort } from '../wire.js';
import type { ArduinoToolDeps } from './deps.js';
import { callOptions } from './deps.js';

const UPLOAD_TIMEOUT_MS = 180_000;
const PORT_LIST_TIMEOUT_MS = 30_000;
const MAX_PORT_LENGTH = 256;
/**
 * How long to queue behind another flash or probe of this server on the same
 * port. A monitor never makes us wait, it is suspended, and a holder in another
 * process fails at once with PORT_BUSY_EXTERNAL. The coordinator's own default
 * of two minutes would outlast many clients' request timeouts, so a busy port
 * comes back as a retryable PORT_BUSY well before that.
 */
export const UPLOAD_PORT_WAIT_MS = 30_000;

interface SuspendedSession {
  sessionId: string;
  /** Where the session stood once the upload had finished and the lease was released. */
  stateAfter: string;
}

interface UploadData {
  executed: boolean;
  sketch: string;
  fqbn: string;
  port: string;
  portSource: 'argument' | 'detected';
  /** The argument vector exactly as it would be, or was, executed. */
  args: string[];
  display: string;
  durationMs?: number;
  output?: string;
  /** Our serial sessions on this port that were paused for the upload. */
  suspendedSessions?: SuspendedSession[];
}

export function registerUploadTool(reg: ToolRegistrar, deps: ArduinoToolDeps): void {
  reg.tool({
    name: 'arduino_upload',
    title: 'Upload a sketch to a board',
    description:
      'Builds nothing and uploads the already-built binaries for a sketch to a connected board. ' +
      'Give the port explicitly; it is only inferred when exactly one connected board matches the ' +
      'FQBN. Call with dryRun: true first to see the exact command and target.',
    input: z.object({
      sketch: z.string().min(1).describe('Path to the sketch folder that was compiled.'),
      fqbn: z.string().min(1).describe('Fully qualified board name, e.g. arduino:avr:uno.'),
      port: z
        .string()
        .optional()
        .describe('Serial port, e.g. /dev/cu.usbmodem1101 or COM5. Required if two boards match.'),
      programmer: z.string().optional().describe('Programmer id, e.g. atmel_ice. Omit for USB.'),
      verify: z.boolean().optional().describe('Read the flash back and compare after writing.'),
      buildPath: z
        .string()
        .optional()
        .describe('Directory holding the binaries, if not the default build location.'),
    }),
    destructive: 'normal',
    summarize: (data: UploadData) => summarizeUpload(data),
    handler: async (args, tool): Promise<UploadData> => {
      const roots = deps.ctx.config.projectRoots;
      const sketch = await resolveInsideRoots(args.sketch, roots, { label: 'sketch' });
      const { cli } = await deps.runtime.require();

      const resolved = args.port
        ? { port: assertPort(args.port), source: 'argument' as const }
        : {
            port: await inferPort(
              await cli.boardList({}, callOptions(tool, PORT_LIST_TIMEOUT_MS)),
              args.fqbn,
            ),
            source: 'detected' as const,
          };

      // arduino-cli reports and accepts `COM23`; the `\\.\COM23` device-namespace
      // form a native open needs is not something to hand a CLI's flag parser.
      const request: UploadRequest = { sketch, fqbn: args.fqbn, port: toCliPath(resolved.port) };
      if (args.programmer) request.programmer = args.programmer;
      if (args.verify) request.verify = true;
      if (args.buildPath) {
        request.buildPath = await resolveInsideRoots(args.buildPath, roots, {
          label: 'buildPath',
          mustExist: true,
        });
      }

      const argv = uploadArgv(request);
      const display = displayCommand(cli.executable, argv);
      const plan: UploadData = {
        executed: false,
        sketch,
        fqbn: args.fqbn,
        port: resolved.port,
        portSource: resolved.source,
        args: argv,
        display,
      };

      const dryRun = (args as { dryRun?: boolean }).dryRun === true;
      if (dryRun) return plan;

      // The coordinator keys the lease by `portKey`, the same identity serial
      // sessions carry, so `COM23`, `\\.\COM23` and `com23` all find a monitor
      // opened under any of those spellings.
      const lease = await deps.ctx.ports.acquire(resolved.port, 'flash', {
        timeoutMs: UPLOAD_PORT_WAIT_MS,
        suspendSessions: true,
      });

      // [R] The argument vector was verified to parse against arduino-cli 1.5.1,
      // but no upload has ever been run: the capture machine had no board.
      const started = Date.now();
      let result: RunResult;
      try {
        result = await cli.upload(request, callOptions(tool, UPLOAD_TIMEOUT_MS));
      } finally {
        // Released on failure and timeout too: a failed flash is when the user
        // most wants the monitor back to read the boot log.
        await lease.release();
      }

      const data: UploadData = {
        ...plan,
        executed: true,
        durationMs: Date.now() - started,
        output: `${result.stdout}\n${result.stderr}`.trim().slice(0, 2000),
      };
      if (lease.suspendedSessions.length > 0) {
        data.suspendedSessions = stateAfterRelease(deps, lease.suspendedSessions);
      }
      return data;
    },
  });
}

/**
 * The coordinator logs, rather than throws, when a session cannot be resumed,
 * so that a board slow to re-enumerate does not turn a good flash into a failed
 * call. That makes the session's state the only place a failed resume shows up,
 * and the model needs to see it to know whether its monitor is still reading.
 */
function stateAfterRelease(deps: ArduinoToolDeps, sessionIds: string[]): SuspendedSession[] {
  const sessions = deps.ctx.serial.list();
  return sessionIds.map((sessionId) => ({
    sessionId,
    stateAfter: sessions.find((s) => s.sessionId === sessionId)?.state ?? 'closed',
  }));
}

/**
 * The FQBN a board is detected as never carries board options, while the one a
 * caller passes often does (`arduino:avr:uno:cpu=atmega328`). Comparing only
 * packager:arch:board is what makes those match.
 */
function baseFqbn(fqbn: string): string {
  return fqbn.split(':').slice(0, 3).join(':');
}

function inferPort(ports: DetectedPort[], fqbn: string): string {
  const wanted = baseFqbn(fqbn);
  const candidates = ports.filter((p) =>
    p.matchingBoards.some((b) => b.fqbn !== undefined && baseFqbn(b.fqbn) === wanted),
  );

  const first = candidates[0];
  if (candidates.length === 1 && first) return first.address;

  if (candidates.length === 0) {
    throw new EmbeddedError(
      'PORT_NOT_FOUND',
      `No connected board is detected as ${fqbn}, and no port was given.`,
      {
        remediation: [
          'Run arduino_list_boards to see what is connected.',
          'Pass the port explicitly if the board is a clone that discovery does not identify.',
          'Check the USB cable carries data, and that the board driver is installed.',
        ],
        details: { fqbn, detectedPorts: ports.map((p) => p.address) },
      },
    );
  }

  throw new EmbeddedError(
    'PORT_AMBIGUOUS',
    `${candidates.length} connected boards match ${fqbn}, so the target is ambiguous.`,
    {
      hint: 'Uploading to the wrong one would overwrite firmware the user did not mean to replace.',
      remediation: [
        `Pass one of these as \`port\`: ${candidates.map((c) => c.address).join(', ')}`,
        'Unplug the boards you are not targeting if you cannot tell them apart.',
      ],
      details: {
        fqbn,
        candidates: candidates.map((c) => ({
          port: c.address,
          board: c.matchingBoards[0]?.name,
          serialNumber: c.properties?.serialNumber,
        })),
      },
    },
  );
}

/**
 * The port reaches avrdude as one argv element, so shell metacharacters are
 * inert. What is rejected here is what would confuse the CLI's own flag parsing
 * or point at something that is not a device.
 */
function assertPort(port: string): string {
  const trimmed = port.trim();
  const usable =
    trimmed.length > 0 &&
    trimmed.length <= MAX_PORT_LENGTH &&
    !trimmed.startsWith('-') &&
    // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting them is the point.
    !/[\u0000-\u001f\u007f]/.test(trimmed);
  if (usable) return trimmed;

  throw new EmbeddedError('INVALID_ARGUMENT', `\`${port}\` is not a usable serial port.`, {
    remediation: [
      'Use the port exactly as arduino_list_boards reports it, e.g. /dev/cu.usbmodem1101 or COM5.',
    ],
    details: { port },
  });
}

function summarizeUpload(data: UploadData): string {
  if (!data.executed) {
    return [
      `Dry run. Nothing was written to the board.`,
      `Would upload ${data.sketch} to ${data.port} as ${data.fqbn}.`,
      data.portSource === 'detected'
        ? 'The port was inferred: exactly one connected board matched the FQBN.'
        : 'The port was given explicitly.',
      `Command: ${data.display}`,
      'Call again with dryRun omitted to run it.',
    ].join('\n');
  }
  return [
    `Uploaded ${data.sketch} to ${data.port} in ${Math.round((data.durationMs ?? 0) / 1000)}s.`,
    ...summarizeSessions(data),
    data.output ? data.output.split('\n').slice(-3).join('\n') : '',
  ]
    .filter((line) => line.length > 0)
    .join('\n');
}

function summarizeSessions(data: UploadData): string[] {
  const suspended = data.suspendedSessions ?? [];
  if (suspended.length === 0) return [];
  const resumed = suspended.filter((s) => s.stateAfter === 'open');
  const lost = suspended.filter((s) => s.stateAfter !== 'open');
  const lines: string[] = [];
  if (resumed.length > 0) {
    lines.push(
      `Paused serial session(s) ${resumed.map((s) => s.sessionId).join(', ')} on ${data.port} ` +
        'for the upload, then resumed them; read one to see the board boot.',
    );
  }
  for (const s of lost) {
    lines.push(
      `Serial session ${s.sessionId} on ${data.port} was paused for the upload but is now ` +
        `${s.stateAfter}; read it for the reason, or open the port again.`,
    );
  }
  return lines;
}
