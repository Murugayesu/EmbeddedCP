/**
 * Writing firmware to an STM32, through an ST-Link or the chip's ROM bootloader.
 *
 * Before anything runs: the file must sit inside a project root and be a format
 * the programmer understands, a raw `.bin` must come with an explicit address
 * (and nothing else may), every address the file would write must be outside
 * option bytes and OTP, and the probe is chosen unambiguously. `dryRun` returns
 * all of that plus the exact argument vector, and takes no lease, so it never
 * pauses a serial monitor.
 *
 * The real run holds the probe and its virtual COM port: an open monitor on a
 * Nucleo's VCP is suspended for the flash and resumed to show the new firmware
 * booting. A UART bootloader port is held the same way; USB DFU has no monitor
 * to pause, because the chip enumerates as a different device while in DFU mode.
 */

import fs from 'node:fs/promises';
import { z } from 'zod';
import { EmbeddedError } from '../../../core/errors.js';
import { assertFirmwareAllowed } from '../../../core/firmware/guard.js';
import type { ToolRegistrar } from '../../../mcp/registrar.js';
import { resolveInsideRoots } from '../../arduino/index.js';
import type { FirmwareExtension, FlashRequest, ResetKind } from '../argv.js';
import { FIRMWARE_EXTENSIONS, flashArgv, loadAddress } from '../argv.js';
import type { DownloadSummary } from '../parse.js';
import { parseDownload, warningLines } from '../parse.js';
import type { ResolvedTarget, Stm32ToolDeps, SuspendedSession } from './common.js';
import {
  accessPortField,
  acquireDevice,
  baudRateField,
  connectModeField,
  connectOptions,
  frequencyField,
  isDryRun,
  portField,
  probeField,
  resolveTarget,
  stateAfterRelease,
  summarizeSessions,
  targetLabel,
  vcpNote,
} from './common.js';

/** A 2 MB part over a slow SWD clock with verify takes about a minute. */
const FLASH_TIMEOUT_MS = 240_000;

interface FlashData {
  executed: boolean;
  file: string;
  format: FirmwareExtension;
  address?: string;
  target: string;
  probe?: string;
  probeSource: ResolvedTarget['source'];
  board?: string;
  vcpPorts: string[];
  verify: boolean;
  reset: ResetKind | 'none';
  args: string[];
  display: string;
  notes: string[];
  durationMs?: number;
  result?: DownloadSummary;
  warnings?: string[];
  output?: string;
  suspendedSessions?: SuspendedSession[];
}

