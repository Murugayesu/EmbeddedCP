/**
 * pico_reboot: moving a board between its application and its bootloader.
 *
 * Two mechanisms. picotool asks the firmware's USB reset interface, or the boot ROM
 * if the board is in BOOTSEL, and can go either way. The 1200-baud touch needs only
 * a serial port and no tool at all, but it can only enter the bootloader.
 *
 * Rebooting a board stops whatever it is doing, so a running board is never picked
 * by inference: it takes a named `port` or `serial`. Without one, picotool is run
 * without `-f`, which can reach only a board already in BOOTSEL.
 *
 * [R] Both paths are exercised only against a scripted runner and a fake serial
 * backend. Neither has reset a real board.
 */

import { z } from 'zod';
import { EmbeddedError } from '../../../core/errors.js';
import { isValidPortName, portKey, samePort } from '../../../core/os/ports.js';
import type { LocatedTool } from '../../../core/toolchain/locator.js';
import type { ToolRegistrar } from '../../../mcp/registrar.js';
import type { RebootMode } from '../argv.js';
import { assertSerial, rebootArgv } from '../argv.js';
import { portPaths, waitForNewVolume } from '../confirm.js';
import { classifyFailure, hasErrorLine, outputTail } from '../parse.js';
import { picotoolNotFound } from '../runtime.js';
import { touchBootloader } from '../touch.js';
import type { Uf2Volume } from '../volumes.js';
import { mountRemediation } from '../volumes.js';
import type { PicoToolDeps, SuspendedSession } from './common.js';
import {
  DEVICE_WAIT_MS,
  isDryRun,
  picotoolFailure,
  runningBoards,
  serialField,
  stateAfterRelease,
  summarizeSessions,
} from './common.js';

const REBOOT_TIMEOUT_MS = 30_000;

type RebootMethod = 'picotool' | 'touch';

interface RebootData {
  executed: boolean;
  mode: RebootMode;
  method: RebootMethod;
  because: string;
  port?: string;
  serial?: string;
  args?: string[];
  display?: string;
  notes: string[];
  /** Why picotool was abandoned for the touch. */
  fellBackFrom?: string;
  /** True only with evidence the board moved. */
  confirmed?: boolean;
  evidence?: string;
  /** The bootloader drive that appeared. */
  volume?: string;
  closedSession?: string;
  output?: string;
  suspendedSessions?: SuspendedSession[];
}

