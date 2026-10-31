/**
 * The mass-storage flash: validate, copy, then find out whether it worked.
 *
 * `NEW.UF2` is a fixed name on purpose, the one Microsoft's `uf2conv.py` uses. A
 * bootloader's drive is a fiction that ignores file names, so nothing is gained by
 * keeping the source name, and a fixed one means nothing from the caller reaches
 * the destination path.
 *
 * The lease is held through the confirmation, so a second flash cannot start against
 * a drive that is in the act of disappearing.
 */

import { EmbeddedError } from '../../../core/errors.js';
import { checkFamily } from '../board.js';
import { countBootselDevices, portPaths, waitForNewPort, waitForReboot } from '../confirm.js';
import { copyToVolume } from '../copy.js';
import { describeFamily, parseFamily } from '../families.js';
import type { Uf2Report } from '../uf2.js';
import { UF2_BLOCK_SIZE } from '../uf2.js';
import type { VolumeScan } from '../volumes.js';
import type { PicoToolDeps } from './common.js';
import { DEVICE_WAIT_MS, describeVolume, selectVolume } from './common.js';
import type { Firmware, FlashArgs, FlashData, MethodChoice } from './flash-plan.js';

const DESTINATION_NAME = 'NEW.UF2';

interface ToolSignals {
  signal: AbortSignal;
  progress(update: { progress: number; total?: number; message?: string }): Promise<void>;
}

export async function flashToVolume(
  deps: PicoToolDeps,
  args: FlashArgs,
  firmware: Firmware,
  choice: MethodChoice,
  scan: VolumeScan,
  tool: ToolSignals,
): Promise<FlashData> {
  const { ctx, runtime } = deps;
  const report = firmware.uf2 as Uf2Report;
  const dryRun = args.dryRun === true;
  const volume = selectVolume(deps, scan, args.volume, dryRun);
  const family = args.family === undefined ? undefined : parseFamily(args.family);

  const plan: FlashData = {
    executed: false,
    method: 'volume',
    because: choice.because,
    file: firmware.file,
    format: firmware.format,
    bytes: firmware.bytes,
    fileFamilies: report.families.map(describeFamily),
    target: {},
    notes: [],
  };
  if (!volume) {
    plan.notes.push(
      'No UF2 drive is attached right now, so the file was not checked against a board.',
    );
    return plan;
  }

  const verdict = checkFamily(report, {
    name: describeVolume(volume),
    board: volume.board,
    ...(family === undefined ? {} : { family }),
  });
  plan.matchedFamilies = verdict.matched.map(describeFamily);
  plan.target.volume = volume.path;
  if (volume.board.chip) plan.target.chip = volume.board.chip;
  if (volume.info.boardId) plan.target.board = volume.info.boardId;
  plan.destination = ctx.os.path.join(volume.path, DESTINATION_NAME);
  plan.notes.push(...verdict.notes);
  if (dryRun) return plan;

  const destination = plan.destination;
  const lease = await ctx.ports.acquire(`uf2:${volume.path}`, 'flash', {
    timeoutMs: DEVICE_WAIT_MS,
    suspendSessions: true,
  });
  const started = runtime.platform.now();
  try {
    if (!(await runtime.scanner.stillPresent(volume))) {
      throw new EmbeddedError('TARGET_NOT_FOUND', `${volume.path} has gone away.`, {
        remediation: ['Put the board back in its bootloader, then run pico_list.'],
        details: { volume: volume.path },
        retryable: true,
      });
    }
    const bootselBefore = await countBootselDevices(runtime);
    const portsBefore = await portPaths(runtime);

    const outcome = await copyToVolume({
      source: firmware.file,
      destination,
      totalBytes: firmware.bytes,
      completeAt: verdict.completeAt,
      fs: runtime.platform.copyFs,
      signal: tool.signal,
      onProgress: (written) =>
        tool.progress({
          progress: Math.floor(written / UF2_BLOCK_SIZE),
          total: Math.floor(firmware.bytes / UF2_BLOCK_SIZE),
        }),
    });

    const evidence = await waitForReboot(runtime, volume, bootselBefore);
    if (!evidence && outcome.ended === 'interrupted') {
      throw new EmbeddedError(
        'FLASH_FAILED',
        `Writing to ${volume.path} failed, and the board did not reboot.`,
        {
          hint: outcome.interruption?.message,
          remediation: [
            'The drive is still attached, so this was a real write error rather than the normal reboot.',
            'Try another USB cable or port, then flash again.',
          ],
          details: { volume: volume.path, ...outcome },
          retryable: true,
        },
      );
    }

    const data: FlashData = {
      ...plan,
      executed: true,
      durationMs: runtime.platform.now() - started,
      bytesWritten: outcome.bytesWritten,
      copyEnded: outcome.ended,
      confirmed: evidence !== undefined,
    };
    if (evidence) {
      data.evidence = evidence;
      const newPort = await waitForNewPort(runtime, portsBefore);
      if (newPort) data.newPort = newPort;
    } else {
      data.warnings = [
        `The copy finished but ${volume.path} is still attached, so nothing shows the board took the file.`,
        'A bootloader ignores a file it does not accept without any error. Reset the board and check what it runs before relying on this flash.',
      ];
    }
    return data;
  } finally {
    await lease.release();
  }
}
