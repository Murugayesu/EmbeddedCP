/**
 * Choosing the probe, and holding the right leases while a tool runs.
 *
 * The rule is the one `stm32_flash` follows, for the same reason: a real run needs
 * the probe named, and it must be attached, because writing to the wrong board is
 * the mistake this server exists to prevent. A dry run can suggest the attached
 * probe. The resolved selector is always passed on, so a second probe plugged in
 * between the listing and the run cannot become the target.
 *
 * The lease key for an ST-Link is the same one the STM32 adapter uses, so
 * `probe_flash` and `stm32_flash` queue behind each other on the same probe. A
 * serial port on the same USB device is held too, so an open monitor is suspended
 * for the flash and resumed to show the boot.
 */

import { z } from 'zod';
import { EmbeddedError } from '../../../core/errors.js';
import type { Lease, PortPurpose } from '../../../core/ports/types.js';
import type { PortEntry } from '../../../core/serial/enumerator.js';
import { ST_VENDOR_ID } from '../../stm32/vcp.js';
import type { AdapterContext } from '../../types.js';
import { assertSelector, assertSerial, isSelector } from '../argv.js';
import type { ListedProbe } from '../parse.js';
import { selectorFor } from '../parse.js';
import type { ProbeRuntime } from '../runtime.js';

export interface ProbeToolDeps {
  ctx: AdapterContext;
  runtime: ProbeRuntime;
}

/** Short of most clients' request timeouts, so a busy probe is a retryable PORT_BUSY. */
export const DEVICE_WAIT_MS = 30_000;

export const probeField = z
  .string()
  .optional()
  .describe(
    'Probe from probe_list, as VID:PID:SERIAL or just the serial. Required to reach a device.',
  );

export const speedField = z
  .number()
  .int()
  .optional()
  .describe('Probe clock in kHz. Omit for the default; try 1000 on long jumper wires.');

export const protocolField = z.enum(['swd', 'jtag']).optional().describe('Default swd.');

export const connectUnderResetField = z
  .boolean()
  .optional()
  .describe('Hold the reset line while attaching, for firmware that disables the debug pins.');

export interface ResolvedProbe {
  selector?: string;
  source: 'argument' | 'detected' | 'unresolved';
  probe?: ListedProbe;
  notes: string[];
}

function describe(probe: ListedProbe): string {
  return `${selectorFor(probe)} (${probe.name})`;
}

function matches(probe: ListedProbe, wanted: string): boolean {
  if (isSelector(wanted)) return selectorFor(probe).toLowerCase() === wanted.toLowerCase();
  return probe.serial?.toLowerCase() === wanted.toLowerCase();
}

export async function resolveProbe(
  deps: ProbeToolDeps,
  wanted: string | undefined,
  options: { dryRun: boolean; signal?: AbortSignal },
): Promise<ResolvedProbe> {
  const name =
    wanted === undefined ? undefined : isSelector(wanted) ? wanted : assertSerial(wanted);
  const probes = await deps.runtime.listProbes(options.signal);

  if (name !== undefined) {
    const found = probes.filter((p) => matches(p, name));
    const only = found[0];
    if (found.length === 1 && only) return usable(only, 'argument');
    if (found.length > 1) throw ambiguous(found);
    if (!options.dryRun) throw missing(name, probes);
    return {
      // Only a whole selector can be passed on; a bare serial needs its VID:PID.
      ...(isSelector(name) ? { selector: assertSelector(name) } : {}),
      source: 'argument',
      notes: [`Probe ${name} is not attached right now; the real run will fail until it is.`],
    };
  }

  const only = probes[0];
  if (probes.length === 1 && only) {
    // One attached probe is not a choice: it says nothing about which board the
    // caller meant, so a real run needs it named. A dry run can still suggest it.
    if (!options.dryRun) throw notNamed(only);
    return usable(only, 'detected');
  }
  if (probes.length > 1) throw ambiguous(probes);
  if (!options.dryRun) throw missing(undefined, probes);
  return {
    source: 'unresolved',
    notes: ['No probe is attached right now; the real run will fail until one is.'],
  };
}

function usable(probe: ListedProbe, source: ResolvedProbe['source']): ResolvedProbe {
  return { selector: selectorFor(probe), source, probe, notes: [] };
}

