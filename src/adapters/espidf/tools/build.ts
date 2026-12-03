/**
 * Building an ESP-IDF project.
 *
 * A failed build is a result, not an error: it returns `success: false` with
 * diagnostics. Errors are kept for when the question could not be asked: no
 * ESP-IDF, a path outside the allowed roots, a timeout.
 *
 * Tier `none`, annotated not-read-only: it writes the build directory and, the
 * first time, `sdkconfig`, but touches no hardware. It is also open-world: the
 * IDF component manager downloads dependencies a project declares in
 * `idf_component.yml`.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { ToolRegistrar } from '../../../mcp/registrar.js';
import type { Diagnostic } from '../../types.js';
import { idfBuildArgv, idfSizeArgv } from '../argv.js';
import { readIfPresent } from '../files.js';
import type { FlashPlan } from '../flasher-args.js';
import { loadFlashPlan } from '../flasher-args.js';
import type { BinarySize } from '../parse-build.js';
import { parseBuildOutput } from '../parse-build.js';
import type { IdfSetup } from '../runtime.js';
import type { EspToolDeps } from './deps.js';
import { ninjaProgress, refuseEsp8266Project, resolveProject } from './deps.js';

/**
 * Past roughly this many characters, the deepest ESP-IDF object paths under the
 * build directory exceed CMake's 250-character object path limit on Windows.
 * Measured on 5.5.5: a 151-character build directory failed, a 62-character one
 * built. The exact limit depends on which components are built, so this only
 * warns, and the parsed failure is what decides.
 */
const WINDOWS_BUILD_DIR_WARN_CHARS = 100;

export interface MemoryRegion {
  name: string;
  usedBytes: number;
  totalBytes?: number;
  freeBytes?: number;
}

interface BuildData {
  success: boolean;
  project: string;
  buildDir: string;
  target?: string;
  diagnostics: Diagnostic[];
  errors: number;
  warnings: number;
  sizes: BinarySize[];
  memory?: MemoryRegion[];
  /** Offsets and files to flash, from flasher_args.json. */
  images?: Array<{ offset: string; file: string; bytes: number }>;
  hints: string[];
  remediation: string[];
  notes: string[];
  durationMs: number;
  command: string;
  idf: { version?: string; path: string; envSource: string };
}

