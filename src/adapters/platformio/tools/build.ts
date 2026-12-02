/**
 * Building a PlatformIO project.
 *
 * A failed build is a result, not an error: it returns `success: false` with
 * diagnostics. Errors are kept for when the question could not be asked: no
 * PlatformIO, a path outside the allowed roots, a timeout.
 *
 * Tier `none`, annotated not-read-only: it writes `.pio/` but touches no hardware,
 * and that second half holds only because `argv.ts` always passes `-t buildprog`.
 * A plain `pio run` obeys the project's own `targets` line, which can name
 * `upload` or `fuses`. It is also open-world: a platform not yet installed is
 * downloaded by the build.
 *
 * Environments build one at a time rather than as one `pio run`, so a failure
 * stays attached to its environment and a later one still gets built.
 *
 * The tier stays `none` because it says what a tool does to hardware, and the
 * registrar's gate is all-or-nothing. A build can still run project code on this
 * computer, so that is gated here, for only the projects that do it; see
 * `project-code.ts`. This tool has its own `confirm` and `dryRun` for that reason:
 * the registrar adds neither at this tier.
 */

import path from 'node:path';
import { z } from 'zod';
import type { ToolRegistrar } from '../../../mcp/registrar.js';
import type { PioEnvironment } from '../config.js';
import { assertSafeTargets, chooseBuildEnvs } from '../config.js';
import type { CodeFinding } from '../project-code.js';
import { findProjectCode, projectCodeNotes, requireCodeConfirmation } from '../project-code.js';
import type { EnvBuild, PioToolDeps } from './common.js';
import { buildEnv, loadProject } from './common.js';

const MAX_IN_SUMMARY = 8;

interface BuildData {
  /** False on a dry run, when `success` is false too because nothing was built. */
  executed: boolean;
  success: boolean;
  project: string;
  /** Every environment in the project, built or not. */
  environments: string[];
  builds: EnvBuild[];
  /** What the project supplied that runs as code. Libraries fetched later cannot be listed. */
  projectCode: CodeFinding[];
  notes: string[];
  durationMs: number;
}

export function registerBuildTool(reg: ToolRegistrar, deps: PioToolDeps): void {
  reg.tool({
    name: 'pio_build',
    title: 'Build a PlatformIO project',
    output: z.object({
      executed: z.boolean(),
      success: z.boolean(),
      project: z.string(),
      environments: z.array(z.string()),
      builds: z.array(
        z.object({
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
        }),
      ),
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
      durationMs: z.number(),
    }),
    description:
      'Compiles a PlatformIO project and returns compiler and linker diagnostics with file and ' +
      'line, RAM and flash use, and the firmware path. A failed build returns success: false with ' +
      'diagnostics; it is not an error. A project with several environments must say which: pass ' +
      '`env`, or allEnvs: true. It refuses a project whose `targets` setting names fuses, erase ' +
      'or similar. The first build of a platform downloads its toolchain and takes minutes. ' +
      'Building can run code on this computer. When the project itself supplies any ' +
      '(extra_scripts, `!` shell flags, a custom platform or package, extra_configs), this ' +
      'refuses with CONFIRMATION_REQUIRED and lists it: show the user, and pass confirm: true ' +
      'only if they agree. dryRun: true reports the same list and builds nothing. Libraries can ' +
      'run build scripts too, and one the build fetches cannot be seen in advance, so this ' +
      'check is not complete.',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    input: z.object({
      dir: z.string().min(1).describe('Project folder holding platformio.ini.'),
      env: z.string().optional().describe('Environment to build, from [env:<name>].'),
      allEnvs: z.boolean().optional().describe('Build every environment, one after another.'),
      timeoutMs: z
        .number()
        .int()
        .min(10_000)
        .max(3_600_000)
        .optional()
        .describe('Per environment. Defaults to the server build timeout.'),
      confirm: z
        .boolean()
        .optional()
        .describe(
          'Only for a project this tool reported as supplying code that runs on this computer, ' +
            'and only after the user has seen that list and agreed.',
        ),
      dryRun: z
        .boolean()
        .optional()
        .describe('Report what the project would run on this computer, and build nothing.'),
    }),
    summarize: (data: BuildData) => summarizeBuild(data),
    handler: async (args, tool): Promise<BuildData> => {
      const started = Date.now();
      const loaded = await loadProject(deps, args.dir, tool.signal);
      const chosen = chooseBuildEnvs(loaded.config, loaded.project, args);
      // Every environment, not only the chosen one: this is a statement about the project.
      assertSafeTargets(loaded.config.environments);

      const found = await findProjectCode(deps.ctx.os, loaded, chosen, {
        upload: false,
        roots: deps.ctx.config.projectRoots,
      });
      requireCodeConfirmation(deps.ctx, 'pio_build', found, args);

      const executed = args.dryRun !== true;
      const builds: EnvBuild[] = [];
      for (const env of executed ? chosen : []) {
        builds.push(
          await buildEnv(deps, loaded, env, {
            timeoutMs: args.timeoutMs ?? deps.ctx.config.limits.buildTimeoutMs,
            tool,
          }),
        );
      }
      return {
        executed,
        success: executed && builds.every((b) => b.success),
        project: loaded.project,
        environments: loaded.config.environments.map((e) => e.name),
        builds,
        projectCode: found,
        notes: [
          ...buildNotes(chosen, loaded.config.environments),
          ...projectCodeNotes(found, !executed),
        ],
        durationMs: Date.now() - started,
      };
    },
  });
}

