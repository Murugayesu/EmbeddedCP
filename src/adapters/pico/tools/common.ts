/**
 * What every pico_* tool shares: choosing a volume, naming serial ports, and
 * turning a picotool failure into something a person can act on.
 *
 * A volume is the one place in this server where a tool writes outside the project
 * roots, so the rule is strict. A flash may only target a path that discovery
 * produced, because it holds an `INFO_UF2.TXT`. A caller-supplied path is compared
 * against those and never used as given, which is what stops `volume` being a way
 * to write a file anywhere on disk.
 *
 * A write also has to name its target. Inferring "the only one attached" is how
 * firmware gets overwritten on a board nobody meant to touch: on this project's own
 * bench an upload with no port found a board and replaced what was on it. So a dry
 * run may infer, to show what is there, and a real run may not.
 */

import { z } from 'zod';
import { EmbeddedError } from '../../../core/errors.js';
import type { PortEntry } from '../../../core/serial/enumerator.js';
import type { AdapterContext } from '../../types.js';
import { describeFamily } from '../families.js';
import type { PicotoolFailure } from '../parse.js';
import type { PicoRuntime } from '../runtime.js';
import type { Uf2Volume, VolumeScan } from '../volumes.js';
import { didNotAnswer, mountRemediation, refusalText, samePath } from '../volumes.js';

export interface PicoToolDeps {
  ctx: AdapterContext;
  runtime: PicoRuntime;
}

export const DEVICE_WAIT_MS = 30_000;

const RP_VENDOR = '2e8a';
/** A Debug Probe and a Picoprobe are serial ports on another board's behalf. */
const NOT_A_TARGET = new Set(['000c', '0004']);
const STDIO_PRODUCT_CHIPS: Record<string, string> = { '000a': 'RP2040', '0009': 'RP2350' };

export const serialField = z
  .string()
  .optional()
  .describe('USB serial number, to pick one of several boards for picotool.');

export const volumeField = z
  .string()
  .optional()
  .describe('A UF2 drive reported by pico_list, e.g. E:\\ or /media/me/RPI-RP2.');

export function isDryRun(args: object): boolean {
  return (args as { dryRun?: boolean }).dryRun === true;
}

/** Boards running firmware with USB serial, which a touch or `-f` can reach. */
export async function runningBoards(ctx: AdapterContext): Promise<PortEntry[]> {
  try {
    const ports = await ctx.enumerator.list({ refresh: true });
    return ports.filter(
      (p) => p.vendorId?.toLowerCase() === RP_VENDOR && !NOT_A_TARGET.has(p.productId ?? ''),
    );
  } catch (err) {
    ctx.logger.debug('serial enumeration failed', {
      error: err instanceof Error ? err.message : String(err),
    });
    return [];
  }
}

export function chipOfPort(port: PortEntry): string | undefined {
  return port.productId ? STDIO_PRODUCT_CHIPS[port.productId.toLowerCase()] : undefined;
}

export function describeVolume(volume: Uf2Volume): string {
  const chip = volume.board.chip ?? volume.info.boardId ?? 'an unidentified UF2 board';
  return `${chip} at ${volume.path}`;
}

/**
 * Resolves the target volume. `undefined` only in a dry run with nothing attached,
 * which still has to be able to show the plan. A real run must name the volume.
 */
export function selectVolume(
  deps: PicoToolDeps,
  scan: VolumeScan,
  wanted: string | undefined,
  dryRun: boolean,
): Uf2Volume | undefined {
  const { volumes } = scan;
  if (wanted !== undefined) {
    const found = volumes.find((v) => samePath(v.path, wanted, deps.ctx.os));
    if (found) return found;
    throw new EmbeddedError(
      'TARGET_NOT_FOUND',
      `\`${wanted}\` is not a UF2 drive that is attached now.`,
      {
        hint: 'Only a drive holding INFO_UF2.TXT can be a target; this is what stops `volume` writing anywhere else.',
        remediation: [
          volumes.length > 0
            ? `Attached now: ${volumes.map(describeVolume).join('; ')}`
            : 'No UF2 drive is attached. Hold BOOTSEL while plugging the board in, then run pico_list.',
        ],
        details: { volume: wanted, attached: volumes.map((v) => v.path) },
        retryable: true,
      },
    );
  }
  const only = volumes[0];
  if (volumes.length === 0) {
    if (dryRun) return undefined;
    throw noVolume(scan);
  }
  if (!dryRun) throw unnamedTarget(`Attached now: ${volumes.map(describeVolume).join('; ')}`);
  if (volumes.length === 1 && only) return only;
  throw new EmbeddedError(
    'PORT_AMBIGUOUS',
    `${volumes.length} UF2 drives are attached, so the target is ambiguous.`,
    {
      hint: 'Writing to the wrong one would replace firmware the user did not mean to touch.',
      remediation: [`Pass one of these as \`volume\`: ${volumes.map(describeVolume).join('; ')}`],
      details: { volumes: volumes.map((v) => ({ path: v.path, chip: v.board.chip })) },
    },
  );
}

/** Refuses a device write nobody aimed. The fix is one argument, read from a dry run. */
export function unnamedTarget(attached: string): EmbeddedError {
  return new EmbeddedError('INVALID_ARGUMENT', 'This write does not name its target board.', {
    hint: 'A write never picks a board by itself, even when only one is attached: that one may not be the board the user meant.',
    remediation: [
      attached,
      'Confirm with the user which board this is, then call again naming it.',
    ],
  });
}