function notNamed(probe: ListedProbe): EmbeddedError {
  return new EmbeddedError(
    'PORT_AMBIGUOUS',
    `Probe ${describe(probe)} is attached, but no probe was named, so nothing was touched.`,
    {
      hint: 'Tools that reach a device do not choose one by themselves.',
      remediation: [
        `If that is the board you mean, call again with \`probe\` set to ${selectorFor(probe)}.`,
      ],
      details: { suggestedProbe: selectorFor(probe) },
    },
  );
}

function missing(name: string | undefined, probes: ListedProbe[]): EmbeddedError {
  return new EmbeddedError(
    'PROBE_NOT_FOUND',
    name === undefined ? 'No debug probe is attached.' : `No attached probe matches ${name}.`,
    {
      remediation: [
        probes.length > 0
          ? `Attached now: ${probes.map(describe).join('; ')}`
          : 'Connect the probe with a data-capable cable, then run probe_list.',
      ],
      retryable: true,
    },
  );
}

function ambiguous(probes: ListedProbe[]): EmbeddedError {
  return new EmbeddedError(
    'PORT_AMBIGUOUS',
    `${probes.length} debug probes match, so the target is ambiguous.`,
    {
      hint: 'Writing to the wrong one would overwrite firmware the user did not mean to replace.',
      remediation: [`Pass one of these as \`probe\`: ${probes.map(describe).join('; ')}`],
      details: { probes: probes.map(selectorFor) },
    },
  );
}

/** The serial layer is optional; a failed enumeration only costs the monitor pairing. */
async function serialPorts(ctx: AdapterContext): Promise<PortEntry[]> {
  try {
    return await ctx.enumerator.list();
  } catch {
    return [];
  }
}

/**
 * Serial ports that are the same USB device as this probe. A serial match is
 * certain; a VID:PID match is taken only when there is exactly one such port, and
 * being wrong costs only a monitor paused for the length of a flash.
 */
export async function relatedPorts(
  ctx: AdapterContext,
  probe: Pick<ListedProbe, 'serial' | 'vendorId' | 'productId'> | undefined,
): Promise<string[]> {
  if (!probe) return [];
  const ports = await serialPorts(ctx);
  const serial = probe.serial?.toLowerCase();
  const exact = ports.filter((p) => serial && p.serialNumber?.toLowerCase() === serial);
  if (exact.length > 0) return exact.map((p) => p.path);
  const sameDevice = ports.filter(
    (p) =>
      p.vendorId?.toLowerCase() === probe.vendorId &&
      p.productId?.toLowerCase() === probe.productId,
  );
  const only = sameDevice[0];
  return sameDevice.length === 1 && only ? [only.path] : [];
}

export function leaseKey(probe: {
  vendorId?: string;
  productId?: string;
  serial?: string;
}): string {
  const serial = probe.serial?.toLowerCase();
  if (probe.vendorId === ST_VENDOR_ID && serial) return `stlink:${serial}`;
  return `probe:${probe.vendorId ?? 'any'}:${probe.productId ?? 'any'}:${serial ?? 'any'}`;
}

export function acquireProbe(
  deps: ProbeToolDeps,
  key: string,
  purpose: Extract<PortPurpose, 'flash' | 'probe'>,
  related: string[],
): Promise<Lease> {
  const paused = purpose === 'flash';
  return deps.ctx.ports.acquire(key, purpose, {
    timeoutMs: DEVICE_WAIT_MS,
    suspendSessions: paused,
    ...(paused && related.length > 0 ? { relatedKeys: related } : {}),
  });
}

export interface SuspendedSession {
  sessionId: string;
  stateAfter: string;
}

/** The coordinator logs a failed resume rather than throwing; only the state shows it. */
export function stateAfterRelease(deps: ProbeToolDeps, ids: string[]): SuspendedSession[] {
  const sessions = deps.ctx.serial.list();
  return ids.map((sessionId) => ({
    sessionId,
    stateAfter: sessions.find((s) => s.sessionId === sessionId)?.state ?? 'closed',
  }));
}

export function isDryRun(args: object): boolean {
  return (args as { dryRun?: boolean }).dryRun === true;
}
