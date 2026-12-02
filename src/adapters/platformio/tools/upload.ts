/**
 * Flashing a project's firmware.
 *
 * `target.ts` decides what may be written to, and refuses to let PlatformIO
 * decide; read it first. No path here reaches a `pio run -t upload` without
 * either `--upload-port` or a probe protocol someone explicitly stated.
 *
 * **Stale firmware.** Arduino needs a build guard because `arduino-cli upload`
 * flashes whatever is on disk. This does not: `upload` depends on the firmware in
 * SCons, so it recompiles changed sources first, and a compile error stops it
 * before the upload step (verified on 6.2.0, with broken source and `-t upload`:
 * exit 1, and "Configuring upload protocol" never printed). The stale path is
 * `-t nobuild`, which cannot be reached from here.
 *
 * It still builds first, in a separate call, for two reasons. The build can take
 * minutes, and the port lease should not pause a monitor for that long. And a
 * failure then comes back as BUILD_FAILED with diagnostics, before anything is
 * touched. If a source changes between the two calls, the upload run recompiles it
 * under the lease, and a compile failure there is told apart from an uploader
 * failure by whether the run reached the upload step.
 *
 * **Project code.** An upload builds, so everything `pio_build` asks about is asked
 * about here too, plus `upload_command`, which only an upload runs. The question
 * comes before the build, and a destructive `upload_command` is refused before the
 * question: no answer can allow that one.
 *
 * `[R]` No upload has been executed through this code: the tests script the
 * subprocess, and the only real run of `dryRun` writes nothing.
 */

import { z } from 'zod';
import { EmbeddedError } from '../../../core/errors.js';
import { toCliPath } from '../../../core/os/ports.js';
import type { Lease } from '../../../core/ports/types.js';
import type { ToolRegistrar } from '../../../mcp/registrar.js';
import { assertNoEfuseBurning, assertNoEfuseBurningIfConfigured } from '../../espidf/efuse.js';
import { realIdfFs } from '../../espidf/files.js';
import { buildArgv, uploadArgv } from '../argv.js';
import {
  assertSafeTargets,
  assertSafeUploadSettings,
  chooseUploadEnv,
  projectUploadNotes,
} from '../config.js';
import { uploadFailure } from '../errors.js';
import type { RunOutcome } from '../parse.js';
import { parseRunOutput, tailLines } from '../parse.js';
import type { CodeFinding } from '../project-code.js';
import { findProjectCode, projectCodeNotes, requireCodeConfirmation } from '../project-code.js';
import type { ProtocolInfo, UploadTarget } from '../target.js';
import { decideTarget, PROBE_PROTOCOLS, resolveProtocol, targetRequired } from '../target.js';
import type { EnvBuild, PioToolDeps } from './common.js';
import {
  buildDirFor,
  buildEnv,
  buildRemediation,
  isConfirmed,
  isDryRun,
  loadProject,
  progressReporter,
} from './common.js';

/**
 * An ESP-IDF build can turn on secure boot or flash encryption, whose first boot burns
 * eFuses for good. `esp_flash` refuses such a build, and so does this, by the same
 * reading of the build's `config/sdkconfig.json` once it has been built.
 */
const ESPIDF_EFUSE_NOTE =
  'This is an ESP-IDF build: after it builds, its config/sdkconfig.json is read, and a build that turns on secure boot or flash encryption is refused before the upload.';

const UPLOAD_TIMEOUT_MS = 300_000;
/** Queues behind another flash of this server, short of most clients' request timeouts. */
const DEVICE_WAIT_MS = 30_000;
const MAX_DIAGNOSTICS_IN_ERROR = 50;

interface SuspendedSession {
  sessionId: string;
  stateAfter: string;
}

interface UploadData {
  executed: boolean;
  project: string;
  env: string;
  board?: string;
  protocol?: string;
  protocolSource: ProtocolInfo['source'];
  /** What gets written through, or undefined on a dry run that has not said yet. */
  target?: UploadTarget;
  buildArgs: string[];
  buildDisplay: string;
  args: string[];
  display: string;
  /** What the project supplied that runs as code. Libraries fetched later cannot be listed. */
  projectCode: CodeFinding[];
  notes: string[];
  build?: EnvBuild;
  durationMs?: number;
  output?: string;
  suspendedSessions?: SuspendedSession[];
}