export function noVolume(scan: VolumeScan): EmbeddedError {
  const unmounted = scan.unmounted[0];
  if (unmounted) {
    return new EmbeddedError(
      'TARGET_NOT_FOUND',
      'A board is in BOOTSEL, but its drive is not mounted.',
      {
        remediation: mountRemediation(unmounted),
        details: { unmounted: scan.unmounted },
        retryable: true,
      },
    );
  }
  const skipped = scan.skipped.filter(didNotAnswer).map((s) => s.path);
  const refused = scan.skipped.filter((s) => !didNotAnswer(s));
  const hints = [
    ...(skipped.length > 0
      ? [`These did not answer in time and were skipped: ${skipped.join(', ')}.`]
      : []),
    // Said plainly because this failure once read as "no board" for every user it hit.
    ...refused.map(refusalText),
  ];
  return new EmbeddedError('TARGET_NOT_FOUND', 'No UF2 drive is attached to this computer.', {
    hint: hints.length > 0 ? hints.join(' ') : undefined,
    remediation: [
      'Hold BOOTSEL while plugging in the board, then release it; a drive named RPI-RP2 or RP2350 appears.',
      'If the firmware has USB serial, pico_reboot with mode bootsel does the same without the button.',
      'Adafruit and other UF2 bootloaders usually enter with a double-tap of reset.',
      'Use a data-capable cable: charge-only cables enumerate nothing.',
    ],
    details: { searched: scan.searched.length, skipped, refused },
    retryable: true,
  });
}

/** Turns a picotool failure into advice that fits this operating system. */
export function picotoolFailure(
  deps: PicoToolDeps,
  failure: PicotoolFailure,
  operation: string,
  details: { args: string[]; exitCode?: number; stdout?: string; stderr?: string },
): EmbeddedError {
  const context = {
    details: { args: details.args, exitCode: details.exitCode },
    ...(details.stderr || details.stdout ? { stderrTail: details.stderr || details.stdout } : {}),
  };
  switch (failure.kind) {
    case 'no-device':
      return new EmbeddedError('TARGET_NOT_FOUND', 'picotool cannot see a board in BOOTSEL.', {
        hint: failure.message,
        remediation: accessAdvice(deps.ctx),
        retryable: true,
        ...context,
      });
    case 'multiple-devices':
      return new EmbeddedError('PORT_AMBIGUOUS', 'picotool can see several boards.', {
        hint: failure.message,
        remediation: ['Pass `serial` to choose one, or unplug the others.'],
        ...context,
      });
    case 'too-big':
      return new EmbeddedError('SIZE_OVERFLOW', "The image does not fit in this board's flash.", {
        hint: failure.message,
        remediation: ['Build for the right board, or reduce the image size.'],
        ...context,
      });
    case 'verify-failed':
      return new EmbeddedError('VERIFY_FAILED', 'The flash did not read back the same.', {
        hint: failure.message,
        remediation: [
          'Flash again. If it repeats, suspect the cable, the supply or the flash chip.',
        ],
        retryable: true,
        ...context,
      });
    case 'not-executable-image':
      return new EmbeddedError('ARTIFACT_INVALID', 'This file holds no runnable RP-series image.', {
        hint: failure.message,
        remediation: ['Rebuild it: the image has no valid entry point or metadata block.'],
        ...context,
      });
    case 'usb-error':
      return new EmbeddedError('FLASH_FAILED', `picotool lost the board during the ${operation}.`, {
        hint: failure.message,
        remediation: [...accessAdvice(deps.ctx), 'Replug the board and try again.'],
        retryable: true,
        ...context,
      });
    case 'incompatible':
      return new EmbeddedError('BOARD_MISMATCH', 'picotool refused this file for this board.', {
        hint: failure.message,
        remediation: ['Check the file was built for the chip that is attached.'],
        ...context,
      });
    default:
      return new EmbeddedError('TOOL_FAILED', `picotool failed during the ${operation}.`, {
        hint: failure.message,
        remediation: ['Run pico_info to see what picotool can reach.'],
        ...context,
      });
  }
}

function accessAdvice(ctx: AdapterContext): string[] {
  const steps = [
    'Hold BOOTSEL while plugging the board in, or pass `force` if its firmware has USB serial.',
  ];
  if (ctx.os.platform === 'win32') {
    steps.push(
      'An RP2040 needs WinUSB for picotool: in Zadig choose "RP2 Boot (Interface 1)" and install it. The drive works without this, so a .uf2 can be flashed by copying.',
    );
  }
  if (ctx.os.platform === 'linux') {
    steps.push(
      'On Linux, picotool needs udev rules to reach the device without root; see packaging/linux in this project. The drive works without them.',
    );
  }
  return steps;
}

export function describeFamilies(families: readonly number[]): string[] {
  return families.map(describeFamily);
}

export interface SuspendedSession {
  sessionId: string;
  stateAfter: string;
}

/** A failed resume is only logged by the coordinator, so state is where it shows up. */
export function stateAfterRelease(deps: PicoToolDeps, ids: string[]): SuspendedSession[] {
  const sessions = deps.ctx.serial.list();
  return ids.map((sessionId) => ({
    sessionId,
    stateAfter: sessions.find((s) => s.sessionId === sessionId)?.state ?? 'closed',
  }));
}

export function summarizeSessions(suspended: SuspendedSession[] | undefined): string[] {
  return (suspended ?? []).map((s) =>
    s.stateAfter === 'open'
      ? `Serial session ${s.sessionId} was paused and resumed; read it to see the board boot.`
      : `Serial session ${s.sessionId} was paused and is now ${s.stateAfter}; open the port again once the board is back.`,
  );
}
