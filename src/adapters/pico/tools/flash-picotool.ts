/**
 * The picotool flash: the only path for `.elf` and `.bin`, and for a running board.
 *
 * [R] Nothing here has been run, because no picotool has been executed by this
 * project. The behaviour below is read from `main.cpp`.
 *
 * picotool's own family handling is the reason for the extra check. The boot ROM
 * filters a UF2 by family, but picotool writes through PICOBOOT and does not:
 * `load_command::execute` calls `get_file_memory_access(0)` with no family, and
 * `build_rmap_uf2` then keeps the first family it meets and warns about the rest.
 * `--family` does not change that, it only steers partition targeting. So loading
 * the universal `blink.uf2` onto an RP2350 would write its RP2040 image. A
 * multi-chip file is therefore allowed here only when the first image is the right
 * one, and otherwise the drive path, which has no such problem, is the answer.
 */

import { EmbeddedError } from '../../../core/errors.js';
import type { LoadRequest } from '../argv.js';
import { assertSerial, loadArgv } from '../argv.js';
import type { BoardIdentity } from '../board.js';
import { checkFamily, identifyBoard } from '../board.js';
import { describeFamily } from '../families.js';
import { classifyFailure, hasErrorLine, loadRebooted, outputTail, warningLines } from '../parse.js';
import type { Uf2Report } from '../uf2.js';
import { hasRpFamily } from '../uf2.js';
import type { PicoToolDeps } from './common.js';
import {
  chipOfPort,
  DEVICE_WAIT_MS,
  picotoolFailure,
  runningBoards,
  stateAfterRelease,
  unnamedTarget,
} from './common.js';
import type { Firmware, FlashArgs, FlashData, MethodChoice } from './flash-plan.js';

/** A full 16 MB part with verify, over a slow hub. */
const LOAD_TIMEOUT_MS = 240_000;

export async function flashWithPicotool(
  deps: PicoToolDeps,
  args: FlashArgs,
  firmware: Firmware,
  choice: MethodChoice,
  signal: AbortSignal,
): Promise<FlashData> {
  const { ctx, runtime } = deps;
  const dryRun = args.dryRun === true;
  const serial = args.serial === undefined ? undefined : assertSerial(args.serial);
  const located = await runtime.requirePicotool(choice.because);
  const force = args.force === true;

  // A write never picks a board by itself. `force` resets a running one, so it needs
  // a serial outright; `method: picotool` at least shows the caller chose this path.
  if (!dryRun && serial === undefined && (force || args.method !== 'picotool')) {
    const boards = await runningBoards(ctx);
    throw unnamedTarget(
      boards.length > 0
        ? `Running boards: ${boards.map((b) => `${b.path} serial ${b.serialNumber ?? 'unknown'}`).join('; ')}`
        : 'Pass `serial`, or `method: picotool` for the one board in BOOTSEL.',
    );
  }

  const query = await runtime.queryDevices({ detail: 'device', serial, signal });
  const boards = force ? await runningBoards(ctx) : [];
  const running = serial ? boards.find((b) => b.serialNumber === serial) : undefined;

  if (!dryRun && query.devices.length === 0 && !force) {
    throw picotoolFailure(
      deps,
      query.failure ?? { kind: 'no-device', message: 'No board in BOOTSEL was found.' },
      'flash',
      { args: [] },
    );
  }
  if (query.devices.length > 1 && serial === undefined) {
    throw new EmbeddedError('PORT_AMBIGUOUS', 'picotool can see several boards in BOOTSEL.', {
      remediation: ['Pass `serial` to choose one, or unplug the others.'],
      details: { devices: query.devices.map((d) => ({ chip: d.chip, bus: d.bus })) },
    });
  }

  const chip = query.devices[0]?.chip ?? (running ? chipOfPort(running) : undefined);
  const board = chip ? identifyBoard({ fields: {}, boardId: chip }, '') : undefined;
  const notes: string[] = [];
  let matched: number[] | undefined;
  if (firmware.uf2) {
    matched = checkRpUf2(firmware.uf2, chip, board, notes);
  }
  if (firmware.elf?.architecture === 'riscv' && chip === 'RP2040') {
    throw new EmbeddedError(
      'BOARD_MISMATCH',
      'This is a RISC-V image and the board is an RP2040.',
      {
        hint: 'Only the RP2350 has RISC-V cores.',
        remediation: ['Build for rp2040, or attach an RP2350.'],
        details: { file: firmware.file },
      },
    );
  }
  if (!firmware.uf2)
    notes.push(`A .${firmware.format} names no chip, so it was not checked against the board.`);
  if (query.devices.length === 0) {
    notes.push(
      force
        ? 'picotool will reset the board into BOOTSEL first, which needs USB stdio in its firmware.'
        : 'picotool sees no board in BOOTSEL right now; the real run will fail until it does.',
    );
  }

  const request: LoadRequest = {
    file: firmware.file,
    format: firmware.format,
    verify: args.verify ?? true,
    force,
  };
  if (args.address !== undefined) request.address = args.address;
  if (serial !== undefined) request.serial = serial;
  const argv = loadArgv(request);

  const plan: FlashData = {
    executed: false,
    method: 'picotool',
    because: choice.because,
    file: firmware.file,
    format: firmware.format,
    bytes: firmware.bytes,
    target: {
      ...(chip ? { chip } : {}),
      ...(serial ? { serial } : {}),
    },
    args: argv,
    display: runtime.display(located, argv),
    notes,
  };
  if (firmware.uf2) plan.fileFamilies = firmware.uf2.families.map(describeFamily);
  if (matched) plan.matchedFamilies = matched.map(describeFamily);
  if (dryRun) return plan;

  const related = force ? boards.filter((b) => b.serialNumber === serial).map((b) => b.path) : [];
  const lease = await ctx.ports.acquire(`picotool:${serial ?? 'bootsel'}`, 'flash', {
    timeoutMs: DEVICE_WAIT_MS,
    suspendSessions: true,
    ...(related.length > 0 ? { relatedKeys: related } : {}),
  });
  const started = runtime.platform.now();
  let stdout: string;
  let stderr: string;
  let code: number | null;
  try {
    ({ stdout, stderr, code } = await runtime.runRaw(located, argv, {
      timeoutMs: LOAD_TIMEOUT_MS,
      signal,
      operation: 'flash',
    }));
  } finally {
    // Released on failure too: a failed flash is when the boot log matters most.
    await lease.release();
  }
  if (code !== 0 || hasErrorLine(stdout)) {
    throw picotoolFailure(deps, classifyFailure(stdout, stderr), 'flash', {
      args: argv,
      ...(code === null ? {} : { exitCode: code }),
      stdout,
      stderr,
    });
  }

  const rebooted = loadRebooted(stdout);
  const data: FlashData = {
    ...plan,
    executed: true,
    durationMs: runtime.platform.now() - started,
    confirmed: rebooted,
    output: outputTail(stdout),
  };
  if (rebooted) data.evidence = 'picotool reported the reboot';
  const warnings = warningLines(stdout);
  if (warnings.length > 0) data.warnings = warnings;
  if (lease.suspendedSessions.length > 0) {
    data.suspendedSessions = stateAfterRelease(deps, lease.suspendedSessions);
  }
  return data;
}