export function registerBuildTool(reg: ToolRegistrar, deps: EspToolDeps): void {
  reg.tool({
    name: 'esp_build',
    title: 'Build an ESP-IDF project',
    output: z.object({
      success: z.boolean(),
      project: z.string(),
      buildDir: z.string(),
      target: z.string().optional(),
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
      sizes: z.array(
        z.object({
          kind: z.enum(['app', 'bootloader']),
          binary: z.string().optional(),
          sizeBytes: z.number(),
          limitBytes: z.number().optional(),
          freeBytes: z.number(),
          freePercent: z.number(),
        }),
      ),
      memory: z
        .array(
          z.object({
            name: z.string(),
            usedBytes: z.number(),
            totalBytes: z.number().optional(),
            freeBytes: z.number().optional(),
          }),
        )
        .optional(),
      images: z
        .array(z.object({ offset: z.string(), file: z.string(), bytes: z.number() }))
        .optional(),
      hints: z.array(z.string()),
      remediation: z.array(z.string()),
      notes: z.array(z.string()),
      durationMs: z.number(),
      command: z.string(),
      idf: z.object({ version: z.string().optional(), path: z.string(), envSource: z.string() }),
    }),
    description:
      'Runs `idf.py build` for an ESP-IDF project and returns compiler, linker and CMake ' +
      'diagnostics with file and line, the app and bootloader sizes against their partitions, ' +
      'RAM usage per region, and the images esp_flash will write. A failed build returns ' +
      'success: false with diagnostics; it is not an error. The first build of a project ' +
      'takes minutes.',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    input: z.object({
      project: z
        .string()
        .min(1)
        .describe('Path to the project folder holding the top-level CMakeLists.txt.'),
      buildDir: z.string().optional().describe('Build directory. Defaults to <project>/build.'),
      memoryReport: z
        .boolean()
        .optional()
        .describe(
          'Also report RAM/flash usage per memory region (idf.py size). Default true; adds a few seconds.',
        ),
      timeoutMs: z
        .number()
        .int()
        .min(10_000)
        .max(3_600_000)
        .optional()
        .describe('Defaults to the server build timeout. A first build compiles all of ESP-IDF.'),
    }),
    summarize: (data: BuildData) => summarizeBuild(data),
    handler: async (args, tool): Promise<BuildData> => {
      const { project, buildDir } = await resolveProject(deps, args.project, args.buildDir);
      await refuseEsp8266Project(deps, project);
      const setup = await deps.runtime.require();
      const notes: string[] = [];
      if (deps.ctx.os.platform === 'win32' && buildDir.length > WINDOWS_BUILD_DIR_WARN_CHARS) {
        notes.push(
          `The build directory is ${buildDir.length} characters long; on Windows ESP-IDF object paths can exceed the path limit past about ${WINDOWS_BUILD_DIR_WARN_CHARS}. If the build fails with "opening dependency file", pass a shorter buildDir.`,
        );
      }

      const started = Date.now();
      const progress = ninjaProgress((done, total) => {
        void tool.progress({ progress: done, total, message: `Compiling ${done}/${total}` });
      });
      const run = await deps.runtime.runIdf(setup, idfBuildArgv({ project, buildDir }), {
        cwd: project,
        timeoutMs: args.timeoutMs ?? deps.ctx.config.limits.buildTimeoutMs,
        signal: tool.signal,
        onLine: progress,
      });
      const outcome = parseBuildOutput(run.stdout, run.stderr);
      const success = run.code === 0;

      const data: BuildData = {
        success,
        project,
        buildDir,
        diagnostics: outcome.diagnostics,
        errors: outcome.diagnostics.filter((d) => d.severity === 'error').length,
        warnings: outcome.diagnostics.filter((d) => d.severity === 'warning').length,
        sizes: outcome.sizes,
        hints: outcome.hints,
        remediation: remediationFor(outcome, success, deps.ctx.os.platform),
        notes,
        durationMs: 0,
        command: run.display,
        idf: {
          path: setup.install.idfPath,
          envSource: setup.env.source,
          ...(setup.install.version ? { version: setup.install.version } : {}),
        },
      };
      if (!success && data.errors === 0) {
        data.diagnostics.push({
          severity: 'error',
          message:
            outcome.fallbackMessage ??
            `idf.py exited with code ${run.code} without a recognisable error.`,
        });
        data.errors = 1;
      }

      if (success) {
        const target = await readTarget(deps, buildDir);
        if (target) data.target = target;
        try {
          data.images = describeImages(await loadFlashPlan(buildDir, deps.files, deps.ctx.os.path));
        } catch (err) {
          notes.push(`Built, but the flash plan could not be read: ${(err as Error).message}`);
        }
        if (args.memoryReport ?? true) {
          const memory = await memoryReport(deps, setup, project, buildDir, tool.signal);
          if (memory) data.memory = memory;
        }
      }
      data.durationMs = Date.now() - started;
      return data;
    },
  });
}

function describeImages(plan: FlashPlan): BuildData['images'] {
  return plan.images.map((i) => ({
    offset: `0x${i.offset.toString(16)}`,
    file: i.file,
    bytes: i.bytes,
  }));
}

async function readTarget(deps: EspToolDeps, buildDir: string): Promise<string | undefined> {
  const text = await readIfPresent(
    deps.files,
    deps.ctx.os.path.join(buildDir, 'project_description.json'),
  );
  if (!text) return undefined;
  try {
    const target = (JSON.parse(text) as { target?: unknown }).target;
    return typeof target === 'string' ? target : undefined;
  } catch {
    return undefined;
  }
}

/** `idf.py size --format json2`: shape verified on 5.5.5 (test/fixtures/esp-idf/5.5.5/win32/size.json2.json). */
async function memoryReport(
  deps: EspToolDeps,
  setup: IdfSetup,
  project: string,
  buildDir: string,
  signal: AbortSignal,
): Promise<MemoryRegion[] | undefined> {
  const out = deps.ctx.os.path.join(buildDir, 'embedded-mcp-size.json');
  try {
    const run = await deps.runtime.runIdf(setup, idfSizeArgv({ project, buildDir }, out), {
      cwd: project,
      timeoutMs: 120_000,
      signal,
    });
    if (run.code !== 0) return undefined;
    return parseSizeJson2(await deps.files.readText(out));
  } catch {
    return undefined;
  } finally {
    await fs.unlink(out).catch(() => {});
  }
}

