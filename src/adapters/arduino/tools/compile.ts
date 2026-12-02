/**
 * Building a sketch.
 *
 * A failed build is a result, not an error: the caller asked whether the code
 * compiles and the answer is "no, here is where". So this returns structured
 * diagnostics with `success: false` rather than throwing, and reserves errors
 * for the cases where the question could not be asked at all — no toolchain, a
 * path outside the allowed roots, a timeout.
 *
 * Marked `none` on the destructive scale: it writes only into a build directory
 * and touches no hardware.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { ToolRegistrar } from '../../../mcp/registrar.js';
import type { Diagnostic } from '../../types.js';
import type { CompileRequest } from '../argv.js';
import { assertAdditionalUrls } from '../board-manager.js';
import { compileRecord } from '../build-guard.js';
import { assertFqbn } from '../chip/board.js';
import type { CallOptions, CompileEnvelope } from '../cli.js';
import type { CompileOutcome, SectionSize } from '../parse.js';
import { parseCompileEnvelope } from '../parse.js';
import { resolveForRecipe } from '../recipe-paths.js';
import type { ArduinoToolDeps } from './deps.js';
import { additionalUrlsField } from './deps.js';

/**
 * A first ESP32 build compiles the whole Arduino core and regularly runs past
 * three minutes on a laptop; AVR finishes in seconds. The default is generous
 * for AVR and tight for a cold ESP32 tree, which is why `timeoutMs` is exposed.
 */
export const DEFAULT_COMPILE_TIMEOUT_MS = 300_000;

/** Extensions arduino-cli leaves in a build directory that can be flashed. */
const FIRMWARE_EXTENSIONS = ['.hex', '.bin', '.elf', '.uf2', '.eep'];

interface CompileData {
  success: boolean;
  sketch: string;
  fqbn: string;
  diagnostics: Diagnostic[];
  errors: number;
  warnings: number;
  sections: SectionSize[];
  artifacts: string[];
  buildPath?: string;
  remediation: string[];
  durationMs: number;
  /** The exact command that ran, for reproducing the build in a terminal. */
  command: string;
}

export function registerCompileTool(reg: ToolRegistrar, deps: ArduinoToolDeps): void {
  reg.tool({
    name: 'arduino_compile',
    title: 'Compile an Arduino sketch',
    output: z.object({
      success: z.boolean(),
      sketch: z.string(),
      fqbn: z.string(),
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
      sections: z.array(
        z.object({
          name: z.string(),
          size: z.number(),
          maxSize: z.number().optional(),
          percentUsed: z.number().optional(),
        }),
      ),
      artifacts: z.array(z.string()),
      buildPath: z.string().optional(),
      remediation: z.array(z.string()),
      durationMs: z.number(),
      command: z.string(),
    }),
    description:
      'Builds a sketch for one board and returns the compiler diagnostics with file, line and ' +
      'column, the size of each memory section, and the paths of the binaries produced. ' +
      'A build that fails returns success: false with diagnostics; it is not an error.',
    // Compiling needs no confirmation, but it is not read-only either: it writes
    // a build directory. Claiming otherwise would misrepresent the tool to a
    // client that shows the user what it is about to run.
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    input: z.object({
      sketch: z
        .string()
        .min(1)
        .describe('Path to the sketch folder. It must contain a .ino file with the same name.'),
      fqbn: z.string().min(1).describe('Fully qualified board name, e.g. arduino:avr:uno.'),
      buildPath: z
        .string()
        .optional()
        .describe('Where to put intermediate build output. Defaults to a temporary directory.'),
      warnings: z
        .enum(['none', 'default', 'more', 'all'])
        .optional()
        .describe('Compiler warning level. arduino-cli defaults to none.'),
      exportBinaries: z
        .boolean()
        .optional()
        .describe('Also copy the binaries into <sketch>/build/<fqbn>/ so they persist.'),
      libraries: z
        .array(z.string())
        .optional()
        .describe('Extra directories holding library collections to build against.'),
      clean: z.boolean().optional().describe('Discard cached build output and rebuild everything.'),
      timeoutMs: z
        .number()
        .int()
        .min(10_000)
        .max(1_800_000)
        .optional()
        .describe('Raise this for a first ESP32 build, which compiles the whole core.'),
      additionalUrls: additionalUrlsField,
    }),
    summarize: (data: CompileData) => summarizeCompile(data),
    handler: async (args, tool): Promise<CompileData> => {
      const roots = deps.ctx.config.projectRoots;
      const host = deps.ctx.os;
      const sketch = await resolveForRecipe(args.sketch, roots, { label: 'sketch' }, host);
      const fqbn = assertFqbn(args.fqbn);
      const explicit = assertAdditionalUrls(args.additionalUrls ?? []);
      // Every path is refused before the first arduino-cli call, so a rejected value
      // never reaches a subprocess, not even discovery's.
      const buildPath = args.buildPath
        ? await resolveForRecipe(
            args.buildPath,
            roots,
            { label: 'buildPath', mustExist: false },
            host,
          )
        : undefined;
      const libraries = await Promise.all(
        (args.libraries ?? []).map((dir) =>
          resolveForRecipe(dir, roots, { label: 'libraries entry' }, host),
        ),
      );
      const { indexes } = await deps.runtime.require();

      const request: CompileRequest = {
        sketch,
        fqbn,
        additionalUrls: indexes.forCall({ explicit }),
      };
      if (buildPath) request.buildPath = buildPath;
      if (libraries.length > 0) request.libraries = libraries;
      if (args.warnings) request.warnings = args.warnings;
      if (args.exportBinaries) request.exportBinaries = true;
      if (args.clean) request.clean = true;

      const started = Date.now();
      const { envelope, outcome } = await runCompile(deps, request, {
        timeoutMs: args.timeoutMs ?? DEFAULT_COMPILE_TIMEOUT_MS,
        signal: tool.signal,
      });

      const artifacts = outcome.success ? await collectArtifacts(outcome.buildPath, request) : [];

      return {
        success: outcome.success,
        sketch,
        fqbn,
        diagnostics: outcome.diagnostics,
        errors: outcome.diagnostics.filter((d) => d.severity === 'error').length,
        warnings: outcome.diagnostics.filter((d) => d.severity === 'warning').length,
        sections: outcome.sections,
        artifacts,
        ...(outcome.buildPath ? { buildPath: outcome.buildPath } : {}),
        remediation: outcome.remediation,
        durationMs: Date.now() - started,
        command: envelope.run.display,
      };
    },
  });
}

