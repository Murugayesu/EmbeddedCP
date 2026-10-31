/**
 * What every device-touching stm32_* tool shares: choosing the probe, finding
 * its virtual COM port, and holding the right leases while the CLI runs.
 *
 * The probe is chosen the way `arduino_upload` chooses a port: a real run needs it
 * named, and it must be one the programmer can see, because writing to the wrong
 * board is the mistake this server exists to prevent. A dry run can suggest the
 * attached probe when there is exactly one. The chosen serial is always
 * passed to the CLI as `sn=`, so a second probe plugged in between the listing
 * and the run cannot become the target.
 *
 * A `port` swaps the ST-Link for the chip's ROM bootloader, for boards with no
 * probe at all (Blue Pill, Black Pill). Nothing is inferred there: the port is
 * always named, so no bootloader target is ever auto-detected.
 */

import { z } from 'zod';
import { EmbeddedError } from '../../../core/errors.js';
import type { Lease, PortPurpose } from '../../../core/ports/types.js';
import type { PortEntry } from '../../../core/serial/enumerator.js';
import type { AdapterContext } from '../../types.js';
import type { BootloaderLink, ConnectMode, ConnectOptions } from '../argv.js';
import { assertSerial, bootloaderLink, MAX_ACCESS_PORT } from '../argv.js';
import type { StLinkProbe } from '../parse.js';
import type { Stm32Runtime } from '../runtime.js';
import type { VcpResolution } from '../vcp.js';
import { probeKey, resolveVcp } from '../vcp.js';

export interface Stm32ToolDeps {
  ctx: AdapterContext;
  runtime: Stm32Runtime;
}

/**
 * How long to queue behind another operation of this server on the same probe
 * or VCP. Short of most clients' request timeouts, so a busy device comes back
 * as a retryable PORT_BUSY rather than a hung call.
 */
export const DEVICE_WAIT_MS = 30_000;

export const probeField = z
  .string()
  .optional()
  .describe(
    'ST-Link serial number from stm32_list_probes. Required to reach a device; a dry run can suggest one.',
  );

export const frequencyField = z
  .number()
  .int()
  .optional()
  .describe('SWD clock in kHz. Omit for the probe default; try 1000 on long jumper wires.');

export const connectModeField = z
  .enum(['normal', 'underReset', 'hotplug', 'powerDown', 'hwResetPulse'])
  .optional()
  .describe(
    'normal resets then halts the chip; hotplug attaches without disturbing it; underReset ' +
      'holds NRST while attaching, for firmware that disables the debug pins (needs NRST wired); ' +
      'powerDown attaches to a chip in a low-power mode; hwResetPulse pulses NRST first.',
  );

export const portField = z
  .string()
  .optional()
  .describe(
    'Use the chip ROM bootloader instead of an ST-Link: usb1 for USB DFU (hold BOOT0, tap RESET), ' +
      'or a serial port such as COM5 or /dev/ttyUSB0 for the UART bootloader (BOOT0 high). ' +
      'Omit for an ST-Link over SWD.',
  );

export const baudRateField = z
  .number()
  .int()
  .optional()
  .describe('UART bootloader rate; only with a serial `port`. Default 115200.');

export const accessPortField = z
  .number()
  .int()
  .min(0)
  .max(MAX_ACCESS_PORT)
  .optional()
  .describe(
    'Which core to attach to on a dual-core part. STM32H745/747/755/757: 3 is the Cortex-M4. ' +
      'STM32WL5x: 1 is the Cortex-M0+. Omit for the main core.',
  );

export interface ConnectArgs {
  probe?: string | undefined;
  frequencyKHz?: number | undefined;
  connectMode?: ConnectMode | undefined;
  accessPort?: number | undefined;
  port?: string | undefined;
  baudRate?: number | undefined;
}

export interface ResolvedTarget {
  /** Absent in a dry run with no probe attached, and on a bootloader link. */
  serial?: string;
  source: 'argument' | 'detected' | 'unresolved';
  probe?: StLinkProbe;
  bootloader?: BootloaderLink;
  vcp: VcpResolution;
  notes: string[];
}

