/**
 * Creating a project, or adding a board to one.
 *
 * Tier `local`: it writes project files and, the first time a platform is used,
 * downloads its toolchain. `pio project init` is additive, so running it on an
 * existing project adds an environment and leaves the sources alone.
 *
 * The folder is created here because `-d` has to exist (6.2.0 declares it
 * `exists=True`). A failed init leaves the project files behind (verified: the
 * files come first, the packages after), so the error says so rather than
 * implying nothing happened.
 */

import fs from 'node:fs/promises';
import { z } from 'zod';
import { EmbeddedError } from '../../../core/errors.js';
import type { ToolRegistrar } from '../../../mcp/registrar.js';
import { resolveInsideRoots } from '../../arduino/index.js';
import { assertBoardId, initArgv } from '../argv.js';
import { parseRunOutput, tailLines } from '../parse.js';
import { assertPioSafePath } from '../paths.js';
import type { PioToolDeps } from './common.js';
import { buildRemediation, progressReporter } from './common.js';

interface InitData {
  project: string;
  board: string;
  environments: string[];
  defaultEnvs: string[];
  command: string;
  durationMs: number;
}

export function registerInitTool(reg: ToolRegistrar, deps: PioToolDeps): void {
  reg.tool({
    name: 'pio_init',
    title: 'Create a PlatformIO project',
    description:
      'Creates a PlatformIO project for a board in a folder inside the project directories, or ' +
      'adds that board to an existing project as a new environment. Get the board id from ' +
      'pio_boards. The first use of a platform downloads its toolchain and can take many minutes.',
    annotations: { openWorldHint: true },
    input: z.object({
      board: z.string().min(1).describe('Board id from pio_boards, e.g. esp32dev.'),
      dir: z.string().min(1).describe('Project folder. It is created if missing.'),
      timeoutMs: z
        .number()
        .int()
        .min(10_000)
        .max(3_600_000)
        .optional()
        .describe('Defaults to the server build timeout. A toolchain download can be large.'),
    }),
    destructive: 'local',
    output: z.object({
      project: z.string(),
      board: z.string(),
      environments: z.array(z.string()),
      defaultEnvs: z.array(z.string()),
      command: z.string(),
      durationMs: z.number(),
    }),
    summarize: (data: InitData) => summarizeInit(data),
    handler: async (args, tool): Promise<InitData> => {
      const board = assertBoardId(args.board);
      // Before the folder exists: a name SCons would read as shell syntax must not be
      // created, since every later build of it would run that syntax.
      assertPioSafePath(args.dir, 'dir', deps.ctx.os);
      const project = assertPioSafePath(
        await resolveInsideRoots(args.dir, deps.ctx.config.projectRoots, {
          label: 'dir',
          mustExist: false,
        }),
        'dir',
        deps.ctx.os,
      );
      await deps.runtime.require();
      await fs.mkdir(project, { recursive: true });

      const started = Date.now();
      const argv = initArgv(board, project);
      const run = await deps.runtime.run(argv, {
        timeoutMs: args.timeoutMs ?? deps.ctx.config.limits.buildTimeoutMs,
        signal: tool.signal,
        onLine: progressReporter(tool, board),
      });
      if (run.code !== 0) throw initFailed(deps, board, project, run);

      const config = await deps.runtime.projectConfig(project, tool.signal);
      return {
        project,
        board,
        environments: config.environments.map((e) => e.name),
        defaultEnvs: config.defaultEnvs,
        command: run.display,
        durationMs: Date.now() - started,
      };
    },
  });
}

function initFailed(
  deps: PioToolDeps,
  board: string,
  project: string,
  run: { stdout: string; stderr: string; code: number | null },
): EmbeddedError {
  const output = `${run.stdout}\n${run.stderr}`;
  // Exit 2 and the message below are click rejecting the option: nothing was written.
  if (/Invalid value for '-b' \/ '--board'/.test(output)) {
    return new EmbeddedError('INVALID_ARGUMENT', `PlatformIO has no board \`${board}\`.`, {
      remediation: ['Search with pio_boards and use the id it reports.'],
      details: { board },
    });
  }
  const { diagnostics } = parseRunOutput(run.stdout, run.stderr, project, deps.ctx.os);
  const reason = diagnostics.find((d) => d.severity === 'error')?.message;
  return new EmbeddedError(
    'TOOL_FAILED',
    `PlatformIO could not finish setting up ${board}${reason ? `: ${reason}` : '.'} ` +
      `Project files may already be in ${project}.`,
    {
      remediation: [
        ...buildRemediation(diagnostics, deps.ctx.os.platform),
        'Call pio_init again once that is fixed; it picks up where this stopped.',
      ],
      stderrTail: tailLines(output, 10),
      details: { board, project, exitCode: run.code },
      retryable: true,
    },
  );
}

function summarizeInit(data: InitData): string {
  return [
    `PlatformIO project ready in ${data.project} for ${data.board} (${Math.round(data.durationMs / 1000)}s).`,
    `Environments: ${data.environments.join(', ')}.`,
    'Put source in src/, then call pio_build.',
  ].join('\n');
}
