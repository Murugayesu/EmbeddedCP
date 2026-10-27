/**
 * Flashing a sketch to a board.
 *
 * Three things make this the riskiest tool in the adapter, and all are handled
 * before anything is written. The port is a physical device that the wrong
 * guess can write firmware to, so a port is either given explicitly or inferred
 * only when exactly one connected board matches the requested FQBN. The sketch
 * path is checked against the allowed roots, like every other path this server
 * takes. And the binary must be a build of the sketch as it is now.
 *
 * That last one is why this compiles by default. `arduino-cli upload` flashes
 * whatever is in the build directory, and a failed compile leaves the previous
 * build there, so "edit, compile fails, upload" used to flash the old firmware
 * and report success. Compiling here first, and uploading exactly the directory
 * that compile reported, makes the binary and the sources the same by
 * construction; a failed build comes back as BUILD_FAILED with its diagnostics
 * and nothing is written. `compile: false` still uploads existing binaries, but
 * only once `build-guard.ts` has shown they match the current sources.
 *
 * The compile and the upload are two arduino-cli calls rather than one
 * `compile --upload`. Recorded on 1.5.1: when the upload half of
 * `compile --upload` fails, the compile result (build path, sizes) is dropped
 * from the output. Two calls also keep the port free while compiling: an open
 * monitor is only paused for the flash itself, not for a minutes-long build.
 *
 * `dryRun` returns the resolved plan (both commands, port, FQBN, and for
 * `compile: false` the checked binary) without compiling or writing anything.
 * It takes no port lease, so a dry run never pauses a monitor.
 *
 * A real upload runs under a 'flash' lease from the port coordinator. An open
 * serial session of ours on the same port is suspended for the upload and
 * resumed afterwards, because avrdude and esptool fail on a port someone else
 * has open with a message that names neither the monitor nor the port.
 */

import path from 'node:path';
import { z } from 'zod';
import { EmbeddedError } from '../../../core/errors.js';
import { samePort, toCliPath } from '../../../core/os/ports.js';
import { displayCommand } from '../../../core/process/runner.js';
import type { ToolContext, ToolRegistrar } from '../../../mcp/registrar.js';
import type { CompileRequest, UploadRequest } from '../argv.js';
import { compileArgv, uploadArgv } from '../argv.js';
import type { BuildReport, BuildSnapshot } from '../build-guard.js';
import {
  assertFreshBuild,
  assertUnchanged,
  formatDiagnostic,
  snapshotBuild,
} from '../build-guard.js';
import type { UploadRun } from '../cli.js';
import type { CompileOutcome, SectionSize } from '../parse.js';
import { COMPILE_CODES } from '../parse.js';
import { resolveInsideRoots } from '../paths.js';
import { findSuspectedPortHolders } from '../port-holder.js';
import type { DetectedPort } from '../wire.js';
import { DEFAULT_COMPILE_TIMEOUT_MS, runCompile } from './compile.js';
import type { ArduinoToolDeps } from './deps.js';
import { callOptions } from './deps.js';

const UPLOAD_TIMEOUT_MS = 180_000;
const PORT_LIST_TIMEOUT_MS = 30_000;
/** `compile --show-properties` took 2.7 s on Windows; it loads every installed platform. */
const BUILD_PATH_TIMEOUT_MS = 60_000;
const MAX_PORT_LENGTH = 256;
const MAX_DIAGNOSTICS_IN_ERROR = 50;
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
  /** True when the current sources are (or would be) compiled first, in this call. */
  compileFirst: boolean;
  /** The compile argument vector, when compiling first. */
  compileArgs?: string[];
  compileDisplay?: string;
  /** The upload argument vector exactly as it would be, or was, executed. */
  args: string[];
  display: string;
  /**
   * The binary that was, or would be, flashed. Absent on a dry run that
   * compiles first, because that binary does not exist until the compile runs.
   */
  build?: BuildReport;
  /** Memory use of the build that was flashed, when this call compiled it. */
  sections?: SectionSize[];
  compileWarnings?: number;
  durationMs?: number;
  compileMs?: number;
  uploadMs?: number;
  /** The uploader's own output, without arduino-cli's JSON around it. Usually empty. */
  output?: string;
  /** Where the board is after the upload, when that differs from `port`. */
  portAfter?: string;
  /** Our serial sessions on this port that were paused for the upload. */
  suspendedSessions?: SuspendedSession[];
}

