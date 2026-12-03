/**
 * Turning a crash log into function names and source lines.
 *
 * A panic only prints addresses, and only the ELF from the exact build can name
 * them. The caller already has the log (from serial_read) and the build, so this
 * is a pure read: no chip is involved, and it works on a board that is no longer
 * connected.
 *
 * The toolchain comes from the ELF rather than from the project, because an ELF
 * built by PlatformIO or Arduino has no project_description.json to ask: the
 * header's machine type says which addr2line can read it.
 */

import { createHash } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import { EmbeddedError } from '../../../core/errors.js';
import type { ToolRegistrar } from '../../../mcp/registrar.js';
import { resolveInsideRoots } from '../../arduino/index.js';
import { isInsideDir, readIfPresent } from '../files.js';
import type { DecodedFrame, PanicReport } from '../parse-panic.js';
import { parseAddr2line, parsePanic } from '../parse-panic.js';
import type { ElfArch } from '../specs.js';
import { addr2lineSpec } from '../specs.js';
import type { EspToolDeps } from './deps.js';
import { resolveProject } from './deps.js';

const ADDR2LINE_TIMEOUT_MS = 30_000;
const MAX_LOG_CHARS = 200_000;

const ELF_MAGIC = [0x7f, 0x45, 0x4c, 0x46];
const E_MACHINE_OFFSET = 18;
const MACHINES: Record<number, ElfArch> = { 94: 'xtensa', 243: 'riscv' };

interface DecodeData {
  reason?: string;
  corrupted: boolean;
  elf: string;
  arch: ElfArch;
  frames: DecodedFrame[];
  /** False when the firmware that crashed was not built from this ELF. */
  elfMatches?: boolean;
  notes: string[];
  command?: string;
}

export function registerDecodeBacktraceTool(reg: ToolRegistrar, deps: EspToolDeps): void {
  reg.tool({
    name: 'esp_decode_backtrace',
    title: 'Decode an ESP32 panic into source lines',
    output: z.object({
      reason: z.string().optional(),
      corrupted: z.boolean(),
      elf: z.string(),
      arch: z.enum(['xtensa', 'riscv']),
      frames: z.array(
        z.object({
          address: z.string(),
          source: z.enum(['pc', 'backtrace', 'ra', 'stack']),
          function: z.string().optional(),
          file: z.string().optional(),
          line: z.number().optional(),
          inlined: z
            .array(
              z.object({
                function: z.string(),
                file: z.string().optional(),
                line: z.number().optional(),
              }),
            )
            .optional(),
        }),
      ),
      elfMatches: z.boolean().optional(),
      notes: z.array(z.string()),
      command: z.string().optional(),
    }),
    description:
      'Takes the text of a crash (Guru Meditation, abort, assert, Backtrace lines, or a RISC-V ' +
      'register and stack dump, as serial_read returned it) and the ELF of the same build, and ' +
      'returns the function, file and line of each address using addr2line. Give `project` for ' +
      'an ESP-IDF build or `elf` for one from PlatformIO or Arduino. Touches no hardware.',
    input: z.object({
      text: z.string().min(1).max(MAX_LOG_CHARS).describe('The panic output, as captured.'),
      project: z.string().optional().describe('Built ESP-IDF project folder. Give this or `elf`.'),
      buildDir: z.string().optional().describe('Build directory, if not <project>/build.'),
      elf: z.string().optional().describe('The firmware .elf file. Give this or `project`.'),
    }),
    summarize: (data: DecodeData) => summarizeDecode(data),
    handler: async (args, tool): Promise<DecodeData> => {
      if ((args.project === undefined) === (args.elf === undefined)) {
        throw new EmbeddedError('INVALID_ARGUMENT', 'Give exactly one of `project` or `elf`.', {
          remediation: [
            'Pass `project` for an ESP-IDF build, or `elf` for the .elf another tool built.',
          ],
        });
      }
      const elf = await resolveElf(deps, args);
      const arch = await elfArch(deps, elf);
      const panic = parsePanic(args.text);
      const notes = await matchNotes(deps, elf, panic);
      const data: DecodeData = {
        ...(panic.reason ? { reason: panic.reason } : {}),
        corrupted: panic.corrupted,
        elf,
        arch,
        frames: [],
        notes: notes.lines,
        ...(notes.matches !== undefined ? { elfMatches: notes.matches } : {}),
      };
      if (panic.addresses.length === 0) {
        data.notes.push('The text holds no code addresses to decode.');
        return data;
      }

      const probe = await deps.runtime.probe();
      const tool2 = await deps.ctx.locator.locate(
        addr2lineSpec(arch, probe.env?.pathEntries ?? []),
      );
      if (!tool2) {
        throw new EmbeddedError(
          'TOOLCHAIN_NOT_FOUND',
          `No ${arch === 'xtensa' ? 'Xtensa' : 'RISC-V'} addr2line was found.`,
          {
            hint: 'It ships with the ESP-IDF toolchain, the Arduino ESP32 core and PlatformIO.',
            remediation: [
              'Install the toolchain for this chip through EIM, or the ESP32 core in Arduino.',
              'Run esp_doctor to check the ESP-IDF environment.',
            ],
          },
        );
      }
      const run = await deps.ctx.runner.run(
        tool2.path,
        ['-pfiaC', '-e', elf, ...panic.addresses.map((a) => a.address)],
        { timeoutMs: ADDR2LINE_TIMEOUT_MS, signal: tool.signal, maxOutputBytes: 1024 * 1024 },
      );
      if (run.code !== 0) {
        throw new EmbeddedError('TOOL_FAILED', `addr2line exited with code ${run.code}.`, {
          stderrTail: run.stderr,
          remediation: ['Check that the ELF is complete and from a finished build.'],
          details: { elf },
        });
      }
      data.frames = parseAddr2line(run.stdout, panic.addresses);
      data.command = run.display;
      return data;
    },
  });
}