export async function resolveTarget(
  deps: Stm32ToolDeps,
  args: ConnectArgs,
  options: { dryRun: boolean; signal?: AbortSignal },
): Promise<ResolvedTarget> {
  if (args.port !== undefined) {
    return {
      source: 'argument',
      bootloader: bootloaderLink(args.port, { serial: args.probe, baudRate: args.baudRate }),
      vcp: { ports: [], match: 'none' },
      notes: [],
    };
  }
  if (args.baudRate !== undefined) {
    throw new EmbeddedError('INVALID_ARGUMENT', '`baudRate` needs a serial `port`.', {
      remediation: ['Pass port as well, e.g. COM5, or drop baudRate for an ST-Link.'],
    });
  }
  const wanted = args.probe === undefined ? undefined : assertSerial(args.probe);
  const listing = await deps.runtime.listProbes(options.signal);
  const probes = listing.probes;
  const ports = await vcpCandidates(deps.ctx);
  const notes: string[] = [];

  if (wanted !== undefined) {
    const probe = probes.find((p) => p.serial.toLowerCase() === wanted.toLowerCase());
    if (!probe && !options.dryRun) throw probeMissing(wanted, probes);
    if (!probe)
      notes.push(
        `ST-Link ${wanted} is not attached right now; the real run will fail until it is.`,
      );
    return {
      serial: probe?.serial ?? wanted,
      source: 'argument',
      ...(probe ? { probe } : {}),
      vcp: resolveVcp(wanted, ports, probes.length, probe),
      notes,
    };
  }

  const only = probes[0];
  if (probes.length === 1 && only) {
    // One attached probe is not a choice: it says nothing about which board the
    // caller meant, so a real run needs it named. A dry run can still suggest it.
    if (!options.dryRun) throw probeNotNamed(describeProbe(only), only.serial);
    return {
      serial: only.serial,
      source: 'detected',
      probe: only,
      vcp: resolveVcp(only.serial, ports, 1, only),
      notes,
    };
  }
  if (probes.length === 0) {
    if (!options.dryRun) throw await noProbe(deps.ctx);
    notes.push(
      'No ST-Link is attached right now, so the command omits sn=; the real run will fail until one is.',
    );
    return { source: 'unresolved', vcp: { ports: [], match: 'none' }, notes };
  }
  throw new EmbeddedError(
    'PORT_AMBIGUOUS',
    `${probes.length} ST-Link probes are attached, so the target is ambiguous.`,
    {
      hint: 'Writing to the wrong one would overwrite firmware the user did not mean to replace.',
      remediation: [
        `Pass one of these as \`probe\`: ${probes.map((p) => describeProbe(p)).join('; ')}`,
        'Unplug the probes you are not targeting if you cannot tell them apart.',
      ],
      details: { probes: probes.map((p) => ({ serial: p.serial, board: p.boardName })) },
    },
  );
}

function probeNotNamed(description: string, serial: string): EmbeddedError {
  return new EmbeddedError(
    'PORT_AMBIGUOUS',
    `ST-Link ${description} is attached, but no probe was named, so nothing was touched.`,
    {
      hint: 'Tools that reach a device do not choose one by themselves.',
      remediation: [`If that is the board you mean, call again with \`probe\` set to ${serial}.`],
      details: { suggestedProbe: serial },
    },
  );
}

export function describeProbe(p: StLinkProbe): string {
  return p.boardName ? `${p.serial} (${p.boardName})` : p.serial;
}

/** The serial layer is optional; a failed enumeration only costs the VCP pairing. */
export async function vcpCandidates(ctx: AdapterContext): Promise<PortEntry[]> {
  try {
    return await ctx.enumerator.list();
  } catch (err) {
    ctx.logger.debug('serial enumeration failed; VCP pairing skipped', {
      error: err instanceof Error ? err.message : String(err),
    });
    return [];
  }
}

function probeMissing(wanted: string, probes: StLinkProbe[]): EmbeddedError {
  return new EmbeddedError('PROBE_NOT_FOUND', `No attached ST-Link has the serial ${wanted}.`, {
    remediation: [
      probes.length > 0
        ? `Attached now: ${probes.map((p) => describeProbe(p)).join('; ')}`
        : 'No ST-Link is attached at all; plug it in and run stm32_list_probes.',
    ],
    details: { probe: wanted, attached: probes.map((p) => p.serial) },
    retryable: true,
  });
}

/**
 * When the programmer sees nothing, Windows may still see the device with a
 * driver fault, which is the one case with a specific fix.
 */
async function noProbe(ctx: AdapterContext): Promise<EmbeddedError> {
  const faulted = await stLinkDriverFaults(ctx);
  const first = faulted[0];
  return new EmbeddedError('PROBE_NOT_FOUND', 'No ST-Link probe is connected to this computer.', {
    hint: first
      ? `Windows sees ${first.description}, but it is not working: ${first.reason}`
      : undefined,
    remediation: [
      ...(first?.remediation ?? []),
      'Nucleo or Discovery: connect the USB port marked ST-LINK with a data-capable cable.',
      'Blue Pill: connect the separate ST-Link dongle to USB and wire SWDIO, SWCLK, GND and 3.3V.',
      'Then run stm32_list_probes.',
    ],
    retryable: true,
  });
}