export function registerFlashTool(reg: ToolRegistrar, deps: Stm32ToolDeps): void {
  reg.tool({
    name: 'stm32_flash',
    title: 'Flash firmware to an STM32',
    output: z.object({
      executed: z.boolean(),
      file: z.string(),
      format: z.enum(['.elf', '.hex', '.bin', '.srec', '.s19']),
      address: z.string().optional(),
      target: z.string(),
      probe: z.string().optional(),
      probeSource: z.enum(['argument', 'detected', 'unresolved']),
      board: z.string().optional(),
      vcpPorts: z.array(z.string()),
      verify: z.boolean(),
      reset: z.enum(['software', 'hardware', 'none']),
      args: z.array(z.string()),
      display: z.string(),
      notes: z.array(z.string()),
      durationMs: z.number().optional(),
      result: z
        .object({
          verified: z.boolean(),
          resetPerformed: z.boolean(),
          elapsed: z.string().optional(),
          sizeText: z.string().optional(),
          address: z.string().optional(),
        })
        .optional(),
      warnings: z.array(z.string()).optional(),
      output: z.string().optional(),
      suspendedSessions: z
        .array(z.object({ sessionId: z.string(), stateAfter: z.string() }))
        .optional(),
    }),
    description:
      'Writes a .elf, .hex, .srec or .bin file to an STM32 and verifies it: over SWD through an ' +
      'ST-Link by default, or with no probe through the ROM bootloader by passing `port` (usb1 for ' +
      'USB DFU, a serial port for UART). A .bin needs `address` (usually 0x08000000) inside ' +
      'internal flash; the other formats must not have one. External flash is refused, and so is ' +
      'any file that would write option bytes or OTP. A real run needs the ST-Link named by ' +
      '`probe`; a dry run can suggest the attached one. Call with dryRun: true first.',
    input: z.object({
      file: z
        .string()
        .min(1)
        .describe('Firmware file inside a project directory, e.g. Debug/app.elf.'),
      address: z
        .string()
        .optional()
        .describe('Load address in hex, only for a .bin file, e.g. 0x08000000.'),
      verify: z.boolean().optional().describe('Read back and compare after writing. Default true.'),
      reset: z
        .enum(['software', 'hardware', 'none'])
        .optional()
        .describe(
          'How to start the new firmware. hardware pulses NRST (must be wired, ST-Link only). ' +
            'Default software, which over `port` jumps to the firmware instead.',
        ),
      probe: probeField,
      frequencyKHz: frequencyField,
      connectMode: connectModeField,
      accessPort: accessPortField,
      port: portField,
      baudRate: baudRateField,
    }),
    destructive: 'normal',
    summarize: (data: FlashData) => summarizeFlash(data),
    handler: async (args, tool): Promise<FlashData> => {
      const file = await resolveInsideRoots(args.file, deps.ctx.config.projectRoots, {
        label: 'file',
      });
      const format = await firmwareFormat(file, deps.ctx.os.path.extname(file));
      // Checked before the probe is listed, so a bad address costs no subprocess.
      const address = loadAddress(format, args.address);
      // The chip is unknown until something connects, so this covers every family.
      await assertFirmwareAllowed({
        file,
        extension: format,
        address,
        target: { families: ['stm32'] },
      });
      const dryRun = isDryRun(args);
      const cli = await deps.runtime.requireProgrammer();
      const target = await resolveTarget(deps, args, { dryRun, signal: tool.signal });

      const request: FlashRequest = {
        connect: connectOptions(target, args),
        file,
        ext: format,
        verify: args.verify ?? true,
        reset: args.reset ?? 'software',
      };
      if (args.address !== undefined) request.address = args.address;
      const argv = flashArgv(request);
      const notes = [...target.notes];
      const held = vcpNote(target);
      if (held) notes.push(held);
      if (target.bootloader) {
        notes.push(
          'The chip must already be in its ROM bootloader (BOOT0 high, then reset). Afterwards set BOOT0 back to 0, or the next power-up returns to the bootloader.',
        );
      }

      const plan: FlashData = {
        executed: false,
        file,
        format,
        target: targetLabel(target),
        probeSource: target.source,
        vcpPorts: target.vcp.ports,
        verify: request.verify,
        reset: request.reset,
        args: argv,
        display: deps.runtime.display(cli.path, argv),
        notes,
      };
      if (request.address !== undefined) plan.address = request.address;
      if (target.serial !== undefined) plan.probe = target.serial;
      if (target.probe?.boardName) plan.board = target.probe.boardName;
      if (dryRun) return plan;

      const lease = await acquireDevice(deps, target, 'flash');
      const started = Date.now();
      let stdout: string;
      try {
        ({ stdout } = await deps.runtime.run(argv, {
          timeoutMs: FLASH_TIMEOUT_MS,
          signal: tool.signal,
          operation: 'flash',
          ...(args.connectMode ? { connectMode: args.connectMode } : {}),
        }));
      } finally {
        // Released on failure too: a failed flash is when the boot log matters most.
        await lease.release();
      }

      const data: FlashData = {
        ...plan,
        executed: true,
        durationMs: Date.now() - started,
        result: parseDownload(stdout),
        output: stdout.trim().split(/\r?\n/).slice(-12).join('\n'),
      };
      const warnings = warningLines(stdout);
      if (warnings.length > 0) data.warnings = warnings;
      if (lease.suspendedSessions.length > 0) {
        data.suspendedSessions = stateAfterRelease(deps, lease.suspendedSessions);
      }
      return data;
    },
  });
}

async function firmwareFormat(file: string, extension: string): Promise<FirmwareExtension> {
  const ext = extension.toLowerCase();
  const known = FIRMWARE_EXTENSIONS.find((e) => e === ext);
  if (!known) {
    throw new EmbeddedError(
      'ARTIFACT_INVALID',
      `\`${file}\` is not a firmware file the programmer accepts.`,
      {
        remediation: [
          `Pass one of: ${FIRMWARE_EXTENSIONS.join(', ')}. STM32CubeIDE writes <project>/<Debug|Release>/<project>.elf.`,
        ],
        details: { file },
      },
    );
  }
  const stat = await fs.stat(file);
  if (!stat.isFile() || stat.size === 0) {
    throw new EmbeddedError('ARTIFACT_INVALID', `\`${file}\` is empty or not a file.`, {
      remediation: ['Rebuild the project; an interrupted link can leave an empty output.'],
      details: { file, size: stat.size },
    });
  }
  return known;
}

function summarizeFlash(data: FlashData): string {
  const target = data.target;
  if (!data.executed) {
    return [
      'Dry run. Nothing was written to the chip.',
      `Would flash ${data.file}${data.address ? ` at ${data.address}` : ''} through ${target}` +
        `${data.verify ? ', verify it' : ''}${data.reset === 'none' ? '' : `, then ${data.reset} reset`}.`,
      ...data.notes,
      `Command: ${data.display}`,
      'Call again without dryRun to run it.',
    ].join('\n');
  }
  const r = data.result;
  return [
    `Flashed ${data.file} through ${target} in ${Math.round((data.durationMs ?? 0) / 1000)}s.`,
    data.verify
      ? r?.verified
        ? 'Verified: the flash reads back identical.'
        : 'Verify was requested; the programmer did not report its result.'
      : '',
    data.reset !== 'none'
      ? r?.resetPerformed
        ? 'The chip was reset and is running the new firmware.'
        : 'A reset was requested.'
      : 'The chip was not reset.',
    ...summarizeSessions(data.suspendedSessions, data.vcpPorts),
    ...(data.warnings ?? []),
  ]
    .filter((line) => line.length > 0)
    .join('\n');
}
