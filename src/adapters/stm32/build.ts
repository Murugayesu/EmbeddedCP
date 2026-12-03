/**
 * STM32CubeIDE projects and their headless build output.
 *
 * A CubeIDE project is an Eclipse CDT managed-build project: `.project` names
 * it, `.cproject` lists its build configurations (Debug, Release), and the IDE
 * writes `<project>/<configuration>/<name>.elf`. The headless builder prints
 * the make log with plain GCC diagnostics, which is what is parsed here.
 *
 * Every pattern was written against real output from STM32CubeIDE 1.19.0 on
 * Windows building ST's GPIO_IOToggle example (fixtures under
 * `test/fixtures/stm32cubeprogrammer/cubeide-headless-1.19.0/win32/`): GCC prints
 * absolute paths with a drive letter for linked sources and paths relative to
 * the configuration directory for the rest, and the linker reports an
 * undefined reference as `file:line:(section+offset): message`.
 */

import fs from 'node:fs/promises';
import type path from 'node:path';
import { EmbeddedError } from '../../core/errors.js';
import type { Diagnostic } from '../types.js';

export interface CubeIdeProject {
  /** The directory holding `.project` and `.cproject`. */
  dir: string;
  name: string;
  configurations: Array<{ name: string; artifactName?: string; artifactExtension?: string }>;
}

/**
 * Accepts the project directory, either of its two metadata files, or a CubeMX
 * output folder whose IDE project sits in an `STM32CubeIDE` subfolder (the
 * layout CubeMX and ST's example packs both use).
 */
export async function readCubeIdeProject(
  given: string,
  pathApi: path.PlatformPath,
): Promise<CubeIdeProject> {
  const base = pathApi.basename(given);
  const start = base === '.project' || base === '.cproject' ? pathApi.dirname(given) : given;
  for (const dir of [start, pathApi.join(start, 'STM32CubeIDE')]) {
    const project = await readText(pathApi.join(dir, '.project'));
    if (project === undefined) continue;
    const cproject = await readText(pathApi.join(dir, '.cproject'));
    if (cproject === undefined) throw notManaged(dir);
    const name = /<projectDescription>\s*<name>([^<]+)<\/name>/.exec(project)?.[1]?.trim();
    if (!name) {
      throw new EmbeddedError('UNSUPPORTED_PROJECT', `\`${dir}/.project\` has no project name.`, {
        remediation: ['Open the project once in STM32CubeIDE so it rewrites its metadata.'],
      });
    }
    if (!isSingleSegmentName(name)) {
      throw new EmbeddedError(
        'UNSUPPORTED_PROJECT',
        `\`${dir}/.project\` has an invalid project name \`${name}\`.`,
        {
          remediation: ['Open the project once in STM32CubeIDE so it rewrites its metadata.'],
        },
      );
    }
    return { dir, name, configurations: parseConfigurations(cproject) };
  }
  throw new EmbeddedError('UNSUPPORTED_PROJECT', `\`${given}\` is not an STM32CubeIDE project.`, {
    hint: 'stm32_build needs the folder containing the .project and .cproject files.',
    remediation: [
      'Pass the project folder STM32CubeIDE created (it holds .project, .cproject and Core/).',
      'For a Makefile or CMake project, build it with make or cmake, then flash the .elf with stm32_flash.',
    ],
  });
}

function isSingleSegmentName(name: string): boolean {
  return (
    name.length > 0 &&
    name !== '.' &&
    name !== '..' &&
    !name.includes('/') &&
    !name.includes('\\') &&
    // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control chars is intentional.
    !/[\u0000-\u001f\u007f]/.test(name)
  );
}

function notManaged(dir: string): EmbeddedError {
  return new EmbeddedError(
    'UNSUPPORTED_PROJECT',
    `\`${dir}\` is an Eclipse project without a .cproject, so it is not a CubeIDE managed build.`,
    {
      remediation: [
        'Build it the way it is set up (make or cmake), then flash the .elf with stm32_flash.',
      ],
    },
  );
}

async function readText(file: string): Promise<string | undefined> {
  try {
    return await fs.readFile(file, 'utf8');
  } catch {
    return undefined;
  }
}

/** Each build configuration is a `<configuration ... name="Debug" ...>` tag with an artifact. */
export function parseConfigurations(cproject: string): CubeIdeProject['configurations'] {
  const out: CubeIdeProject['configurations'] = [];
  for (const tag of cproject.match(/<configuration\s[^>]*>/g) ?? []) {
    const name = /\sname="([^"]+)"/.exec(tag)?.[1];
    if (!name || !/\sartifactName="/.test(tag) || out.some((c) => c.name === name)) continue;
    const entry: CubeIdeProject['configurations'][number] = { name };
    const artifactName = /\sartifactName="([^"]*)"/.exec(tag)?.[1];
    const artifactExtension = /\sartifactExtension="([^"]*)"/.exec(tag)?.[1];
    if (artifactName) entry.artifactName = artifactName;
    if (artifactExtension) entry.artifactExtension = artifactExtension;
    out.push(entry);
  }
  return out;
}

