/**
 * Building an STM32CubeIDE project without opening the IDE.
 *
 * Runs STM32CubeIDE's headless builder against a private Eclipse workspace,
 * one per project path under the server's cache directory. Two facts from the
 * real tool shape this (verified with 1.19.0): the user's own workspace may be
 * open in the IDE and is locked while it is, so it cannot be borrowed; and
 * `-import` of a project the workspace already holds exits 1 without building,
 * so the project is imported once and only built afterwards.
 *
 * A failed build is a result with diagnostics, not an error. Errors are kept
 * for when the question could not be asked: no IDE, a path outside the project
 * roots, a configuration that does not exist.
 *
 * Marked `none`: it writes the build directory and a cache workspace, and
 * touches no hardware.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { z } from 'zod';
import { EmbeddedError } from '../../../core/errors.js';
import { cacheDir as defaultCacheDir } from '../../../core/os/platform.js';
import type { ResolvedExecutable, RunResult } from '../../../core/process/runner.js';
import type { ToolRegistrar } from '../../../mcp/registrar.js';
import { resolveInsideRoots } from '../../arduino/index.js';
import type { Diagnostic } from '../../types.js';
import { headlessBuildArgv } from '../argv.js';
import type { CubeIdeProject, SizeReport } from '../build.js';
import { findArtifacts, parseBuildLog, readCubeIdeProject } from '../build.js';
import type { Stm32ToolDeps } from './common.js';

const CONFIGURATION = /^[A-Za-z0-9 _.-]{1,64}$/;
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

interface BuildData {
  success: boolean;
  project: string;
  projectName: string;
  configuration: string;
  diagnostics: Diagnostic[];
  errors: number;
  warnings: number;
  size?: SizeReport;
  artifacts: string[];
  durationMs: number;
  command: string;
  /** The last lines of the log, when the build failed without a parsable diagnostic. */
  outputTail?: string;
}

export function registerBuildTool(reg: ToolRegistrar, deps: Stm32ToolDeps): void {
  let queue: Promise<unknown> = Promise.resolve();

  reg.tool({
    name: 'stm32_build',
    title: 'Build an STM32CubeIDE project',
    output: z.object({
      success: z.boolean(),
      project: z.string(),
      projectName: z.string(),
      configuration: z.string(),
      diagnostics: z.array(
        z.object({
          severity: z.enum(['error', 'warning', 'note']),
          message: z.string(),
          file: z.string().optional(),
          line: z.number().optional(),
          column: z.number().optional(),
          context: z
            .array(z.object({ file: z.string(), line: z.number().optional(), message: z.string() }))
            .optional(),
          code: z.string().optional(),
        }),
      ),
      errors: z.number(),
      warnings: z.number(),
      size: z
        .object({
          text: z.number(),
          data: z.number(),
          bss: z.number(),
          flashBytes: z.number(),
          ramBytes: z.number(),
        })
        .optional(),
      artifacts: z.array(z.string()),
      durationMs: z.number(),
      command: z.string(),
      outputTail: z.string().optional(),
    }),
    description:
      'Builds an STM32CubeIDE project headlessly (the IDE may stay open) and returns compiler ' +
      'and linker diagnostics with file, line and column, flash and RAM use, and the .elf to ' +
      'flash. A failed build returns success: false with diagnostics; it is not an error.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    input: z.object({
      project: z.string().min(1).describe('The project folder holding .project and .cproject.'),
      configuration: z
        .string()
        .optional()
        .describe('Build configuration, as named in the IDE. Default Debug.'),
      clean: z.boolean().optional().describe('Clean before building.'),
    }),
    summarize: (data: BuildData) => summarizeBuild(data),
    handler: async (args, tool): Promise<BuildData> => {
      const given = await resolveInsideRoots(args.project, deps.ctx.config.projectRoots, {
        label: 'project',
      });
      const pathApi = deps.ctx.os.path;
      const project = await readCubeIdeProject(given, pathApi);
      const configuration = chooseConfiguration(project, args.configuration);
      const ide = await deps.runtime.requireCubeIde();
      const workspace = workspaceFor(deps, project.dir);

      // One Eclipse workspace admits one process; queue rather than collide.
      const run = (): Promise<{ result: RunResult; argv: string[]; ms: number }> =>
        buildOnce(
          deps,
          ide.path,
          workspace,
          project,
          configuration,
          args.clean ?? false,
          tool.signal,
        );
      const next = queue.then(run, run);
      queue = next.catch(() => undefined);
      const { result, argv, ms } = await next;

      const configDir = pathApi.join(project.dir, configuration);
      const log = parseBuildLog(result.stdout, result.stderr, configDir, pathApi);
      if (log.noProjectMatched) throw projectNotMatched(project, configuration, workspace);

      const errors = log.diagnostics.filter((d) => d.severity === 'error').length;
      const warnings = log.diagnostics.filter((d) => d.severity === 'warning').length;
      const success = result.code === 0 && log.reported?.failed !== true && errors === 0;
      const data: BuildData = {
        success,
        project: project.dir,
        projectName: project.name,
        configuration,
        diagnostics: log.diagnostics,
        errors,
        warnings,
        artifacts: success ? await findArtifacts(configDir, pathApi) : [],
        durationMs: ms,
        command: deps.runtime.display(ide.path, argv),
      };
      if (log.size) data.size = log.size;
      if (!success && log.diagnostics.length === 0) {
        data.outputTail = `${result.stdout}\n${result.stderr}`
          .trim()
          .split(/\r?\n/)
          .slice(-25)
          .join('\n');
      }
      return data;
    },
  });
}

