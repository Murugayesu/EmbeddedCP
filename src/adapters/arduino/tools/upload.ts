/**
 * Flashing a sketch to a board.
 *
 * Three things make this the riskiest tool in the adapter, and all are handled
 * before anything is written. The port is a physical device that the wrong
 * guess can write firmware to, so a real upload never chooses one: it needs an
 * explicit port, see `upload-target.ts`. The sketch path is checked against the
 * allowed roots, like every other path this server takes. And the binary must be
 * a build of the sketch as it is now.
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
 *
 * Native-USB boards (Leonardo, Zero, MKR, RP2040, ESP32-S3 in CDC mode) drop off
 * the bus for the upload and can return on another port. That is success, not
 * failure: arduino-cli reports it in `updated_upload_port`, this returns it as
 * `portAfter`, and a monitor that was on the old port is reopened on the new one,
 * since the coordinator can only resume on the name the session started with.
 *
 * Some boards have no port: a Pico in BOOTSEL, an UNO R4 Minima in DFU. Those
 * uploaders pick the device themselves, so an upload there writes to whichever
 * matching board is waiting. That is never inferred from a port being absent; the
 * caller has to say `noPort: true`, and `upload-profile.ts` must agree the
 * uploader really does not take one. esptool, told nothing, would auto-detect and
 * write to the first chip it reaches.
 */

import path from 'node:path';
import { z } from 'zod';
import { EmbeddedError } from '../../../core/errors.js';
import { samePort, toCliPath } from '../../../core/os/ports.js';
import { displayCommand } from '../../../core/process/runner.js';
import type { ToolContext, ToolRegistrar } from '../../../mcp/registrar.js';
import type { CompileRequest, UploadRequest } from '../argv.js';
import { compileArgv, uploadArgv } from '../argv.js';
import { assertAdditionalUrls } from '../board-manager.js';
import type { BuildSnapshot } from '../build-guard.js';
import {
  assertFreshBuild,
  assertUnchanged,
  formatDiagnostic,
  snapshotBuild,
} from '../build-guard.js';
import { assertFqbn } from '../chip/board.js';
import type { UploadRun } from '../cli.js';
import type { CompileOutcome } from '../parse.js';
import { COMPILE_CODES } from '../parse.js';
import { findSuspectedPortHolders, isArduinoSerialMonitor } from '../port-holder.js';
import { resolveForRecipe } from '../recipe-paths.js';
import { portlessLeaseKey } from '../upload-profile.js';
import { DEFAULT_COMPILE_TIMEOUT_MS, runCompile } from './compile.js';
import type { ArduinoToolDeps } from './deps.js';
import { additionalUrlsField, callOptions } from './deps.js';
import type { BoardCheck } from './upload-board-check.js';
import { checkBoardOnPort } from './upload-board-check.js';
import { explainEspStubSilence } from './upload-esp-stub.js';
import type { SuspendedSession, UploadData } from './upload-summary.js';
import { summarizeUpload } from './upload-summary.js';
import {
  assertEffectsConfirmed,
  assertNoErase,
  assertTargetArgs,
  describeEffects,
  readProfile,
  resolveTarget,
  uploadEffects,
} from './upload-target.js';

const UPLOAD_TIMEOUT_MS = 180_000;
const PORT_LIST_TIMEOUT_MS = 30_000;
/** `compile --show-properties` took 2.7 s on Windows; it loads every installed platform. */
const BUILD_PATH_TIMEOUT_MS = 60_000;
const MAX_DIAGNOSTICS_IN_ERROR = 50;
/**
 * How long to queue behind another flash or probe of this server on the same
 * port. A monitor never makes us wait, it is suspended, and a holder in another
 * process fails at once with PORT_BUSY_EXTERNAL. The coordinator's own default
 * of two minutes would outlast many clients' request timeouts, so a busy port
 * comes back as a retryable PORT_BUSY well before that.
 */
export const UPLOAD_PORT_WAIT_MS = 30_000;