export function registerUploadTool(reg: ToolRegistrar, deps: ArduinoToolDeps): void {
  reg.tool({
    name: 'arduino_upload',
    title: 'Compile and upload a sketch to a board',
    description:
      'Compiles the sketch from its current sources and, only if that succeeds, uploads exactly ' +
      'that build to a connected board. A failed compile returns BUILD_FAILED with diagnostics ' +
      'and writes nothing. With compile: false it uploads existing binaries instead, and refuses ' +
      'with BUILD_STALE if they are not a build of the current sources for this FQBN. Give the ' +
      'port explicitly; it is only inferred when exactly one connected board matches the FQBN. ' +
      'Call with dryRun: true first to see the exact commands and target.',
    input: z.object({
      sketch: z.string().min(1).describe('Path to the sketch folder.'),
      fqbn: z.string().min(1).describe('Fully qualified board name, e.g. arduino:avr:uno.'),
      port: z
        .string()
        .optional()
        .describe('Serial port, e.g. /dev/cu.usbmodem1101 or COM5. Required if two boards match.'),
      compile: z
        .boolean()
        .optional()
        .describe(
          'Default true: compile first and upload only that build. false uploads the binaries ' +
            'already built, after checking they match the current sources.',
        ),
      programmer: z.string().optional().describe('Programmer id, e.g. atmel_ice. Omit for USB.'),
      verify: z.boolean().optional().describe('Read the flash back and compare after writing.'),
      buildPath: z
        .string()
        .optional()
        .describe(
          'Build directory: compiled into when compiling first, read from with compile: false. ' +
            "Defaults to arduino-cli's own build directory for the sketch.",
        ),
      libraries: z
        .array(z.string())
        .optional()
        .describe('Extra library collection folders, as for arduino_compile. Pass the same list.'),
    }),
    destructive: 'normal',
    summarize: (data: UploadData) => summarizeUpload(data),
    handler: async (args, tool): Promise<UploadData> => {
      const roots = deps.ctx.config.projectRoots;
      const sketch = await resolveInsideRoots(args.sketch, roots, { label: 'sketch' });
      const { cli } = await deps.runtime.require();
      const compileFirst = args.compile !== false;
      const dryRun = (args as { dryRun?: boolean }).dryRun === true;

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

      const explicitBuildPath = args.buildPath
        ? await resolveInsideRoots(args.buildPath, roots, {
            label: 'buildPath',
            // Compiling creates it; uploading existing binaries needs them there.
            mustExist: !compileFirst,
          })
        : undefined;

      const plan: UploadData = {
        executed: false,
        sketch,
        fqbn: args.fqbn,
        port: resolved.port,
        portSource: resolved.source,
        compileFirst,
        args: [],
        display: '',
      };
      const setUploadCommand = (buildPath: string) => {
        request.buildPath = buildPath;
        plan.args = uploadArgv(request);
        plan.display = displayCommand(cli.executable, plan.args);
      };
      const findBuildPath = async () =>
        explicitBuildPath ??
        (await cli.buildPathFor(sketch, args.fqbn, callOptions(tool, BUILD_PATH_TIMEOUT_MS)));

      let snapshot: BuildSnapshot;
      const started = Date.now();

      if (compileFirst) {
        const compileRequest: CompileRequest = { sketch, fqbn: args.fqbn };
        if (explicitBuildPath) compileRequest.buildPath = explicitBuildPath;
        if (args.libraries && args.libraries.length > 0) {
          compileRequest.libraries = await Promise.all(
            args.libraries.map((dir) =>
              resolveInsideRoots(dir, roots, { label: 'libraries entry' }),
            ),
          );
        }
        plan.compileArgs = compileArgv(compileRequest);
        plan.compileDisplay = displayCommand(cli.executable, plan.compileArgs);

        if (dryRun) {
          // The directory the compile will report, so the upload command shown
          // is the one that will run, --build-path included.
          setUploadCommand(await findBuildPath());
          return plan;
        }

        const { outcome } = await runCompile(
          deps,
          compileRequest,
          callOptions(tool, DEFAULT_COMPILE_TIMEOUT_MS),
        );
        plan.compileMs = Date.now() - started;
        if (!outcome.success) {
          throw buildFailed(sketch, args.fqbn, outcome, plan.compileDisplay, args.libraries);
        }
        if (!outcome.buildPath) {
          throw new EmbeddedError(
            'TOOL_FAILED',
            'The compile succeeded but arduino-cli did not say where it put the binaries, so ' +
              'nothing was uploaded.',
            { remediation: ['Pass buildPath explicitly and call arduino_upload again.'] },
          );
        }
        snapshot = await snapshotBuild(outcome.buildPath, sketch);
        if (!snapshot.report.artifact) {
          throw new EmbeddedError(
            'ARTIFACT_INVALID',
            `The compile succeeded but no binary named after ${path.basename(sketch)} is in ` +
              `${outcome.buildPath}, so nothing was uploaded.`,
            {
              remediation: ['Run arduino_compile and check the binaries it lists.'],
              details: { buildPath: outcome.buildPath },
            },
          );
        }
        plan.sections = outcome.sections;
        plan.compileWarnings = outcome.diagnostics.filter((d) => d.severity === 'warning').length;
        setUploadCommand(outcome.buildPath);
      } else {
        const buildPath = await findBuildPath();
        snapshot = await snapshotBuild(buildPath, sketch);
        await assertFreshBuild({
          snapshot,
          sketch,
          fqbn: args.fqbn,
          lastCompile: deps.builds.last(sketch, args.fqbn),
        });
        setUploadCommand(buildPath);
      }
      plan.build = snapshot.report;

      if (dryRun) return plan;

      // The coordinator keys the lease by `portKey`, the same identity serial
      // sessions carry, so `COM23`, `\\.\COM23` and `com23` all find a monitor
      // opened under any of those spellings.
      const lease = await deps.ctx.ports.acquire(resolved.port, 'flash', {
        timeoutMs: UPLOAD_PORT_WAIT_MS,
        suspendSessions: true,
      });

      const uploadStarted = Date.now();
      let result: UploadRun;
      try {
        try {
          await assertUnchanged(snapshot, sketch);
          result = await cli.upload(request, callOptions(tool, UPLOAD_TIMEOUT_MS));
        } finally {
          // Released on failure and timeout too: a failed flash is when the user
          // most wants the monitor back to read the boot log.
          await lease.release();
        }
      } catch (err) {
        throw await namePortHolder(err, deps, request.port, tool);
      }

      const finished = Date.now();
      const data: UploadData = {
        ...plan,
        executed: true,
        durationMs: finished - started,
        uploadMs: finished - uploadStarted,
      };
      if (result.uploaderOutput) data.output = result.uploaderOutput.slice(0, 2000);
      if (result.updatedPort && !samePort(result.updatedPort.address, resolved.port)) {
        data.portAfter = result.updatedPort.address;
      }
      if (lease.suspendedSessions.length > 0) {
        data.suspendedSessions = stateAfterRelease(deps, lease.suspendedSessions);
      }
      return data;
    },
  });
}