function buildNotes(chosen: PioEnvironment[], all: PioEnvironment[]): string[] {
  const notes: string[] = [];
  if (chosen.length < all.length) {
    const skipped = all.filter((e) => !chosen.includes(e)).map((e) => e.name);
    notes.push(`Not built: ${skipped.join(', ')}. Pass env or allEnvs: true to build them.`);
  }
  const targeted = chosen.filter((e) => e.targets.length > 0);
  for (const env of targeted) {
    notes.push(
      `${env.name} sets targets = ${env.targets.join(', ')} in platformio.ini. That was ignored: this tool only compiles.`,
    );
  }
  return notes;
}

function memoryLine(name: string, use: EnvBuild['ram']): string[] {
  if (!use) return [];
  return [`  ${name}: ${use.usedBytes} of ${use.totalBytes} bytes (${use.percentUsed}%)`];
}

function summarizeEnv(build: EnvBuild): string[] {
  const secs = Math.round(build.durationMs / 1000);
  const lines: string[] = build.success
    ? [
        `Built ${build.env} in ${secs}s.`,
        ...memoryLine('Flash', build.flash),
        ...memoryLine('RAM', build.ram),
      ]
    : [`Building ${build.env} FAILED (${build.errors} error(s), ${build.warnings} warning(s)).`];
  if (build.firmware) lines.push(`  Firmware: ${build.firmware.path}`);

  const shown = build.diagnostics.filter((d) => d.severity !== 'note').slice(0, MAX_IN_SUMMARY);
  for (const d of shown) {
    const where = d.file
      ? `${path.basename(d.file.replaceAll('\\', '/'))}:${d.line ?? '?'}${d.column ? `:${d.column}` : ''}: `
      : '';
    lines.push(`  ${d.severity}: ${where}${d.message}`);
  }
  if (build.diagnostics.length > shown.length) {
    lines.push(`  ...${build.diagnostics.length - shown.length} more in the diagnostics field.`);
  }
  for (const step of build.remediation) lines.push(`-> ${step}`);
  for (const note of build.notes) lines.push(`Note: ${note}`);
  return lines;
}

function summarizeBuild(data: BuildData): string {
  const lead = data.executed ? [] : ['Dry run. Nothing was built and no project code ran.'];
  return [
    ...lead,
    ...data.builds.flatMap(summarizeEnv),
    ...data.notes.map((n) => `Note: ${n}`),
  ].join('\n');
}