export async function stLinkDriverFaults(
  ctx: AdapterContext,
): Promise<Awaited<ReturnType<AdapterContext['enumerator']['devicesWithoutPorts']>>> {
  try {
    const devices = await ctx.enumerator.devicesWithoutPorts();
    return devices.filter((d) => d.vendorId?.toLowerCase() === '0483');
  } catch {
    return [];
  }
}

export function connectOptions(
  target: ResolvedTarget,
  args: ConnectArgs,
  defaultMode?: ConnectMode,
): ConnectOptions {
  const out: ConnectOptions = {};
  if (target.serial !== undefined) out.serial = target.serial;
  if (target.bootloader) out.bootloader = target.bootloader;
  if (args.frequencyKHz !== undefined) out.frequencyKHz = args.frequencyKHz;
  if (args.accessPort !== undefined) out.accessPort = args.accessPort;
  // The default is an ST-Link concern; only an explicit mode is an error on a bootloader link.
  const mode = args.connectMode ?? (target.bootloader ? undefined : defaultMode);
  if (mode !== undefined) out.mode = mode;
  return out;
}

/** How a person would name this target. */
export function targetLabel(target: ResolvedTarget): string {
  if (target.bootloader?.kind === 'usb') return `USB DFU ${target.bootloader.port}`;
  if (target.bootloader) return `the UART bootloader on ${target.bootloader.port}`;
  if (target.serial === undefined) return 'whichever single ST-Link is attached when it runs';
  const board = target.probe?.boardName;
  return `ST-Link ${target.serial}${board ? ` (${board})` : ''}`;
}

/**
 * Takes the probe, plus its VCP ports when the operation rewrites flash: the
 * monitor on the VCP is suspended and resumed afterwards to show the boot.
 */
export async function acquireDevice(
  deps: Stm32ToolDeps,
  target: ResolvedTarget,
  purpose: Extract<PortPurpose, 'flash' | 'probe'>,
): Promise<Lease> {
  const link = target.bootloader;
  if (link?.kind === 'uart') {
    // The CLI needs the port itself, so a monitor on it must pause even for a read.
    return deps.ctx.ports.acquire(link.port, 'flash', {
      timeoutMs: DEVICE_WAIT_MS,
      suspendSessions: true,
    });
  }
  if (link) {
    return deps.ctx.ports.acquire(`dfu:${link.port}`, purpose, { timeoutMs: DEVICE_WAIT_MS });
  }
  if (target.serial === undefined) {
    throw new EmbeddedError('INTERNAL', 'A device lease was requested with no probe resolved.');
  }
  const related = purpose === 'flash' ? target.vcp.ports : [];
  return deps.ctx.ports.acquire(probeKey(target.serial), purpose, {
    timeoutMs: DEVICE_WAIT_MS,
    suspendSessions: purpose === 'flash',
    ...(related.length > 0 ? { relatedKeys: related } : {}),
  });
}

export interface SuspendedSession {
  sessionId: string;
  stateAfter: string;
}

/**
 * The coordinator logs rather than throws when a session will not resume, so
 * the session's state is the only place a failed resume shows up.
 */
export function stateAfterRelease(deps: Stm32ToolDeps, ids: string[]): SuspendedSession[] {
  const sessions = deps.ctx.serial.list();
  return ids.map((sessionId) => ({
    sessionId,
    stateAfter: sessions.find((s) => s.sessionId === sessionId)?.state ?? 'closed',
  }));
}

export function summarizeSessions(
  suspended: SuspendedSession[] | undefined,
  ports: string[],
): string[] {
  if (!suspended || suspended.length === 0) return [];
  const where = ports.join(', ');
  const resumed = suspended.filter((s) => s.stateAfter === 'open');
  const lost = suspended.filter((s) => s.stateAfter !== 'open');
  const out: string[] = [];
  if (resumed.length > 0) {
    out.push(
      `Paused serial session(s) ${resumed.map((s) => s.sessionId).join(', ')} on ${where} and resumed ` +
        'them afterwards; read one to see the board boot.',
    );
  }
  for (const s of lost) {
    out.push(
      `Serial session ${s.sessionId} on ${where} was paused but is now ${s.stateAfter}; read it for the reason, or open the port again.`,
    );
  }
  return out;
}

export function isDryRun(args: object): boolean {
  return (args as { dryRun?: boolean }).dryRun === true;
}

export function vcpNote(target: ResolvedTarget): string | undefined {
  if (target.vcp.ports.length === 0) return undefined;
  const how =
    target.vcp.match === 'serial' ? 'matched by serial number' : 'the only ST-Link VCP attached';
  return `Virtual COM port ${target.vcp.ports.join(', ')} (${how}) is held for the duration.`;
}