async function buildOnce(
  deps: Stm32ToolDeps,
  ide: ResolvedExecutable,
  workspace: string,
  project: CubeIdeProject,
  configuration: string,
  clean: boolean,
  signal: AbortSignal,
): Promise<{ result: RunResult; argv: string[]; ms: number }> {
  const imported = await isImported(deps, workspace, project.name);
  await fs.mkdir(workspace, { recursive: true });
  const argv = headlessBuildArgv({
    workspace,
    ...(imported ? {} : { importProject: project.dir }),
    projectName: project.name,
    configuration,
    clean,
  });
  const started = Date.now();
  const result = await deps.ctx.runner.run(ide, argv, {
    timeoutMs: deps.ctx.config.limits.buildTimeoutMs,
    maxOutputBytes: MAX_OUTPUT_BYTES,
    signal,
  });
  return { result, argv, ms: Date.now() - started };
}

/**
 * Eclipse records each project in its workspace under this folder; it is how
 * the import is skipped on a second build (verified present after an import).
 */
async function isImported(deps: Stm32ToolDeps, workspace: string, name: string): Promise<boolean> {
  if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\')) {
    return false;
  }
  const marker = deps.ctx.os.path.join(
    workspace,
    '.metadata',
    '.plugins',
    'org.eclipse.core.resources',
    '.projects',
    name,
  );
  try {
    await fs.access(marker);
    return true;
  } catch {
    return false;
  }
}

/**
 * One workspace per project path, so two projects sharing a name never collide.
 * The server hands adapters an empty `cacheDir` when none is configured; a
 * relative workspace would land in whatever directory the MCP host started
 * the server from, so the per-user default is used instead.
 */
export function workspaceFor(deps: Stm32ToolDeps, projectDir: string): string {
  const id = deps.ctx.os.platform === 'win32' ? projectDir.toLowerCase() : projectDir;
  const hash = createHash('sha256').update(id).digest('hex').slice(0, 12);
  const base = deps.ctx.cacheDir.trim() || defaultCacheDir(deps.ctx.os);
  return deps.ctx.os.path.join(base, 'stm32cubeide-workspaces', hash);
}

export function chooseConfiguration(project: CubeIdeProject, wanted: string | undefined): string {
  const names = project.configurations.map((c) => c.name);
  const choice = wanted?.trim() ?? (names.includes('Debug') ? 'Debug' : names[0]) ?? 'Debug';
  if (!CONFIGURATION.test(choice)) {
    throw new EmbeddedError(
      'INVALID_ARGUMENT',
      `\`${choice}\` is not a build configuration name.`,
      {
        remediation: [`Use one of: ${names.join(', ') || 'Debug, Release'}`],
      },
    );
  }
  if (names.length > 0 && !names.includes(choice)) {
    throw new EmbeddedError(
      'INVALID_ARGUMENT',
      `Project ${project.name} has no build configuration called ${choice}.`,
      { remediation: [`Use one of: ${names.join(', ')}`], details: { configurations: names } },
    );
  }
  return choice;
}

function projectNotMatched(
  project: CubeIdeProject,
  configuration: string,
  workspace: string,
): EmbeddedError {
  return new EmbeddedError(
    'BUILD_FAILED',
    `STM32CubeIDE did not find ${project.name}/${configuration} in its build workspace, so nothing was built.`,
    {
      remediation: [
        `Delete the cached workspace ${workspace} and build again; it is recreated from the project.`,
        'Check the project opens and builds in STM32CubeIDE itself.',
      ],
      details: { workspace },
    },
  );
}

function summarizeBuild(data: BuildData): string {
  const head = data.success
    ? `Built ${data.projectName} (${data.configuration}) in ${Math.round(data.durationMs / 1000)}s.`
    : `Build of ${data.projectName} (${data.configuration}) failed: ${data.errors} error(s), ${data.warnings} warning(s).`;
  const lines = [head];
  if (data.size) {
    lines.push(
      `Flash ${data.size.flashBytes} bytes (text+data), RAM ${data.size.ramBytes} bytes (data+bss).`,
    );
  }
  for (const d of data.diagnostics.filter((x) => x.severity !== 'note').slice(0, 8)) {
    const where = d.file
      ? `${d.file}${d.line ? `:${d.line}` : ''}${d.column ? `:${d.column}` : ''}: `
      : '';
    lines.push(`${d.severity}: ${where}${d.message}`);
  }
  const first = data.artifacts[0];
  if (first) lines.push(`Flash it with stm32_flash, file: ${first}`);
  if (data.outputTail) lines.push('Last lines of the build log:', data.outputTail);
  return lines.join('\n');
}