export function registerUploadTool(reg: ToolRegistrar, deps: PioToolDeps): void {
  reg.tool({
    name: 'pio_upload',
    title: 'Build and upload a PlatformIO project',
    output: z.object({
      executed: z.boolean(),
      project: z.string(),
      env: z.string(),
      board: z.string().optional(),
      protocol: z.string().optional(),
      protocolSource: z.enum(['project', 'board-manifest', 'unknown']),
      target: z
        .union([
          z.object({ kind: z.literal('port'), port: z.string() }),
          z.object({
            kind: z.literal('probe'),
            protocol: z.string(),
            monitorPort: z.string().optional(),
          }),
        ])
        .optional(),
      buildArgs: z.array(z.string()),
      buildDisplay: z.string(),
      args: z.array(z.string()),
      display: z.string(),
      projectCode: z.array(
        z.object({
          kind: z.enum([
            'extra-script',
            'shell-value',
            'python-expression',
            'custom-platform',
            'custom-package',
            'extra-config',
            'redirected-folder',
            'upload-command',
            'upload-flags',
            'library-script',
          ]),
          option: z.string(),
          value: z.string(),
          envs: z.array(z.string()),
        }),
      ),
      notes: z.array(z.string()),
      build: z
        .object({
          env: z.string(),
          board: z.string().optional(),
          success: z.boolean(),
          diagnostics: z.array(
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
          ),
          errors: z.number(),
          warnings: z.number(),
          ram: z
            .object({ usedBytes: z.number(), totalBytes: z.number(), percentUsed: z.number() })
            .optional(),
          flash: z
            .object({ usedBytes: z.number(), totalBytes: z.number(), percentUsed: z.number() })
            .optional(),
          firmware: z
            .object({ path: z.string(), bytes: z.number(), modified: z.string() })
            .optional(),
          images: z.array(z.object({ path: z.string(), bytes: z.number(), modified: z.string() })),
          remediation: z.array(z.string()),
          notes: z.array(z.string()),
          durationMs: z.number(),
          command: z.string(),
        })
        .optional(),
      durationMs: z.number().optional(),
      output: z.string().optional(),
      suspendedSessions: z
        .array(z.object({ sessionId: z.string(), stateAfter: z.string() }))
        .optional(),
    }),
    description:
      'Compiles the current sources and, only if that succeeds, uploads to a board. It needs an ' +
      'explicit target: `port` for a board on a serial port, or a debug probe named by the ' +
      "project's upload_protocol or the `probe` argument. It never auto-detects a board. A " +
      'failed compile returns BUILD_FAILED with diagnostics and writes nothing. Only firmware is ' +
      'written: fuses, erase and bootloader are not reachable. Call with dryRun: true first. ' +
      'Building can run code on this computer. When the project itself supplies any ' +
      '(extra_scripts, `!` shell flags, a custom platform or package, extra_configs, ' +
      'upload_command), this refuses with CONFIRMATION_REQUIRED and lists it: show the user, and ' +
      'pass confirm: true only if they agree. dryRun lists it too. Libraries can run build ' +
      'scripts as well, and one the build fetches cannot be seen in advance, so this check is ' +
      'not complete.',
    input: z.object({
      dir: z.string().min(1).describe('Project folder holding platformio.ini.'),
      env: z
        .string()
        .optional()
        .describe('Environment to upload. Required when the project has several.'),
      port: z
        .string()
        .optional()
        .describe(
          'Serial port, e.g. COM5 or /dev/ttyUSB0, as port_list reports it. With a probe, the ' +
            'port of a serial monitor to pause.',
        ),
      probe: z
        .string()
        .optional()
        .describe(
          `Confirms the board is wired to this debug probe: ${[...PROBE_PROTOCOLS].join(', ')}. ` +
            "Needed when that is only the board's default, not set in platformio.ini.",
        ),
      timeoutMs: z
        .number()
        .int()
        .min(10_000)
        .max(3_600_000)
        .optional()
        .describe('Build timeout. Defaults to the server build timeout.'),
    }),
    destructive: 'normal',
    summarize: (data: UploadData) => summarizeUpload(data),
    handler: async (args, tool): Promise<UploadData> => {
      const started = Date.now();
      const os = deps.ctx.os;
      const loaded = await loadProject(deps, args.dir, tool.signal);
      const { project, config } = loaded;
      const env = chooseUploadEnv(config, project, args.env);
      assertSafeTargets(config.environments);
      assertSafeUploadSettings(env);

      const request = { env, port: args.port, probe: args.probe };
      let info = await resolveProtocol(os, env, config, project);
      let target = decideTarget({ ...request, info });
      const dryRun = isDryRun(args);
      // A protocol still unknown is a platform not yet installed: the build
      // installs it, so only a known requirement can be refused this early.
      if (!target && info.protocol !== undefined && !dryRun) {
        throw targetRequired(env, info, await attachedPorts(deps));
      }

      const found = await findProjectCode(os, loaded, [env], {
        upload: true,
        roots: deps.ctx.config.projectRoots,
      });
      requireCodeConfirmation(deps.ctx, 'pio_upload', found, {
        confirm: isConfirmed(args),
        dryRun,
      });

      const plan = async (): Promise<UploadData> => {
        const argv = uploadArgv(project, env.name, cliPort(target));
        const buildArgs = buildArgv(project, env.name);
        const data: UploadData = {
          executed: false,
          project,
          env: env.name,
          protocolSource: info.source,
          buildArgs,
          buildDisplay: await deps.runtime.display(buildArgs),
          args: argv,
          display: await deps.runtime.display(argv),
          projectCode: found,
          notes: [
            ...projectCodeNotes(found, dryRun),
            ...planNotes(env, target, info),
            ...(env.frameworks.includes('espidf') ? [ESPIDF_EFUSE_NOTE] : []),
          ],
        };
        if (env.board) data.board = env.board;
        if (info.protocol) data.protocol = info.protocol;
        if (target) data.target = target;
        return data;
      };

      if (dryRun) return plan();

      const build = await buildEnv(deps, loaded, env, {
        timeoutMs: args.timeoutMs ?? deps.ctx.config.limits.buildTimeoutMs,
        tool,
      });
      if (!build.success)
        throw buildFailed(env.name, build.diagnostics, build.remediation, build.command);

      // Before the lease, so a refusal pauses no monitor. An ESP-IDF build must have
      // written its configuration; any other build is checked only if it wrote one, as
      // an Arduino build with a custom sdkconfig can.
      const buildDir = await buildDirFor(deps, project, config, env.name);
      if (env.frameworks.includes('espidf')) {
        await assertNoEfuseBurning(
          buildDir,
          realIdfFs,
          os.path,
          'Rebuild with pio_build, then upload again.',
        );
      } else {
        await assertNoEfuseBurningIfConfigured(buildDir, realIdfFs, os.path);
      }

      if (!target) {
        info = await resolveProtocol(os, env, config, project);
        target = decideTarget({ ...request, info });
      }
      if (!target) throw targetRequired(env, info, await attachedPorts(deps));

      const data = await plan();
      const lease = await acquire(deps, target);
      let run: Awaited<ReturnType<typeof deps.runtime.run>>;
      try {
        run = await deps.runtime.run(data.args, {
          timeoutMs: UPLOAD_TIMEOUT_MS,
          signal: tool.signal,
          onLine: progressReporter(tool, env.name),
        });
      } finally {
        // Released on failure too: a failed flash is when the boot log matters most.
        await lease.release();
      }

      if (run.code !== 0) {
        const outcome = parseRunOutput(run.stdout, run.stderr, project, os);
        if (!outcome.reachedUpload) {
          throw buildFailed(
            env.name,
            outcome.diagnostics,
            buildRemediation(outcome.diagnostics, os.platform),
            run.display,
          );
        }
        throw uploadFailure({
          env: env.name,
          ...(target.kind === 'port' ? { port: target.port } : {}),
          ...(info.protocol ? { protocol: info.protocol } : {}),
          stdout: run.stdout,
          stderr: run.stderr,
          exitCode: run.code,
          os,
        });
      }

      const result: UploadData = {
        ...data,
        executed: true,
        build,
        durationMs: Date.now() - started,
        output: tailLines(`${run.stdout}\n${run.stderr}`, 12),
      };
      if (lease.suspendedSessions.length > 0) {
        const sessions = deps.ctx.serial.list();
        result.suspendedSessions = lease.suspendedSessions.map((sessionId) => ({
          sessionId,
          stateAfter: sessions.find((s) => s.sessionId === sessionId)?.state ?? 'closed',
        }));
      }
      return result;
    },
  });
}