async function resolveElf(
  deps: EspToolDeps,
  args: { project?: string | undefined; buildDir?: string | undefined; elf?: string | undefined },
): Promise<string> {
  if (args.elf !== undefined) {
    return resolveInsideRoots(args.elf, deps.ctx.config.projectRoots, { label: 'elf' });
  }
  const { buildDir } = await resolveProject(deps, args.project ?? '', args.buildDir);
  const api = deps.ctx.os.path;
  const description = api.join(buildDir, 'project_description.json');
  const text = await readIfPresent(deps.files, description);
  let name: unknown;
  try {
    name = text === undefined ? undefined : (JSON.parse(text) as { app_elf?: unknown }).app_elf;
  } catch {
    name = undefined;
  }
  const file = typeof name === 'string' ? api.resolve(buildDir, name) : undefined;
  const realBuildDir = (await deps.files.realpath(buildDir)) ?? api.resolve(buildDir);
  const realFile =
    file && isInsideDir(file, buildDir, api) ? await deps.files.realpath(file) : undefined;
  if (!file || !realFile || !isInsideDir(realFile, realBuildDir, api)) {
    throw new EmbeddedError('ARTIFACT_INVALID', `No usable ELF is named in ${description}.`, {
      remediation: ['Build the project with esp_build, or pass `elf` directly.'],
      details: { description },
    });
  }
  return file;
}

async function elfArch(deps: EspToolDeps, elf: string): Promise<ElfArch> {
  let head: Uint8Array;
  try {
    head = await deps.files.readBytes(elf, E_MACHINE_OFFSET + 2);
  } catch {
    throw new EmbeddedError('ARTIFACT_INVALID', `${elf} cannot be read.`, {
      remediation: ['Build the project first, or check the path.'],
      details: { elf },
    });
  }
  const isElf = ELF_MAGIC.every((byte, i) => head[i] === byte);
  const machine = (head[E_MACHINE_OFFSET] ?? 0) | ((head[E_MACHINE_OFFSET + 1] ?? 0) << 8);
  const arch = isElf ? MACHINES[machine] : undefined;
  if (!arch) {
    throw new EmbeddedError('ARTIFACT_INVALID', `${elf} is not an ESP32 family ELF file.`, {
      hint: 'A .bin has no symbols; addresses can only be named from the .elf beside it.',
      remediation: ['Pass the .elf from the same build as the firmware that crashed.'],
      details: { elf, machine },
    });
  }
  return arch;
}

/**
 * A stale ELF names plausible but wrong functions, which is worse than no answer,
 * so the hash the firmware printed is checked against the file when it is there.
 */
async function matchNotes(
  deps: EspToolDeps,
  elf: string,
  panic: PanicReport,
): Promise<{ lines: string[]; matches?: boolean }> {
  if (!panic.elfSha256Prefix) return { lines: [] };
  const digest = createHash('sha256')
    .update(await deps.files.readBytes(elf))
    .digest('hex');
  if (digest.startsWith(panic.elfSha256Prefix)) return { lines: [], matches: true };
  return {
    matches: false,
    lines: [
      `This ELF is not the one the crashed firmware was built from (it reports ${panic.elfSha256Prefix}, the file is ${digest.slice(0, panic.elfSha256Prefix.length)}). Rebuild and reflash, or the lines below may name the wrong code.`,
    ],
  };
}

const LABEL: Record<DecodedFrame['source'], string> = {
  pc: 'crashed at',
  backtrace: 'called from',
  ra: 'return address',
  stack: 'on the stack',
};

function describeFrame(f: DecodedFrame): string {
  const where = f.function
    ? `${f.function}${f.file ? ` (${path.basename(f.file.replaceAll('\\', '/'))}${f.line ? `:${f.line}` : ''})` : ''}`
    : 'no symbol (ROM code, or another build)';
  return `  ${LABEL[f.source]} ${f.address}: ${where}`;
}

function summarizeDecode(data: DecodeData): string {
  const lines = [data.reason ? `${data.reason}.` : 'No panic reason in the text.'];
  lines.push(...data.notes.map((n) => `WARNING: ${n}`));
  if (data.corrupted) lines.push('The backtrace ended early: the stack itself was corrupted.');
  lines.push(...data.frames.map(describeFrame));
  if (data.frames.some((f) => f.source === 'stack')) {
    lines.push(
      'Stack entries are words that look like code; some can be left over from earlier calls.',
    );
  }
  return lines.join('\n');
}
