/**
 * What the pio_* tools share: finding the project, and building one environment.
 *
 * `pio_build` and `pio_upload` build through the same function, so an upload can
 * never compile differently from what a build reported.
 */

import type { Dirent } from 'node:fs';
import fs from 'node:fs/promises';
import type { ToolContext } from '../../../mcp/registrar.js';
import { resolveInsideRoots } from '../../arduino/index.js';
import type { AdapterContext } from '../../types.js';
import { buildArgv } from '../argv.js';
import type { PioEnvironment, ProjectConfig } from '../config.js';
import { longPathSteps } from '../errors.js';
import type { RunOutcome } from '../parse.js';
import { missingHeader, PIO_CODES, parseRunOutput } from '../parse.js';
import { assertPioSafePath } from '../paths.js';
import { assertInsideRoots } from '../project-code.js';
import type { PioRuntime } from '../runtime.js';

export interface PioToolDeps {
  ctx: AdapterContext;
  runtime: PioRuntime;
}

export interface LoadedProject {
  project: string;
  config: ProjectConfig;
}

export async function loadProject(
  deps: PioToolDeps,
  dir: string,
  signal: AbortSignal,
): Promise<LoadedProject> {
  // Checked as given and as resolved: a link inside a root can lead to a folder whose
  // name the caller never typed, and the resolved form is what SCons receives.
  assertPioSafePath(dir, 'project', deps.ctx.os);
  const project = assertPioSafePath(
    await resolveInsideRoots(dir, deps.ctx.config.projectRoots, { label: 'project' }),
    'project',
    deps.ctx.os,
  );
  await deps.runtime.require();
  return { project, config: await deps.runtime.projectConfig(project, signal) };
}

export interface FirmwareFile {
  path: string;
  bytes: number;
  modified: string;
}

export interface EnvBuild {
  env: string;
  board?: string;
  success: boolean;
  diagnostics: RunOutcome['diagnostics'];
  errors: number;
  warnings: number;
  ram?: RunOutcome['ram'];
  flash?: RunOutcome['flash'];
  /** The image an upload writes, when the build produced one. */
  firmware?: FirmwareFile;
  /** Every image in the build folder, such as an ESP32's bootloader and partitions. */
  images: FirmwareFile[];
  remediation: string[];
  notes: string[];
  durationMs: number;
  command: string;
}

/** The order an upload reaches for them; `.elf` last because it holds debug data too. */
const IMAGE_EXTENSIONS = ['.uf2', '.bin', '.hex', '.elf'];

/**
 * `build_dir` can be moved by the project or by `PLATFORMIO_BUILD_DIR`, which is
 * the fix for a long project path on Windows. Relative values are from the project.
 */
export async function buildDirFor(
  deps: PioToolDeps,
  project: string,
  config: ProjectConfig,
  env: string,
): Promise<string> {
  const { os } = deps.ctx;
  const p = os.path;
  const own = os.env.PLATFORMIO_BUILD_DIR;
  // The environment variable is the user's. A value from platformio.ini is the project's,
  // and the firmware found there gets uploaded, so it must stay inside the roots.
  const base =
    own !== undefined
      ? p.resolve(project, own)
      : await assertInsideRoots(
          os,
          project,
          'build_dir',
          config.buildDir ?? p.join('.pio', 'build'),
          deps.ctx.config.projectRoots,
        );
  return assertPioSafePath(p.join(base, env), 'build_dir', os);
}

/**
 * The output names no file when nothing needed rebuilding, so the folder is read.
 * A project can rename the output with PROGNAME, so `firmware` is only preferred.
 */
async function readImages(
  deps: PioToolDeps,
  buildDir: string,
): Promise<{ images: FirmwareFile[]; firmware?: FirmwareFile }> {
  const p = deps.ctx.os.path;
  let entries: Dirent[];
  try {
    entries = await fs.readdir(buildDir, { withFileTypes: true });
  } catch {
    return { images: [] };
  }
  const images: FirmwareFile[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !IMAGE_EXTENSIONS.includes(p.extname(entry.name).toLowerCase()))
      continue;
    const path = p.join(buildDir, entry.name);
    const stat = await fs.stat(path);
    images.push({ path, bytes: stat.size, modified: stat.mtime.toISOString() });
  }
  images.sort((a, b) => a.path.localeCompare(b.path));

  const named = (ext: string) =>
    images.find((i) => p.basename(i.path).toLowerCase() === `firmware${ext}`);
  const firmware = IMAGE_EXTENSIONS.map(named).find((i) => i !== undefined);
  return firmware ? { images, firmware } : { images };
}

