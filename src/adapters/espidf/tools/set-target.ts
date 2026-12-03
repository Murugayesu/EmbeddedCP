/**
 * Choosing which chip a project builds for.
 *
 * Tier `local`, so it needs `confirm: true`: `idf.py set-target` deletes the
 * project's `sdkconfig` and the CMake cache and regenerates them for the new
 * chip (its own help says so), which throws away any menuconfig changes the
 * user made that are not in `sdkconfig.defaults`. It touches no hardware.
 */

import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { EmbeddedError } from '../../../core/errors.js';
import type { ToolRegistrar } from '../../../mcp/registrar.js';
import type { Diagnostic } from '../../types.js';
import { idfSetTargetArgv } from '../argv.js';
import { esp8266NotIdfError, LINUX_TARGET, targetsWith } from '../chips.js';
import { parseBuildOutput } from '../parse-build.js';
import type { EspToolDeps } from './deps.js';
import { resolveProject } from './deps.js';

/** By shape only. Which of these exist is the installed ESP-IDF's to say (`listTargets`). */
const TARGET_NAME = /^(esp[a-z0-9]+|linux)$/;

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
    output: z.object({
      success: z.boolean(),
      project: z.string(),
      target: z.string(),
      previousSdkconfigBackedUp: z.string().optional(),
      diagnostics: z.array(
        z.object({
          severity: z.enum(['error', 'warning', 'note']),
          message: z.string(),
          file: z.string().optional(),
          line: z.number().optional(),
          column: z.number().optional(),
          context: z
            .array(
              z.object({
                file: z.string(),
                line: z.number().optional(),
                message: z.string(),
              }),
            )
            .optional(),
          code: z.string().optional(),
        }),
      ),
      hints: z.array(z.string()),
      durationMs: z.number(),
      command: z.string(),
      outputTail: z.string(),
    }),
    description:
      'Runs `idf.py set-target`. This deletes the project sdkconfig and build cache and ' +
      'regenerates them for the chosen chip, so menuconfig changes not in sdkconfig.defaults ' +
      'are lost (the old sdkconfig is copied to an unused sdkconfig.embedded-mcp.bak name first). Run ' +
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
        .describe(
          `Chip to build for, e.g. ${targetsWith('stable').join(', ')}. The installed ESP-IDF decides what is available. The ESP8266 is not an ESP-IDF target.`,
        ),
      buildDir: z.string().optional().describe('Build directory. Defaults to <project>/build.'),
      preview: z
        .boolean()
        .optional()
        .describe(
          `Allow preview targets (${[...targetsWith('preview'), LINUX_TARGET].join(', ')} on ESP-IDF 5.5).`,
        ),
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
            remediation: [`Use one of: ${targetsWith('stable').join(', ')}.`],
          },
        );
      }
      if (args.target === 'esp8266') throw esp8266NotIdfError('Cannot set the target to esp8266');
      const { project, buildDir } = await resolveProject(deps, args.project, args.buildDir);
      const setup = await deps.runtime.require();
      const targets = await deps.runtime.listTargets(setup);
      const isStable = targets.stable.includes(args.target);
      if (!isStable && !targets.preview.includes(args.target)) {
        throw new EmbeddedError(
          'INVALID_ARGUMENT',
          `ESP-IDF ${setup.install.version ?? setup.install.name} cannot build for \`${args.target}\`.`,
          {
            hint: 'Support for a chip arrives with an ESP-IDF release, so a newer installation may have it.',
            remediation: [
              `This installation offers: ${targets.stable.join(', ')}.`,
              ...(targets.preview.length > 0
                ? [`And in preview: ${targets.preview.join(', ')}.`]
                : []),
            ],
            details: { target: args.target, targets },
          },
        );
      }
      // Preview status is per release, so it follows the installed list; a
      // caller asking for a stable chip with preview: true loses nothing.
      const preview = !isStable || args.preview === true;

      // The tool's own help promises this file is removed; keep a copy so a
      // user's hand-tuned configuration can be recovered.
      const sdkconfig = path.join(project, 'sdkconfig');
      const backup = path.join(project, 'sdkconfig.embedded-mcp.bak');
      let backedUp: string | undefined;
      let hasSdkconfig = true;
      try {
        const stat = await fs.lstat(sdkconfig);
        if (stat.isSymbolicLink()) {
          throw new EmbeddedError(
            'PATH_NOT_ALLOWED',
            `Refusing to back up \`${sdkconfig}\` because it is a symbolic link.`,
            {
              remediation: [
                'Replace the symlink with a regular sdkconfig file, or remove it before running esp_set_target.',
              ],
              details: { sdkconfig },
            },
          );
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        hasSdkconfig = false;
      }
      if (hasSdkconfig) {
        // Preserve earlier recovery copies, even when set-target is called repeatedly.
        for (let suffix = 0; backedUp === undefined; suffix++) {
          const candidate = suffix === 0 ? backup : `${backup}.${suffix}`;
          try {
            await fs.copyFile(sdkconfig, candidate, constants.COPYFILE_EXCL);
            backedUp = candidate;
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
          }
        }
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
      if (backedUp) data.previousSdkconfigBackedUp = backedUp;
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