function buildFailed(
  sketch: string,
  fqbn: string,
  outcome: CompileOutcome,
  command: string,
  libraries: string[] | undefined,
): EmbeddedError {
  const errors = outcome.diagnostics.filter((d) => d.severity === 'error');
  const first = errors[0] ?? outcome.diagnostics[0];
  const name = path.basename(sketch);
  const remediation = [
    ...outcome.remediation,
    'Fix the errors in details.diagnostics, then call arduino_upload again. It compiles the ' +
      'current sources every time, so the fixed code is what gets flashed.',
  ];
  if (
    (libraries ?? []).length === 0 &&
    outcome.diagnostics.some((d) => d.code === COMPILE_CODES.missingLibrary)
  ) {
    remediation.push(
      'If arduino_compile succeeded with `libraries`, pass the same list to arduino_upload.',
    );
  }
  return new EmbeddedError(
    'BUILD_FAILED',
    `Nothing was uploaded: ${name} does not compile for ${fqbn}, so the board still runs ` +
      `whatever it ran before.${first ? ` First error: ${formatDiagnostic(first)}` : ''}` +
      (errors.length > 1 ? ` (and ${errors.length - 1} more)` : ''),
    {
      remediation,
      details: {
        sketch,
        fqbn,
        errors: errors.length,
        diagnostics: outcome.diagnostics.slice(0, MAX_DIAGNOSTICS_IN_ERROR),
        command,
      },
    },
  );
}

/**
 * avrdude can only say the port is held; on Windows a running Arduino IDE
 * Serial Monitor is, in practice, nearly always why. One `tasklist` call turns
 * the generic list of culprits into the one that is actually running, worded
 * as a likelihood because a running program may hold a different port.
 */
