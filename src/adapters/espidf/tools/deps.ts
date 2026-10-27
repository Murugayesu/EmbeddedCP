/**
 * What every esp_* tool is handed, and the checks they share.
 */

import { z } from 'zod';
import { EmbeddedError } from '../../../core/errors.js';
import { resolveInsideRoots } from '../../arduino/index.js';
import type { AdapterContext } from '../../types.js';
import type { IdfFs } from '../files.js';
import { readIfPresent } from '../files.js';
import type { IdfRuntime } from '../runtime.js';

export interface EspToolDeps {
  ctx: AdapterContext;
  runtime: IdfRuntime;
  files: IdfFs;
}

/**
 * Chip names esptool accepts. Validated here so a typo fails with the list of
 * valid names rather than esptool's argparse usage dump.
 */
export const CHIP = z
  .string()
  .regex(/^(esp32[a-z0-9]*|esp8266)$/, 'A chip name such as esp32, esp32s3 or esp32c3.')
  .describe('Chip type, e.g. esp32, esp32s3, esp32c3. Omit to let esptool detect it.');

export const PORT = z
  .string()
  .optional()
  .describe(
    'Serial port, e.g. COM5 or /dev/cu.usbserial-0001. Inferred only when exactly one ' +
      'connected port is behind a CP210x, CH34x, FTDI or Espressif USB bridge.',
  );

export function isDryRun(args: object): boolean {
  return (args as { dryRun?: boolean }).dryRun === true;
}

export interface ResolvedProject {
  project: string;
  buildDir: string;
}

/**
 * Resolves a project and its build directory inside the allowed roots, and
 * checks it is an ESP-IDF project rather than, say, an Arduino sketch folder.
 */
export async function resolveProject(
  deps: EspToolDeps,
  projectArg: string,
  buildDirArg: string | undefined,
): Promise<ResolvedProject> {
  const roots = deps.ctx.config.projectRoots;
  const project = await resolveInsideRoots(projectArg, roots, { label: 'project' });
  const cmake = await readIfPresent(deps.files, deps.ctx.os.path.join(project, 'CMakeLists.txt'));
  if (cmake === undefined) {
    throw new EmbeddedError('UNSUPPORTED_PROJECT', `${project} has no CMakeLists.txt.`, {
      hint: 'An ESP-IDF project has a top-level CMakeLists.txt that includes project.cmake.',
      remediation: [
        'Point `project` at the folder holding the top-level CMakeLists.txt.',
        'To start one, copy an example such as examples/get-started/hello_world from the ESP-IDF directory.',
        'For an Arduino sketch, use the arduino_ tools instead.',
      ],
      details: { project },
    });
  }
  if (!/project\.cmake/.test(cmake)) {
    throw new EmbeddedError(
      'UNSUPPORTED_PROJECT',
      `${project}/CMakeLists.txt does not include ESP-IDF's project.cmake.`,
      {
        remediation: [
          'Check this is the top-level project folder, not a component (such as main/).',
          'An ESP-IDF project needs: include($ENV{IDF_PATH}/tools/cmake/project.cmake)',
        ],
        details: { project },
      },
    );
  }
  const buildDir = buildDirArg
    ? await resolveInsideRoots(buildDirArg, roots, { label: 'buildDir', mustExist: false })
    : deps.ctx.os.path.join(project, 'build');
  return { project, buildDir };
}

/** Throttles build progress to whole-percent steps; ninja prints a line per object. */
export function ninjaProgress(
  report: (done: number, total: number) => void,
): (line: string) => void {
  let last = -1;
  return (line) => {
    const m = /^\[(\d+)\/(\d+)\]/.exec(line);
    if (!m) return;
    const done = Number(m[1]);
    const total = Number(m[2]);
    const percent = Math.floor((done / total) * 100);
    if (percent === last) return;
    last = percent;
    report(done, total);
  };
}