export interface SizeReport {
  text: number;
  data: number;
  bss: number;
  /** Flash used: text plus initialised data. */
  flashBytes: number;
  /** RAM used statically: data plus bss. */
  ramBytes: number;
}

export interface BuildLog {
  diagnostics: Diagnostic[];
  /** CDT's own tally from `Build Finished. 0 errors, 0 warnings.` */
  reported?: { failed: boolean; errors: number; warnings: number };
  size?: SizeReport;
  /** The headless builder could not find the project in its workspace. */
  noProjectMatched: boolean;
}

const GCC = /^(.+?):(\d+):(?:(\d+):)?\s+(fatal error|error|warning|note):\s+(.*)$/;
const LD_REFERENCE = /^(.+?):(\d+):\(([^)]*)\):\s+(.*)$/;
const LD_LINE = /(?:^|[\\/])ld(?:\.exe)?:\s+(.*)$/;
const MAX_DIAGNOSTICS = 200;

/**
 * Turns the make log into diagnostics. `configDir` is `<project>/<config>`,
 * which relative source paths in the log are relative to.
 */
export function parseBuildLog(
  stdout: string,
  stderr: string,
  configDir: string,
  pathApi: path.PlatformPath,
): BuildLog {
  const diagnostics: Diagnostic[] = [];
  const seen = new Set<string>();
  const add = (d: Diagnostic) => {
    const key = `${d.severity}|${d.file ?? ''}|${d.line ?? ''}|${d.column ?? ''}|${d.message}`;
    if (seen.has(key) || diagnostics.length >= MAX_DIAGNOSTICS) return;
    seen.add(key);
    diagnostics.push(d);
  };
  const fileOf = (raw: string) => pathApi.resolve(configDir, raw.trim());

  const all = `${stdout}\n${stderr}`.replace(/\r\n?/g, '\n').split('\n');
  let collect2: string | undefined;
  for (const line of all) {
    const gcc = GCC.exec(line);
    if (gcc?.[1] && gcc[2] && gcc[4] && gcc[5] !== undefined) {
      const severity = gcc[4] === 'warning' ? 'warning' : gcc[4] === 'note' ? 'note' : 'error';
      const d: Diagnostic = {
        severity,
        message: gcc[5],
        file: fileOf(gcc[1]),
        line: Number(gcc[2]),
      };
      if (gcc[3]) d.column = Number(gcc[3]);
      add(d);
      continue;
    }
    const ref = LD_REFERENCE.exec(line);
    if (ref?.[1] && ref[2] && ref[4] && !LD_LINE.test(line)) {
      add({
        severity: 'error',
        message: ref[4],
        file: fileOf(ref[1]),
        line: Number(ref[2]),
        code: 'LINK',
      });
      continue;
    }
    const ld = LD_LINE.exec(line)?.[1];
    if (ld !== undefined && !/in function [`']/.test(ld)) {
      const overflow = /region [`']?(\w+)'? overflowed/.test(ld);
      add({ severity: 'error', message: ld.trim(), code: overflow ? 'SIZE_OVERFLOW' : 'LINK' });
      continue;
    }
    const c2 = /^collect2(?:\.exe)?:\s+error:\s+(.*)$/.exec(line)?.[1];
    if (c2) collect2 = c2;
  }
  // `ld returned 1 exit status` adds nothing once the cause has been reported.
  if (collect2 && !diagnostics.some((d) => d.severity === 'error')) {
    add({ severity: 'error', message: collect2, code: 'LINK' });
  }

  const log: BuildLog = {
    diagnostics,
    noProjectMatched: /No Project matched/i.test(stdout + stderr),
  };
  const tally = /Build (Finished|Failed)\.\s*(\d+)\s+errors?,\s*(\d+)\s+warnings?/i.exec(stdout);
  if (tally?.[1] && tally[2] && tally[3]) {
    log.reported = {
      failed: tally[1].toLowerCase() === 'failed',
      errors: Number(tally[2]),
      warnings: Number(tally[3]),
    };
  }
  const size = /^\s*text\s+data\s+bss\s+dec\s+hex\s+filename\s*\n\s*(\d+)\s+(\d+)\s+(\d+)\s/m.exec(
    stdout.replace(/\r\n?/g, '\n'),
  );
  if (size?.[1] && size[2] && size[3]) {
    const [text, data, bss] = [Number(size[1]), Number(size[2]), Number(size[3])];
    log.size = { text, data, bss, flashBytes: text + data, ramBytes: data + bss };
  }
  return log;
}

/** Firmware the configuration directory holds after a build, newest formats first. */
export async function findArtifacts(
  configDir: string,
  pathApi: path.PlatformPath,
): Promise<string[]> {
  let names: string[];
  try {
    names = await fs.readdir(configDir);
  } catch {
    return [];
  }
  const order = ['.elf', '.hex', '.bin', '.srec'];
  return names
    .filter((n) => order.includes(pathApi.extname(n).toLowerCase()))
    .sort(
      (a, b) =>
        order.indexOf(pathApi.extname(a).toLowerCase()) -
        order.indexOf(pathApi.extname(b).toLowerCase()),
    )
    .map((n) => pathApi.join(configDir, n));
}