function cliPort(target: UploadTarget | undefined): string | undefined {
  return target?.kind === 'port' ? toCliPath(target.port) : undefined;
}

function acquire(deps: PioToolDeps, target: UploadTarget): Promise<Lease> {
  if (target.kind === 'port') {
    return deps.ctx.ports.acquire(target.port, 'flash', {
      timeoutMs: DEVICE_WAIT_MS,
      suspendSessions: true,
    });
  }
  return deps.ctx.ports.acquire(`pio-probe:${target.protocol}`, 'flash', {
    timeoutMs: DEVICE_WAIT_MS,
    suspendSessions: true,
    ...(target.monitorPort ? { relatedKeys: [target.monitorPort] } : {}),
  });
}

/** Enumeration only names ports for the message; failing costs nothing but the list. */
async function attachedPorts(deps: PioToolDeps): Promise<string[]> {
  try {
    const ports = await deps.ctx.enumerator.list();
    return ports.filter((p) => p.likelyBoard).map((p) => p.path);
  } catch {
    return [];
  }
}

function planNotes(
  env: Parameters<typeof projectUploadNotes>[0],
  target: UploadTarget | undefined,
  info: ProtocolInfo,
): string[] {
  const notes = projectUploadNotes(env);
  if (!target) {
    notes.push(
      'No explicit target yet, so the real run would refuse: pass `port`, or `probe` for a board on a debug probe. The command above is incomplete.',
    );
  }
  if (target?.kind === 'probe') {
    notes.push(
      `Writes through ${target.protocol}, which takes the first such probe it finds. With several attached, unplug the others.`,
    );
  }
  if (info.source === 'unknown') {
    notes.push(
      'The upload protocol is not known until the platform is installed; pio_build installs it.',
    );
  }
  return notes;
}