export function registerRebootTool(reg: ToolRegistrar, deps: PicoToolDeps): void {
  reg.tool({
    name: 'pico_reboot',
    title: 'Reboot a Pico into its application or bootloader',
    output: z.object({
      executed: z.boolean(),
      mode: z.enum(['application', 'bootsel']),
      method: z.enum(['picotool', 'touch']),
      because: z.string(),
      port: z.string().optional(),
      serial: z.string().optional(),
      args: z.array(z.string()).optional(),
      display: z.string().optional(),
      notes: z.array(z.string()),
      fellBackFrom: z.string().optional(),
      confirmed: z.boolean().optional(),
      evidence: z.string().optional(),
      volume: z.string().optional(),
      closedSession: z.string().optional(),
      output: z.string().optional(),
      suspendedSessions: z
        .array(z.object({ sessionId: z.string(), stateAfter: z.string() }))
        .optional(),
    }),
    description:
      'Reboots a board into its application or into BOOTSEL. Uses picotool when installed, or ' +
      'the 1200-baud serial touch, which needs no tools and can only enter the bootloader. ' +
      'Either needs firmware with USB stdio, or a board already in BOOTSEL. A running board ' +
      'must be named with `port` or `serial` from pico_list. The touch closes any monitor open ' +
      'on that port, because the port disappears. Call with dryRun: true first.',
    input: z.object({
      mode: z
        .enum(['application', 'bootsel'])
        .optional()
        .describe('Where to reboot into. Default application.'),
      method: z
        .enum(['auto', 'picotool', 'touch'])
        .optional()
        .describe('auto prefers picotool, and falls back to the touch for bootsel.'),
      port: z.string().optional().describe('Serial port of a running board, e.g. COM7.'),
      serial: serialField,
    }),
    destructive: 'normal',
    summarize: (data: RebootData) => summarizeReboot(data),
    handler: async (args, tool): Promise<RebootData> => {
      const { ctx, runtime } = deps;
      const mode: RebootMode = args.mode ?? 'application';
      const dryRun = isDryRun(args);
      if (args.port !== undefined && !isValidPortName(args.port)) {
        throw new EmbeddedError('INVALID_ARGUMENT', `\`${args.port}\` is not a serial port name.`, {
          remediation: ['Pass a port pico_list reports, such as COM7 or /dev/ttyACM0.'],
          details: { port: args.port },
        });
      }
      const given = args.serial === undefined ? undefined : assertSerial(args.serial);
      const located = await runtime.picotool();
      const boards = await runningBoards(ctx);
      const entry = args.port ? boards.find((b) => samePort(b.path, args.port ?? '')) : undefined;
      const serial = given ?? entry?.serialNumber;

      let choice = chooseMethod(args.method ?? 'auto', mode, args.port, located, ctx);
      // A port with no known USB serial cannot be handed to picotool, and running it
      // unselected could reboot some other board sitting in BOOTSEL instead.
      if (choice.method === 'picotool' && args.port !== undefined && serial === undefined) {
        if ((args.method ?? 'auto') === 'auto' && mode === 'bootsel') {
          choice = { method: 'touch', because: `${args.port} has no USB serial for picotool` };
        } else {
          throw new EmbeddedError(
            'INVALID_ARGUMENT',
            `No USB serial number is known for ${args.port}, so picotool cannot be aimed at it.`,
            {
              hint: 'Run unselected, picotool could reboot a different board that is in BOOTSEL.',
              remediation: ['Pass `serial`, or use mode bootsel to reach it with the touch.'],
              details: { port: args.port },
            },
          );
        }
      }

      if (choice.method === 'touch') {
        const port = args.port;
        if (port === undefined) throw needsPort(boards.map((b) => b.path));
        return dryRun
          ? touchPlan(deps, port, choice.because)
          : runTouch(deps, port, choice.because);
      }

      const picotool = located as LocatedTool;
      const argv = rebootArgv({ mode, serial });
      const plan: RebootData = {
        executed: false,
        mode,
        method: 'picotool',
        because: choice.because,
        args: argv,
        display: runtime.display(picotool, argv),
        notes:
          serial === undefined
            ? ['No board was named, so this can reach only a board already in BOOTSEL.']
            : [],
      };
      if (args.port) plan.port = args.port;
      if (serial) plan.serial = serial;
      if (dryRun) return plan;

      const before = (await runtime.scanVolumes()).volumes;
      const lease = await ctx.ports.acquire(`picotool:${serial ?? 'bootsel'}`, 'flash', {
        timeoutMs: DEVICE_WAIT_MS,
        suspendSessions: true,
        ...(entry ? { relatedKeys: [entry.path] } : {}),
      });
      let result: Awaited<ReturnType<typeof runtime.runRaw>>;
      try {
        result = await runtime.runRaw(picotool, argv, {
          timeoutMs: REBOOT_TIMEOUT_MS,
          signal: tool.signal,
          operation: 'reboot',
        });
      } finally {
        await lease.release();
      }

      if (result.code !== 0 || hasErrorLine(result.stdout)) {
        const failure = classifyFailure(result.stdout, result.stderr);
        const fallback =
          (args.method ?? 'auto') === 'auto' &&
          mode === 'bootsel' &&
          args.port !== undefined &&
          (failure.kind === 'no-device' || failure.kind === 'usb-error');
        if (fallback && args.port) {
          const data = await runTouch(deps, args.port, 'picotool could not reach the board');
          data.fellBackFrom = failure.message;
          return data;
        }
        throw picotoolFailure(deps, failure, 'reboot', {
          args: argv,
          ...(result.code === null ? {} : { exitCode: result.code }),
          stdout: result.stdout,
          stderr: result.stderr,
        });
      }

      const data: RebootData = {
        ...plan,
        executed: true,
        confirmed: mode === 'application',
        output: outputTail(result.stdout),
      };
      if (mode === 'application') data.evidence = 'picotool reported the reboot';
      if (mode === 'bootsel') {
        const volume = await waitForNewVolume(runtime, before);
        if (volume) markVolume(data, volume);
      }
      if (lease.suspendedSessions.length > 0) {
        data.suspendedSessions = stateAfterRelease(deps, lease.suspendedSessions);
      }
      return data;
    },
  });
}