/**
 * PlatformIO's flash figure comes from a per-platform pattern over section names,
 * and it can miss most of the image. Verified on `pico` with the mbed core: it
 * printed 4,034 bytes for a 74,612-byte `firmware.bin`. A raw `.bin` is what gets
 * written, so it is the honest number when the two disagree this far.
 */
export function understatedFlash(build: EnvBuild): string | undefined {
  const raw = build.images.find((i) => /(?:^|[\\/])firmware\.bin$/i.test(i.path));
  if (!raw || !build.flash || build.flash.usedBytes * 2 >= raw.bytes) return undefined;
  return (
    `PlatformIO reports ${build.flash.usedBytes} bytes of flash used, but firmware.bin is ` +
    `${raw.bytes} bytes. Trust the file size when judging free flash.`
  );
}

export function buildRemediation(
  diagnostics: RunOutcome['diagnostics'],
  platform: string,
): string[] {
  const steps = new Set<string>();
  for (const d of diagnostics) {
    if (d.code === PIO_CODES.missingLibrary) {
      const header = missingHeader(d) ?? 'that header';
      steps.add(
        `Add the library providing ${header} to lib_deps in platformio.ini; https://registry.platformio.org/search?q=header:${encodeURIComponent(header)} lists candidates.`,
      );
    } else if (d.code === PIO_CODES.sizeOverflow) {
      steps.add('Remove code or data, or choose a board with more memory.');
    } else if (d.code === PIO_CODES.link) {
      steps.add(
        'Define every function that is declared and called, or add the library that defines it.',
      );
    } else if (d.code === PIO_CODES.pathTooLong && platform === 'win32') {
      for (const step of longPathSteps()) steps.add(step);
    } else if (d.code === PIO_CODES.package) {
      steps.add(
        'Check the internet connection and that the package name in platformio.ini exists, then try again. Finished downloads are kept.',
      );
    }
  }
  return [...steps];
}

/** Compile counts for progress: PlatformIO prints no total, so none is claimed. */
export function progressReporter(tool: ToolContext, label: string): (line: string) => void {
  let steps = 0;
  return (line: string) => {
    const compiling = /^(?:Compiling|Linking|Archiving|Building) \S/.test(line);
    const installing = /(?:Tool|Platform|Library) Manager: Installing (\S+)/.exec(line)?.[1];
    if (!compiling && !installing) return;
    steps += 1;
    const message = installing
      ? `${label}: downloading ${installing}; a first download can take minutes`
      : `${label}: ${line.slice(0, 120)}`;
    void tool.progress({ progress: steps, message });
  };
}

export async function buildEnv(
  deps: PioToolDeps,
  loaded: LoadedProject,
  env: PioEnvironment,
  options: { timeoutMs: number; tool: ToolContext },
): Promise<EnvBuild> {
  const { project, config } = loaded;
  const started = Date.now();
  const buildDir = await buildDirFor(deps, project, config, env.name);
  const run = await deps.runtime.run(buildArgv(project, env.name), {
    timeoutMs: options.timeoutMs,
    signal: options.tool.signal,
    onLine: progressReporter(options.tool, env.name),
  });
  const outcome = parseRunOutput(run.stdout, run.stderr, project, deps.ctx.os);
  const success = run.code === 0;
  if (!success && !outcome.diagnostics.some((d) => d.severity === 'error')) {
    outcome.diagnostics.push({
      severity: 'error',
      message: `pio exited with code ${run.code} without a recognisable error.`,
    });
  }
  const build: EnvBuild = {
    env: env.name,
    success,
    diagnostics: outcome.diagnostics,
    errors: outcome.diagnostics.filter((d) => d.severity === 'error').length,
    warnings: outcome.diagnostics.filter((d) => d.severity === 'warning').length,
    images: [],
    remediation: success ? [] : buildRemediation(outcome.diagnostics, deps.ctx.os.platform),
    notes: [],
    durationMs: 0,
    command: run.display,
  };
  if (env.board) build.board = env.board;
  if (outcome.ram) build.ram = outcome.ram;
  if (outcome.flash) build.flash = outcome.flash;
  if (success) {
    const { images, firmware } = await readImages(deps, buildDir);
    build.images = images;
    if (firmware) build.firmware = firmware;
    const understated = understatedFlash(build);
    if (understated) build.notes.push(understated);
  }
  build.durationMs = Date.now() - started;
  return build;
}

export function isDryRun(args: object): boolean {
  return (args as { dryRun?: boolean }).dryRun === true;
}

/** The registrar adds `confirm` to a tiered tool's schema, so it is not in the tool's own type. */
export function isConfirmed(args: object): boolean {
  return (args as { confirm?: boolean }).confirm === true;
}
