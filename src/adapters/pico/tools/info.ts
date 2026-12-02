/**
 * pico_info: what a board or a firmware file actually is.
 *
 * Three subjects under one tool, since all of them answer "will this fit": a local
 * firmware file, a mounted UF2 drive, or whatever picotool can reach. A broken UF2
 * is a result here and not an error, because diagnosing the file is the point; only
 * pico_flash refuses it. picotool's `-f` is never used, so asking a question can
 * never reset a running board.
 */

import fs from 'node:fs/promises';
import { z } from 'zod';
import { EmbeddedError } from '../../../core/errors.js';
import type { ToolRegistrar } from '../../../mcp/registrar.js';
import { resolveInsideRoots } from '../../arduino/index.js';
import { assertSerial } from '../argv.js';
import type { ElfSummary } from '../elf.js';
import { inspectElf } from '../elf.js';
import { describeFamily } from '../families.js';
import type { PicotoolDevice } from '../parse.js';
import type { Uf2Problem, Uf2Report } from '../uf2.js';
import { inspectUf2 } from '../uf2.js';
import type { PicoToolDeps } from './common.js';
import { noVolume, selectVolume, serialField, volumeField } from './common.js';
import type { VolumeSummary } from './list.js';
import { summarizeVolume } from './list.js';

interface Uf2Summary {
  blocks: number;
  families: string[];
  images: Array<{
    family: string;
    blocks: number;
    declaredBlocks: number;
    address: string;
    bytes: number;
    ram: boolean;
    skipped: boolean;
  }>;
  blocksWithoutFamily: number;
  valid: boolean;
  problems: Uf2Problem[];
}

interface FileInfo {
  path: string;
  format: 'uf2' | 'elf' | 'bin';
  bytes: number;
  uf2?: Uf2Summary;
  elf?: ElfSummary;
}

interface InfoData {
  subject: 'file' | 'volume' | 'device';
  file?: FileInfo;
  volumes?: VolumeSummary[];
  devices?: PicotoolDevice[];
  notes: string[];
}

export function registerInfoTool(reg: ToolRegistrar, deps: PicoToolDeps): void {
  reg.tool({
    name: 'pico_info',
    title: 'Identify a Pico board or firmware file',
    output: z.object({
      subject: z.enum(['file', 'volume', 'device']),
      file: z
        .object({
          path: z.string(),
          format: z.enum(['uf2', 'elf', 'bin']),
          bytes: z.number(),
          uf2: z
            .object({
              blocks: z.number(),
              families: z.array(z.string()),
              images: z.array(
                z.object({
                  family: z.string(),
                  blocks: z.number(),
                  declaredBlocks: z.number(),
                  address: z.string(),
                  bytes: z.number(),
                  ram: z.boolean(),
                  skipped: z.boolean(),
                }),
              ),
              blocksWithoutFamily: z.number(),
              valid: z.boolean(),
              problems: z.array(
                z.object({
                  kind: z.enum([
                    'empty',
                    'too-large',
                    'not-whole-blocks',
                    'bad-magic',
                    'bad-block-number',
                    'bad-payload-size',
                    'missing-blocks',
                    'duplicate-blocks',
                    'no-usable-blocks',
                  ]),
                  message: z.string(),
                }),
              ),
            })
            .optional(),
          elf: z
            .object({
              architecture: z.enum(['arm', 'riscv', 'other']),
              entry: z.string(),
              loadBytes: z.number(),
              lowestAddress: z.string().optional(),
              rpAddresses: z.boolean(),
            })
            .optional(),
        })
        .optional(),
      volumes: z
        .array(
          z.object({
            path: z.string(),
            label: z.string(),
            chip: z.string().optional(),
            boardId: z.string().optional(),
            model: z.string().optional(),
            bootloader: z.string().optional(),
            bootloaderVersion: z.string().optional(),
            acceptedFamilies: z.array(z.string()),
          }),
        )
        .optional(),
      devices: z
        .array(
          z.object({
            chip: z.string().optional(),
            bus: z.number().optional(),
            address: z.number().optional(),
            sections: z.record(z.string(), z.record(z.string(), z.string())),
          }),
        )
        .optional(),
      notes: z.array(z.string()),
    }),
    description:
      'With `file`: parses a local .uf2 (families, chips, size, whether it is complete) or .elf ' +
      "(architecture, load address). With `volume`: reads the drive's INFO_UF2.TXT for board id " +
      'and bootloader version. With neither: reports every UF2 drive plus `picotool info -a` for ' +
      'a board in BOOTSEL. Never resets a board.',
    input: z.object({
      file: z.string().optional().describe('A .uf2, .elf or .bin inside a project directory.'),
      volume: volumeField,
      serial: serialField,
    }),
    destructive: 'none',
    summarize: (data: InfoData) => summarizeInfo(data),
    handler: async (args, tool): Promise<InfoData> => {
      if (args.file !== undefined) {
        const file = await resolveInsideRoots(args.file, deps.ctx.config.projectRoots, {
          label: 'file',
        });
        return { subject: 'file', file: await describeFile(deps, file), notes: [] };
      }

      const scan = await deps.runtime.scanVolumes();
      if (args.volume !== undefined) {
        const volume = selectVolume(deps, scan, args.volume, true);
        return {
          subject: 'volume',
          volumes: volume ? [summarizeVolume(volume)] : [],
          notes: [],
        };
      }

      const serial = args.serial === undefined ? undefined : assertSerial(args.serial);
      const query = await deps.runtime.queryDevices({
        detail: 'all',
        serial,
        signal: tool.signal,
      });
      if (scan.volumes.length === 0 && query.devices.length === 0) throw noVolume(scan);
      const notes: string[] = [];
      if (!query.tool) notes.push('picotool is not installed, so only the drive was read.');
      else if (query.failure && query.failure.kind !== 'no-device') {
        notes.push(`picotool could not read the board: ${query.failure.message}`);
      }
      return {
        subject: 'device',
        volumes: scan.volumes.map(summarizeVolume),
        devices: query.devices,
        notes,
      };
    },
  });
}