function chooseMethod(
  requested: 'auto' | RebootMethod,
  mode: RebootMode,
  port: string | undefined,
  located: LocatedTool | undefined,
  ctx: PicoToolDeps['ctx'],
): { method: RebootMethod; because: string } {
  if (requested === 'touch' && mode === 'application') {
    throw new EmbeddedError(
      'INVALID_ARGUMENT',
      'The 1200-baud touch cannot start the application.',
      {
        hint: 'It is a request to enter the bootloader, and nothing else.',
        remediation: ['Use mode bootsel, or picotool to reboot into the application.'],
      },
    );
  }
  if (requested === 'touch') return { method: 'touch', because: 'the touch was requested' };
  if (located) {
    return {
      method: 'picotool',
      because: requested === 'picotool' ? 'picotool was requested' : 'picotool is installed',
    };
  }
  if (requested === 'picotool' || mode === 'application') {
    throw picotoolNotFound(ctx, 'only picotool can reboot a board into its application');
  }
  return {
    method: 'touch',
    because: port ? 'picotool is not installed' : 'picotool is not installed, so a port is needed',
  };
}

function needsPort(ports: string[]): EmbeddedError {
  return new EmbeddedError('INVALID_ARGUMENT', 'The 1200-baud touch needs a named serial port.', {
    hint: 'It stops the program running on the board, so the port is never inferred.',
    remediation: [
      ports.length > 0
        ? `Raspberry Pi boards attached: ${ports.join(', ')}. Confirm with the user which one, then pass it as \`port\`.`
        : 'No Raspberry Pi board with a serial port is attached. Pass `port` for a board from another vendor.',
    ],
    details: { ports },
  });
}

function touchPlan(deps: PicoToolDeps, port: string, because: string): RebootData {
  const session = deps.ctx.serial.findByPortKey(portKey(port));
  return {
    executed: false,
    mode: 'bootsel',
    method: 'touch',
    because,
    port,
    notes: [
      `Would open ${port} at 1200 baud, drop DTR and close it.`,
      'This works only if the firmware listens for it, as Pico SDK USB stdio, Arduino-Pico and MicroPython do.',
      ...(session
        ? [`Serial session ${session.sessionId} on ${port} would be closed: the port disappears.`]
        : []),
    ],
  };
}

async function runTouch(deps: PicoToolDeps, port: string, because: string): Promise<RebootData> {
  const { ctx, runtime } = deps;
  const scanBefore = await runtime.scanVolumes();
  const outcome = await touchBootloader(ctx, port, runtime.platform.sleep);
  const volume = await waitForNewVolume(runtime, scanBefore.volumes);
  const portGone = !(await portPaths(runtime)).some((p) => samePort(p, port));

  if (!volume && !portGone && outcome.openError) {
    throw new EmbeddedError('PORT_OPEN_FAILED', `Could not touch ${port}: ${outcome.openError}`, {
      remediation: ['Run pico_list to check the board, then try again.'],
      details: { port, ...outcome },
      retryable: true,
    });
  }

  const data: RebootData = {
    executed: true,
    mode: 'bootsel',
    method: 'touch',
    because,
    port,
    notes: [],
    confirmed: volume !== undefined || portGone,
  };
  if (outcome.closedSession) data.closedSession = outcome.closedSession;
  if (volume) markVolume(data, volume);
  else if (portGone) {
    data.evidence = `${port} went away`;
    const { unmounted } = await runtime.scanVolumes();
    const first = unmounted[0];
    data.notes.push(
      ...(first
        ? mountRemediation(first)
        : ['No UF2 drive has appeared yet. Run pico_list in a moment.']),
    );
  } else {
    data.notes.push(
      `${port} is still there, so the firmware did not act on the touch. It needs USB stdio or equivalent; otherwise hold BOOTSEL while plugging the board in.`,
    );
  }
  return data;
}

function markVolume(data: RebootData, volume: Uf2Volume): void {
  data.confirmed = true;
  data.volume = volume.path;
  data.evidence = `the drive ${volume.path} appeared`;
}

function summarizeReboot(data: RebootData): string {
  const where = data.mode === 'bootsel' ? 'BOOTSEL' : 'its application';
  if (!data.executed) {
    return [
      'Dry run. No board was reset.',
      `Would reboot into ${where} using ${data.method}, because ${data.because}.`,
      ...data.notes,
      ...(data.display ? [`Command: ${data.display}`] : []),
    ].join('\n');
  }
  return [
    data.confirmed
      ? `Rebooted into ${where} using ${data.method}.`
      : `Asked the board to reboot into ${where} using ${data.method}, but nothing confirms it did.`,
    ...(data.evidence ? [`Confirmed by: ${data.evidence}.`] : []),
    ...(data.fellBackFrom ? [`picotool failed first: ${data.fellBackFrom}`] : []),
    ...(data.closedSession
      ? [`Serial session ${data.closedSession} was closed; its log can still be read.`]
      : []),
    ...data.notes,
    ...summarizeSessions(data.suspendedSessions),
  ].join('\n');
}