export function parseSizeJson2(text: string): MemoryRegion[] | undefined {
  try {
    const layout = (JSON.parse(text) as { layout?: unknown }).layout;
    if (!Array.isArray(layout)) return undefined;
    const regions: MemoryRegion[] = [];
    for (const entry of layout as Array<{
      name?: unknown;
      total?: unknown;
      used?: unknown;
      free?: unknown;
    }>) {
      if (typeof entry.name !== 'string' || typeof entry.used !== 'number') continue;
      const region: MemoryRegion = { name: entry.name, usedBytes: entry.used };
      // Flash code/data report total 0: they are bounded by the partition, not a region.
      if (typeof entry.total === 'number' && entry.total > 0) {
        region.totalBytes = entry.total;
        if (typeof entry.free === 'number') region.freeBytes = entry.free;
      }
      regions.push(region);
    }
    return regions;
  } catch {
    return undefined;
  }
}

function remediationFor(
  outcome: ReturnType<typeof parseBuildOutput>,
  success: boolean,
  platform: string,
): string[] {
  if (success) return [];
  const steps: string[] = [];
  if (outcome.longPath && platform === 'win32') {
    steps.push(
      'This is the Windows path-length limit, not a code error. Pass a short buildDir inside an allowed root (for example C:\\esp-build\\<project>), or move the project closer to the drive root.',
    );
  }
  if (outcome.diagnostics.some((d) => d.code === 'SIZE_OVERFLOW')) {
    steps.push(
      'The firmware does not fit. Enlarge the app partition (a custom partitions.csv, or a larger flash size in menuconfig), or reduce code size with CONFIG_COMPILER_OPTIMIZATION_SIZE.',
    );
  }
  if (outcome.diagnostics.some((d) => d.code === 'LINK')) {
    steps.push(
      'An undefined reference usually means a missing source file in main/CMakeLists.txt SRCS, or a component missing from REQUIRES/PRIV_REQUIRES.',
    );
  }
  return steps;
}

const MAX_IN_SUMMARY = 8;

function summarizeBuild(data: BuildData): string {
  const name = path.basename(data.project);
  const lines: string[] = [];
  const secs = Math.round(data.durationMs / 1000);
  if (data.success) {
    lines.push(`Built ${name}${data.target ? ` for ${data.target}` : ''} in ${secs}s.`);
    for (const s of data.sizes) {
      lines.push(
        `  ${s.kind}${s.binary ? ` ${s.binary}` : ''}: ${s.sizeBytes} bytes, ${s.freePercent}% of ${s.limitBytes ?? '?'} free`,
      );
    }
    for (const m of data.memory ?? []) {
      lines.push(
        m.totalBytes
          ? `  ${m.name}: ${m.usedBytes} of ${m.totalBytes} bytes used`
          : `  ${m.name}: ${m.usedBytes} bytes`,
      );
    }
    if (data.images) {
      lines.push(
        `Images: ${data.images.map((i) => `${i.offset} ${path.basename(i.file)}`).join(', ')}`,
      );
    }
  } else {
    lines.push(`Building ${name} FAILED (${data.errors} error(s), ${data.warnings} warning(s)).`);
  }
  const shown = data.diagnostics.filter((d) => d.severity !== 'note').slice(0, MAX_IN_SUMMARY);
  for (const d of shown) {
    const where = d.file
      ? `${path.basename(d.file)}:${d.line ?? '?'}${d.column ? `:${d.column}` : ''}: `
      : '';
    lines.push(`  ${d.severity}: ${where}${d.message.split('\n')[0]}`);
  }
  if (data.diagnostics.length > shown.length) {
    lines.push(`  ...${data.diagnostics.length - shown.length} more in the diagnostics field.`);
  }
  for (const h of data.hints) lines.push(`HINT: ${h}`);
  for (const r of data.remediation) lines.push(`-> ${r}`);
  for (const n of data.notes) lines.push(`Note: ${n}`);
  return lines.join('\n');
}