async function describeFile(deps: PicoToolDeps, file: string): Promise<FileInfo> {
  const ext = deps.ctx.os.path.extname(file).toLowerCase();
  const { size } = await fs.stat(file);
  if (ext === '.uf2') {
    return { path: file, format: 'uf2', bytes: size, uf2: uf2Summary(await inspectUf2(file)) };
  }
  if (ext === '.elf') {
    const elf = await inspectElf(file);
    if (!elf) {
      throw new EmbeddedError(
        'ARTIFACT_INVALID',
        `\`${file}\` is not a 32-bit little-endian ELF.`,
        {
          remediation: ['Pass the .elf the build produced.'],
          details: { file },
        },
      );
    }
    return { path: file, format: 'elf', bytes: size, elf };
  }
  if (ext === '.bin') return { path: file, format: 'bin', bytes: size };
  throw new EmbeddedError('ARTIFACT_INVALID', `\`${file}\` is not a firmware file.`, {
    remediation: ['Pass a .uf2, .elf or .bin file.'],
    details: { file },
  });
}

function uf2Summary(report: Uf2Report): Uf2Summary {
  return {
    blocks: report.blocks,
    families: report.families.map(describeFamily),
    images: report.groups.map((g) => ({
      family: g.family === undefined ? 'none' : describeFamily(g.family),
      blocks: g.present,
      declaredBlocks: g.declaredBlocks,
      address: `0x${g.minAddress.toString(16).padStart(8, '0')}`,
      bytes: Math.max(0, g.endAddress - g.minAddress),
      ram: g.ram,
      skipped: g.ignored,
    })),
    blocksWithoutFamily: report.blocksWithoutFamily,
    valid: report.problems.length === 0,
    problems: report.problems,
  };
}

function summarizeInfo(data: InfoData): string {
  const lines: string[] = [];
  const file = data.file;
  if (file?.uf2) {
    const { uf2 } = file;
    lines.push(`${file.path}: UF2, ${file.bytes} bytes, ${uf2.blocks} blocks.`);
    lines.push(uf2.families.length > 0 ? `For: ${uf2.families.join('; ')}.` : 'It names no chip.');
    lines.push(
      uf2.valid
        ? 'The file is complete and well formed.'
        : `The file has problems: ${uf2.problems.map((p) => p.message).join(' ')}`,
    );
  } else if (file?.elf) {
    const { elf } = file;
    lines.push(
      `${file.path}: ${elf.architecture} ELF, ${elf.loadBytes} bytes loaded, entry ${elf.entry}.`,
    );
    if (!elf.rpAddresses) lines.push('It does not link at RP-series addresses.');
  } else if (file) {
    lines.push(`${file.path}: raw binary, ${file.bytes} bytes. A .bin names no chip.`);
  }
  for (const v of data.volumes ?? []) {
    const version = v.bootloaderVersion ? `bootloader ${v.bootloaderVersion}, ` : '';
    lines.push(
      `${v.path}: ${version}board id ${v.boardId ?? 'not given'}, chip ${v.chip ?? 'unknown'}.`,
    );
  }
  for (const d of data.devices ?? []) {
    const info = d.sections['Device Information'];
    const flash = info?.['flash size'];
    lines.push(`picotool: ${d.chip ?? 'unknown chip'}${flash ? `, ${flash} flash` : ''}.`);
    const program = d.sections['Program Information']?.name;
    if (program) lines.push(`It holds the program ${program}.`);
  }
  lines.push(...data.notes);
  return lines.join('\n');
}