function buildFailed(
  env: string,
  diagnostics: RunOutcome['diagnostics'],
  remediation: string[],
  command: string,
): EmbeddedError {
  const errors = diagnostics.filter((d) => d.severity === 'error');
  const first = errors[0] ?? diagnostics[0];
  return new EmbeddedError(
    'BUILD_FAILED',
    `Nothing was uploaded: ${env} does not build, so the board still runs what it ran before.` +
      `${first ? ` First error: ${first.message}` : ''}`,
    {
      remediation: [
        ...remediation,
        'Fix the errors in details.diagnostics, then call pio_upload again.',
      ],
      details: {
        env,
        errors: errors.length,
        diagnostics: diagnostics.slice(0, MAX_DIAGNOSTICS_IN_ERROR),
        command,
      },
    },
  );
}

function describeTarget(data: UploadData): string {
  const target = data.target;
  if (!target) return 'no target yet';
  if (target.kind === 'port') return target.port;
  return `the ${target.protocol} probe`;
}

function summarizeUpload(data: UploadData): string {
  if (!data.executed) {
    return [
      'Dry run. Nothing was built or written to the board.',
      `Would build ${data.env}, then upload it to ${describeTarget(data)} only if that succeeds.`,
      ...data.notes,
      `Build: ${data.buildDisplay}`,
      `Upload: ${data.display}`,
      'Call again without dryRun to run it.',
    ].join('\n');
  }
  const lines = [
    `Uploaded ${data.env} to ${describeTarget(data)} in ${Math.round((data.durationMs ?? 0) / 1000)}s, built from the current sources.`,
  ];
  if (data.build?.firmware) {
    lines.push(`Firmware: ${data.build.firmware.path} (${data.build.firmware.bytes} bytes)`);
  }
  for (const s of data.suspendedSessions ?? []) {
    lines.push(
      s.stateAfter === 'open'
        ? `Serial session ${s.sessionId} was paused and is open again; read it to see the board boot.`
        : `Serial session ${s.sessionId} was paused and is now ${s.stateAfter}; read it for the reason, or open the port again.`,
    );
  }
  lines.push(...data.notes);
  return lines.join('\n');
}