/**
 * Compiles and remembers how it went, which is what lets `arduino_upload`
 * refuse binaries a failed compile left behind. Both tools build through this,
 * so neither can compile without the record being kept.
 */
export async function runCompile(
  deps: ArduinoToolDeps,
  request: CompileRequest,
  options: CallOptions,
): Promise<{ envelope: CompileEnvelope; outcome: CompileOutcome }> {
  const { cli } = await deps.runtime.require();
  const envelope = await cli.compile(request, options);
  const outcome = parseCompileEnvelope(envelope, { os: deps.ctx.os });
  deps.builds.record(
    request.sketch,
    request.fqbn,
    compileRecord(outcome.success, outcome.diagnostics),
  );
  return { envelope, outcome };
}

/**
 * The compile JSON reports the build directory but never lists what it produced,
 * so the directory is read. With --export-binaries the same files are copied to
 * `<sketch>/build/<fqbn with dots>`, which is the copy that survives a reboot.
 *
 * The default directory is shared by every FQBN, so anything older than this
 * compile's `build.options.json` is another build's leftover and is not listed: a
 * caller told a `.hex` was produced for a Pico would believe it. Every image a
 * real compile produced is newer, on all 23 boards of the matrix. ESP32's copied
 * `boot_app0.bin` keeps its old date and drops out, which loses nothing: it never
 * changes and arduino-cli finds it in the core, not here.
 */
async function collectArtifacts(
  buildPath: string | undefined,
  request: CompileRequest,
): Promise<string[]> {
  const directories: string[] = [];
  if (buildPath) directories.push(buildPath);
  if (request.exportBinaries) {
    directories.push(path.join(request.sketch, 'build', request.fqbn.replaceAll(':', '.')));
  }

  const found: string[] = [];
  for (const directory of directories) {
    let entries: string[];
    try {
      entries = await fs.readdir(directory);
    } catch {
      continue;
    }
    const compiledAt = await fs
      .stat(path.join(directory, 'build.options.json'))
      .then((s) => s.mtimeMs)
      .catch(() => 0);
    for (const entry of entries) {
      if (!FIRMWARE_EXTENSIONS.includes(path.extname(entry).toLowerCase())) continue;
      const file = path.join(directory, entry);
      const stat = await fs.stat(file).catch(() => undefined);
      if (stat && stat.mtimeMs >= compiledAt) found.push(file);
    }
  }
  return found.sort();
}

const MAX_DIAGNOSTICS_IN_SUMMARY = 8;

function summarizeCompile(data: CompileData): string {
  const lines: string[] = [];

  if (data.success) {
    lines.push(
      `Compiled ${path.basename(data.sketch)} for ${data.fqbn} in ${Math.round(data.durationMs / 1000)}s.`,
    );
    for (const section of data.sections) {
      lines.push(
        section.maxSize === undefined
          ? `  ${section.name}: ${section.size} bytes`
          : `  ${section.name}: ${section.size} of ${section.maxSize} bytes (${section.percentUsed}%)`,
      );
    }
    if (data.artifacts.length > 0) {
      lines.push(`Binaries: ${data.artifacts.map((a) => path.basename(a)).join(', ')}`);
    }
  } else {
    lines.push(`Compiling ${path.basename(data.sketch)} for ${data.fqbn} FAILED.`);
  }

  const shown = data.diagnostics.slice(0, MAX_DIAGNOSTICS_IN_SUMMARY);
  for (const diagnostic of shown) {
    const where = diagnostic.file
      ? `${path.basename(diagnostic.file)}:${diagnostic.line ?? '?'}:${diagnostic.column ?? '?'}: `
      : '';
    lines.push(`  ${diagnostic.severity}: ${where}${diagnostic.message}`);
  }
  if (data.diagnostics.length > shown.length) {
    lines.push(
      `  ...and ${data.diagnostics.length - shown.length} more; see the diagnostics field.`,
    );
  }
  for (const step of data.remediation) lines.push(`-> ${step}`);

  return lines.join('\n');
}