/** The families that apply, after refusing anything picotool would mishandle. */
function checkRpUf2(
  report: Uf2Report,
  chip: string | undefined,
  board: BoardIdentity | undefined,
  notes: string[],
): number[] | undefined {
  if (!hasRpFamily(report)) {
    throw new EmbeddedError('BOARD_MISMATCH', 'picotool only flashes RP-series boards.', {
      hint:
        report.families.length > 0
          ? `This file is for ${report.families.map(describeFamily).join(', ')}.`
          : 'This file names no chip.',
      remediation: ['Put the board in its bootloader and flash through its UF2 drive.'],
      details: { file: report.file, families: report.families },
    });
  }
  const first = report.families[0];
  if (!chip || !board) {
    if (report.families.length > 1) {
      throw new EmbeddedError(
        'BOARD_MISMATCH',
        'Which image picotool would load from this multi-chip file cannot be checked.',
        {
          hint: 'picotool loads only the first image in a UF2, and the board could not be identified.',
          remediation: [
            'Copy the file to the BOOTSEL drive instead; the boot ROM picks correctly.',
          ],
          details: { file: report.file, families: report.families },
        },
      );
    }
    notes.push('The board could not be identified, so the file was not checked against it.');
    return undefined;
  }
  const verdict = checkFamily(report, { name: `the ${chip} on USB`, board });
  notes.push(...verdict.notes.filter((n) => !n.startsWith('This is a multi-chip file')));
  if (first !== undefined && !verdict.matched.includes(first)) {
    throw new EmbeddedError(
      'BOARD_MISMATCH',
      `picotool would load the wrong image from this file onto the ${chip}.`,
      {
        hint: `It uses only the first image, which is for ${describeFamily(first)}; the file's ${chip} image comes later. Nothing was written.`,
        remediation: ['Copy the file to the BOOTSEL drive instead; the boot ROM picks correctly.'],
        details: { file: report.file, families: report.families, chip },
      },
    );
  }
  return verdict.matched;
}