async function namePortHolder(
  err: unknown,
  deps: ArduinoToolDeps,
  port: string,
  tool: ToolContext,
): Promise<unknown> {
  if (!(err instanceof EmbeddedError) || err.code !== 'PORT_BUSY_EXTERNAL') return err;
  // The coordinator's own PORT_BUSY_EXTERNAL already names a holder from its lock file.
  if (err.details?.reason !== 'port-busy') return err;

  const suspects = await findSuspectedPortHolders(deps.ctx.os, deps.ctx.runner, tool.signal);
  const first = suspects[0];
  if (!first) return err;

  const named = suspects.map(
    (s) => `${s.description} (${s.image}${s.pid ? `, pid ${s.pid}` : ''})`,
  );
  return new EmbeddedError(
    'PORT_BUSY_EXTERNAL',
    `${port} is held open by another program, so nothing was written to the board. ` +
      `${capitalise(first.description)} is running and probably has ${port} open.`,
    {
      ...(err.hint ? { hint: err.hint } : {}),
      remediation: [
        first.image.toLowerCase() === 'serial-monitor.exe'
          ? `The Arduino IDE Serial Monitor is probably open on ${port}: close it (or the ` +
            'Serial Plotter), then call arduino_upload again.'
          : `Close ${first.description} if it is connected to ${port}, then call arduino_upload again.`,
        ...(err.remediation ?? []),
      ],
      retryable: true,
      ...(err.stderrTail ? { stderrTail: err.stderrTail } : {}),
      details: { ...(err.details ?? {}), suspectedHolders: named },
    },
  );
}

function capitalise(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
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

function seconds(ms: number | undefined): string {
  return `${Math.round((ms ?? 0) / 1000)}s`;
}

function describeBuild(build: BuildReport | undefined): string | undefined {
  const artifact = build?.artifact;
  if (!build || !artifact) return undefined;
  return (
    `${path.basename(artifact.path)} (${artifact.size} bytes, built ${artifact.modified}, ` +
    `sha256 ${artifact.sha256.slice(0, 12)}) from ${build.buildPath}`
  );
}

function describeSections(sections: SectionSize[] | undefined): string | undefined {
  if (!sections || sections.length === 0) return undefined;
  return sections
    .map((s) =>
      s.maxSize === undefined
        ? `${s.name} ${s.size} bytes`
        : `${s.name} ${s.size} of ${s.maxSize} bytes (${s.percentUsed}%)`,
    )
    .join(', ');
}

/** avrdude's quiet mode prints nothing on success; with -v these are its closing lines. */
const UPLOADER_RESULT_LINE = /bytes of flash (?:written|verified)|verified|verification/i;

function summarizeUpload(data: UploadData): string {
  const name = path.basename(data.sketch);
  const portLine =
    data.portSource === 'detected'
      ? 'The port was inferred: exactly one connected board matched the FQBN.'
      : 'The port was given explicitly.';

  if (!data.executed) {
    const lines = ['Dry run. Nothing was written to the board.'];
    if (data.compileFirst) {
      lines.push(
        `Would compile ${name} for ${data.fqbn} from its current sources, then upload that ` +
          `build to ${data.port} only if the compile succeeds.`,
        portLine,
        `Compile: ${data.compileDisplay ?? ''}`,
      );
    } else {
      lines.push(
        `Would upload the existing build of ${name} to ${data.port} as ${data.fqbn}, without ` +
          'compiling. It was checked against the current sources and matches.',
        `Binary: ${describeBuild(data.build) ?? 'unknown'}`,
        portLine,
      );
    }
    lines.push(`Command: ${data.display}`, 'Call again with dryRun omitted to run it.');
    return lines.join('\n');
  }

  const timing = data.compileFirst
    ? `${seconds(data.durationMs)} (compile ${seconds(data.compileMs)}, upload ${seconds(data.uploadMs)})`
    : seconds(data.durationMs);
  const lines = [`Uploaded ${name} to ${data.port} as ${data.fqbn} in ${timing}.`];
  const binary = describeBuild(data.build);
  if (binary) lines.push(`Flashed ${binary}.`);
  if (data.compileFirst) {
    const sizes = describeSections(data.sections);
    lines.push(
      `Built from the current sources in this call${sizes ? `: ${sizes}` : ''}.` +
        (data.compileWarnings ? ` ${data.compileWarnings} compiler warning(s).` : ''),
    );
  } else {
    lines.push(
      'Uploaded existing binaries without compiling, after checking they match the sources.',
    );
  }
  if (data.portAfter) {
    lines.push(
      `The board came back as ${data.portAfter} after the upload; use that port from now on.`,
    );
  }
  const resultLines = (data.output ?? '')
    .split('\n')
    .filter((line) => UPLOADER_RESULT_LINE.test(line))
    .map((line) => line.trim());
  lines.push(...resultLines);
  if (data.args.includes('--verify') && resultLines.length === 0) {
    // A mismatch fails the upload, so reaching here means none was found.
    lines.push('Verification was requested and the uploader reported no mismatch.');
  }
  lines.push(...summarizeSessions(data));
  return lines.join('\n');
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
