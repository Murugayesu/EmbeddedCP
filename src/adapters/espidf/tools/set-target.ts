/**
 * Choosing which chip a project builds for.
 *
 * Tier `local`, so it needs `confirm: true`: `idf.py set-target` deletes the
 * project's `sdkconfig` and the CMake cache and regenerates them for the new
 * chip (its own help says so), which throws away any menuconfig changes the
 * user made that are not in `sdkconfig.defaults`. It touches no hardware.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { EmbeddedError } from '../../../core/errors.js';
import type { ToolRegistrar } from '../../../mcp/registrar.js';
import type { Diagnostic } from '../../types.js';
import { idfSetTargetArgv } from '../argv.js';
import { parseBuildOutput } from '../parse-build.js';
import type { EspToolDeps } from './deps.js';
import { resolveProject } from './deps.js';

/**
 * From `idf.py --list-targets` and `set-target --help` on 5.5.5. The last three
 * are accepted only with `--preview`.
 */
export const STABLE_TARGETS = [
  'esp32',
  'esp32s2',
  'esp32c3',
  'esp32s3',
  'esp32c2',
  'esp32c6',
  'esp32h2',
  'esp32p4',
  'esp32c5',
  'esp32c61',
] as const;
export const PREVIEW_TARGETS = ['esp32h21', 'esp32h4', 'linux'] as const;

const TARGET_NAME = /^(esp32[a-z0-9]*|linux)$/;

interface SetTargetData {
  success: boolean;
  project: string;
  target: string;
  /** Present when an sdkconfig existed and was replaced; menuconfig edits in it are gone. */
  previousSdkconfigBackedUp?: string;
  diagnostics: Diagnostic[];
  hints: string[];
  durationMs: number;
  command: string;
  outputTail: string;
}

export function registerSetTargetTool(reg: ToolRegistrar, deps: EspToolDeps): void {
  reg.tool({
    name: 'esp_set_target',
    title: 'Set the chip an ESP-IDF project builds for',
    description:
      'Runs `idf.py set-target`. This deletes the project sdkconfig and build cache and ' +
      'regenerates them for the chosen chip, so menuconfig changes not in sdkconfig.defaults ' +
      'are lost (the old sdkconfig is copied to sdkconfig.embedded-mcp.bak first). Run ' +
      'esp_build afterwards.',
    destructive: 'local',
    input: z.object({
      project: z
        .string()
        .min(1)
        .describe('Path to the project folder holding the top-level CMakeLists.txt.'),
      target: z
        .string()
        .regex(TARGET_NAME, 'A chip name such as esp32s3.')
        .describe(`Chip to build for: ${STABLE_TARGETS.join(', ')}.`),
      buildDir: z.string().optional().describe('Build directory. Defaults to <project>/build.'),
      preview: z
        .boolean()
        .optional()
        .describe(`Allow preview targets (${PREVIEW_TARGETS.join(', ')}).`),
    }),
    summarize: (data: SetTargetData) => summarize(data),
    handler: async (args, tool): Promise<SetTargetData> => {
      // Checked again here: the schema is enforced by the SDK, and this tool
      // must stay safe when called through anything that skips it.
      if (!TARGET_NAME.test(args.target)) {
        throw new EmbeddedError(
          'INVALID_ARGUMENT',
          `\`${args.target}\` is not an ESP-IDF target.`,
          {
            remediation: [`Use one of: ${[...STABLE_TARGETS, ...PREVIEW_TARGETS].join(', ')}.`],
          },
        );
      }
      const { project, buildDir } = await resolveProject(deps, args.project, args.buildDir);
      const preview =
        args.preview === true || (PREVIEW_TARGETS as readonly string[]).includes(args.target);
      const setup = await deps.runtime.require();

      // The tool's own help promises this file is removed; keep a copy so a
      // user's hand-tuned configuration can be recovered.
      const sdkconfig = path.join(project, 'sdkconfig');
      const backup = path.join(project, 'sdkconfig.embedded-mcp.bak');
      let backedUp = false;
      try {
        await fs.copyFile(sdkconfig, backup);
        backedUp = true;
      } catch {
        // No sdkconfig yet: nothing to lose.
      }

      const started = Date.now();
      const run = await deps.runtime.runIdf(
        setup,
        idfSetTargetArgv({ project, buildDir }, args.target, preview),
        { cwd: project, timeoutMs: deps.ctx.config.limits.buildTimeoutMs, signal: tool.signal },
      );
      const outcome = parseBuildOutput(run.stdout, run.stderr);
      const data: SetTargetData = {
        success: run.code === 0,
        project,
        target: args.target,
        diagnostics: outcome.diagnostics,
        hints: outcome.hints,
        durationMs: Date.now() - started,
        command: run.display,
        outputTail: `${run.stdout}\n${run.stderr}`.trim().split(/\r?\n/).slice(-15).join('\n'),
      };
      if (backedUp) data.previousSdkconfigBackedUp = backup;
      return data;
    },
  });
}

function summarize(data: SetTargetData): string {
  const lines = data.success
    ? [`${path.basename(data.project)} now builds for ${data.target}. Run esp_build next.`]
    : [`Setting the target of ${path.basename(data.project)} to ${data.target} FAILED.`];
  if (data.previousSdkconfigBackedUp) {
    lines.push(`The previous sdkconfig was saved as ${data.previousSdkconfigBackedUp}.`);
  }
  for (const d of data.diagnostics.filter((x) => x.severity === 'error').slice(0, 5)) {
    lines.push(
      `  error: ${d.file ? `${path.basename(d.file)}:${d.line ?? '?'}: ` : ''}${d.message}`,
    );
  }
  for (const h of data.hints) lines.push(`HINT: ${h}`);
  if (!data.success && data.diagnostics.length === 0) lines.push(data.outputTail);
  return lines.join('\n');
}