export function registerUploadTool(reg: ToolRegistrar, deps: ArduinoToolDeps): void {
  reg.tool({
    name: 'arduino_upload',
    title: 'Compile and upload a sketch to a board',
    output: z.object({
      executed: z.boolean(),
      sketch: z.string(),
      fqbn: z.string(),
      port: z.string().optional(),
      portSource: z.enum(['argument', 'suggested', 'none']),
      boardCheck: z
        .union([
          z.object({ status: z.literal('matched'), detected: z.array(z.string()) }),
          z.object({ status: z.literal('unidentified') }),
          z.object({ status: z.literal('unchecked') }),
          z.object({ status: z.literal('overridden'), detected: z.array(z.string()) }),
        ])
        .optional(),
      uploader: z.string().optional(),
      portMayChange: z.boolean().optional(),
      beyondSketch: z.string().optional(),
      compileFirst: z.boolean(),
      compileArgs: z.array(z.string()).optional(),
      compileDisplay: z.string().optional(),
      args: z.array(z.string()),
      display: z.string(),
      build: z
        .object({
          buildPath: z.string(),
          artifact: z
            .object({
              path: z.string(),
              size: z.number(),
              modified: z.string(),
              sha256: z.string(),
            })
            .optional(),
          builtFor: z.string().optional(),
        })
        .optional(),
      sections: z
        .array(
          z.object({
            name: z.string(),
            size: z.number(),
            maxSize: z.number().optional(),
            percentUsed: z.number().optional(),
          }),
        )
        .optional(),
      compileWarnings: z.number().optional(),
      durationMs: z.number().optional(),
      compileMs: z.number().optional(),
      uploadMs: z.number().optional(),
      output: z.string().optional(),
      portAfter: z.string().optional(),
      suspendedSessions: z
        .array(
          z.object({
            sessionId: z.string(),
            stateAfter: z.string(),
            movedTo: z.object({ port: z.string(), sessionId: z.string() }).optional(),
          }),
        )
        .optional(),
    }),
    description:
      'Compiles the sketch from its current sources and, only if that succeeds, uploads exactly ' +
      'that build to a connected board. A failed compile returns BUILD_FAILED with diagnostics ' +
      'and writes nothing. With compile: false it uploads existing binaries instead, and refuses ' +
      'with BUILD_STALE if they are not a build of the current sources for this FQBN. ' +
      'A real upload needs an explicit port and never chooses one, even when only one board ' +
      'matches; without it the call fails and lists the candidates. Confirm the board with the ' +
      'user, because the upload replaces its firmware. Native-USB boards may come back on ' +
      'another port; that is reported as portAfter. A board in DFU or BOOTSEL mode that has no ' +
      'port needs noPort: true instead. Call with dryRun: true first to see the exact commands; ' +
      'a dry run may suggest a port.',
    input: z.object({
      sketch: z.string().min(1).describe('Path to the sketch folder.'),
      fqbn: z.string().min(1).describe('Fully qualified board name, e.g. arduino:avr:uno.'),
      port: z
        .string()
        .optional()
        .describe(
          'Port as arduino_list_boards reports it, e.g. /dev/cu.usbmodem1101, COM5 or UF2_Board. ' +
            'Required for a real upload unless noPort is true. Only a dry run may omit it.',
        ),
      protocol: z
        .string()
        .optional()
        .describe(
          'Protocol of a port that is not serial: dfu, teensy, uf2conv or network, as ' +
            'arduino_list_boards reports it. Omit for a serial port.',
        ),
      noPort: z
        .boolean()
        .optional()
        .describe(
          'Upload with no port, for a board in DFU or BOOTSEL mode that has none. The uploader ' +
            'then writes to whichever matching board it finds, so use it only with the target ' +
            'attached and no other such board in bootloader mode. Refused for uploaders that ' +
            'take a port.',
        ),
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
      additionalUrls: additionalUrlsField,
    }),
    destructive: 'normal',
    summarize: (data: UploadData) => summarizeUpload(data),
    handler: async (args, tool): Promise<UploadData> => {
      const roots = deps.ctx.config.projectRoots;
      const host = deps.ctx.os;
      const sketch = await resolveForRecipe(args.sketch, roots, { label: 'sketch' }, host);
      const fqbn = assertFqbn(args.fqbn);
      const programmer =
        args.programmer !== undefined ? assertProgrammer(args.programmer) : undefined;
      assertTargetArgs(args);
      const explicit = assertAdditionalUrls(args.additionalUrls ?? []);
      const compileFirst = args.compile !== false;
      // Every path is refused here, before the first arduino-cli call, so a rejected
      // value never reaches a subprocess, not even discovery's.
      const explicitBuildPath = args.buildPath
        ? await resolveForRecipe(
            args.buildPath,
            roots,
            {
              label: 'buildPath',
              // Compiling creates it; uploading existing binaries needs them there.
              mustExist: !compileFirst,
            },
            host,
          )
        : undefined;
      const libraries = await Promise.all(
        (args.libraries ?? []).map((dir) =>
          resolveForRecipe(dir, roots, { label: 'libraries entry' }, host),
        ),
      );
      const { cli, indexes } = await deps.runtime.require();
      const additionalUrls = indexes.forCall({ explicit });
      const dryRun = (args as { dryRun?: boolean }).dryRun === true;

      const profile = await readProfile(cli, fqbn, tool);
      assertNoErase(fqbn, profile);
      const effects = uploadEffects(profile, programmer);
      assertEffectsConfirmed(fqbn, effects, {
        confirmed: (args as { confirm?: boolean }).confirm === true,
        dryRun,
        policy: deps.ctx.config.safety.confirm,
      });
      const target = await resolveTarget(args, fqbn, profile, {
        dryRun,
        listPorts: () => cli.boardList({}, callOptions(tool, PORT_LIST_TIMEOUT_MS)),
      });

      // A suggested port was chosen because it matched this FQBN, so only a port the
      // caller named can be the wrong board. Listing failure leaves it unchecked.
      let boardCheck: BoardCheck | undefined;
      if (target.port && target.source === 'argument') {
        const listed = await cli
          .boardList({}, callOptions(tool, PORT_LIST_TIMEOUT_MS))
          .catch((err: unknown) => {
            if (err instanceof EmbeddedError && ['TIMEOUT', 'CANCELLED'].includes(err.code)) {
              throw err;
            }
            return undefined;
          });
        boardCheck = checkBoardOnPort(
          listed,
          target.port,
          fqbn,
          (args as { confirm?: boolean }).confirm === true,
        );
      }

      const request: UploadRequest = { sketch, fqbn, additionalUrls };
      // arduino-cli reports and accepts `COM23`; the `\\.\COM23` device-namespace
      // form a native open needs is not something to hand a CLI's flag parser.
      if (target.port) request.port = toCliPath(target.port);
      if (target.protocol) request.protocol = target.protocol;
      if (programmer) request.programmer = programmer;
      if (args.verify) request.verify = true;

      const plan: UploadData = {
        executed: false,
        sketch,
        fqbn,
        portSource: target.source,
        compileFirst,
        args: [],
        display: '',
      };
      if (target.port) plan.port = target.port;
      if (boardCheck) plan.boardCheck = boardCheck;
      if (profile?.tool) plan.uploader = profile.tool;
      if (profile?.portMayChange) plan.portMayChange = true;
      const beyond = effects ? describeEffects(fqbn, effects) : undefined;
      if (beyond) plan.beyondSketch = beyond;
      const setUploadCommand = (buildPath: string) => {
        request.buildPath = buildPath;
        plan.args = uploadArgv(request);
        plan.display = displayCommand(cli.executable, plan.args);
      };
      const findBuildPath = async () =>
        explicitBuildPath ??
        (await cli.buildPathFor(sketch, fqbn, {
          ...callOptions(tool, BUILD_PATH_TIMEOUT_MS),
          additionalUrls,
        }));

      let snapshot: BuildSnapshot;
      const started = Date.now();

      if (compileFirst) {
        const compileRequest: CompileRequest = { sketch, fqbn, additionalUrls };
        if (explicitBuildPath) compileRequest.buildPath = explicitBuildPath;
        if (libraries.length > 0) compileRequest.libraries = libraries;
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
          throw buildFailed(sketch, fqbn, outcome, plan.compileDisplay, args.libraries);
        }
        if (!outcome.buildPath) {
          throw new EmbeddedError(
            'TOOL_FAILED',
            'The compile succeeded but arduino-cli did not say where it put the binaries, so ' +
              'nothing was uploaded.',
            { remediation: ['Pass buildPath explicitly and call arduino_upload again.'] },
          );
        }
        snapshot = await snapshotBuild(outcome.buildPath, sketch, profile?.imageExtensions);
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
        // A successful compile is not enough on its own: the directory is shared
        // between boards, so the file found has to be one this compile produced.
        await assertFreshBuild({
          snapshot,
          sketch,
          fqbn,
          lastCompile: deps.builds.last(sketch, fqbn),
        });
        plan.sections = outcome.sections;
        plan.compileWarnings = outcome.diagnostics.filter((d) => d.severity === 'warning').length;
        setUploadCommand(outcome.buildPath);
      } else {
        const buildPath = await findBuildPath();
        snapshot = await snapshotBuild(buildPath, sketch, profile?.imageExtensions);
        await assertFreshBuild({
          snapshot,
          sketch,
          fqbn,
          lastCompile: deps.builds.last(sketch, fqbn),
        });
        setUploadCommand(buildPath);
      }
      plan.build = snapshot.report;

      if (dryRun) return plan;

      // The coordinator keys the lease by `portKey`, the same identity serial
      // sessions carry, so `COM23`, `\\.\COM23` and `com23` all find a monitor
      // opened under any of those spellings.
      const lease = await deps.ctx.ports.acquire(target.port ?? portlessLeaseKey(fqbn), 'flash', {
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
        const named = await namePortHolder(err, deps, request.port ?? 'the port', tool);
        throw await explainEspStubSilence(named, deps.ctx, fqbn, target.port);
      }

      const finished = Date.now();
      const data: UploadData = {
        ...plan,
        executed: true,
        durationMs: finished - started,
        uploadMs: finished - uploadStarted,
      };
      if (result.uploaderOutput) data.output = result.uploaderOutput.slice(0, 2000);
      if (
        result.updatedPort &&
        target.port !== undefined &&
        !samePort(result.updatedPort.address, target.port)
      ) {
        data.portAfter = result.updatedPort.address;
      }
      if (lease.suspendedSessions.length > 0) {
        const sessions = stateAfterRelease(deps, lease.suspendedSessions);
        data.suspendedSessions = data.portAfter
          ? await followMovedPort(deps, sessions, data.portAfter)
          : sessions;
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

  const suspects = await findSuspectedPortHolders(deps.ctx.os, deps.ctx.runner, tool.signal, port);
  const first = suspects[0];
  if (!first) return err;

  const named = suspects.map(
    (s) => `${s.description} (${s.image}${s.pid ? `, pid ${s.pid}` : ''})`,
  );
  return new EmbeddedError(
    'PORT_BUSY_EXTERNAL',
    `${port} is held open by another program, so nothing was written to the board. ` +
      (first.certain
        ? `${capitalise(first.description)} has ${port} open.`
        : `${capitalise(first.description)} is running and probably has ${port} open.`),
    {
      ...(err.hint ? { hint: err.hint } : {}),
      remediation: [
        isArduinoSerialMonitor(first.image)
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
 * A monitor resumes on the port it was opened with, so one left behind by a board
 * that moved is reopened where the board now is, at the same speed. Reading it
 * again is what the caller opened it for, and a failure here must not turn a good
 * upload into a failed call: the summary says the session is lost instead.
 */
async function followMovedPort(
  deps: ArduinoToolDeps,
  sessions: SuspendedSession[],
  port: string,
): Promise<SuspendedSession[]> {
  const known = deps.ctx.serial.list();
  const followed: SuspendedSession[] = [];
  for (const session of sessions) {
    if (session.stateAfter === 'open') {
      followed.push(session);
      continue;
    }
    const before = known.find((s) => s.sessionId === session.sessionId);
    try {
      const opened = await deps.ctx.serial.open(port, {
        baud: before?.baud ?? deps.ctx.config.defaults.baud,
        ...(before?.label ? { label: before.label } : {}),
      });
      followed.push({ ...session, movedTo: { port, sessionId: opened.sessionId } });
    } catch (err) {
      deps.ctx.logger.warn('could not reopen a serial session on the port a board moved to', {
        sessionId: session.sessionId,
        port,
        error: err instanceof Error ? err.message : String(err),
      });
      followed.push(session);
    }
  }
  return followed;
}

function assertProgrammer(programmer: string): string {
  const trimmed = programmer.trim();
  if (/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(trimmed)) return trimmed;
  throw new EmbeddedError('INVALID_ARGUMENT', `\`${programmer}\` is not a valid programmer id.`, {
    remediation: ['Use a programmer id from arduino_board_details, e.g. atmel_ice or usbasp.'],
    details: { programmer },
  });
}
