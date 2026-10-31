/**
 * Proving a board actually rebooted.
 *
 * A UF2 copy returning without error says nothing, because a bootloader that
 * ignored every block accepts the copy just as happily. The only real evidence is
 * the board leaving bootloader mode: its drive goes away, or on Linux, where a stale
 * mount can outlive the device, sysfs stops listing the boot ROM's USB id. Windows
 * and macOS have no shell-free view of a device that has no serial port, so there
 * the volume is the evidence, and a serial port appearing is the bonus that tells
 * the caller where to read the boot log.
 */

import type { PicoRuntime } from './runtime.js';
import type { Uf2Volume } from './volumes.js';
import { RP_BOOTSEL_PRODUCTS } from './volumes.js';

const RP_VENDOR = '2e8a';
/** Long enough for a slow bootloader to finish flashing what it was given. */
export const REBOOT_WAIT_MS = 10_000;
/** A board reappears as a serial port a second or two after it starts. */
const NEW_PORT_WAIT_MS = 3000;
export const BOOTSEL_WAIT_MS = 6000;
const POLL_MS = 250;

export type RebootEvidence = 'volume-gone' | 'usb-device-moved';

export async function countBootselDevices(runtime: PicoRuntime): Promise<number | undefined> {
  const ids = await runtime.scanner.usbIds();
  return ids?.filter((id) => RP_BOOTSEL_PRODUCTS.some((p) => id === `${RP_VENDOR}:${p}`)).length;
}

/** Waits for the board to leave bootloader mode. Undefined means no evidence it did. */
export async function waitForReboot(
  runtime: PicoRuntime,
  volume: Uf2Volume,
  bootselBefore: number | undefined,
  timeoutMs = REBOOT_WAIT_MS,
): Promise<RebootEvidence | undefined> {
  const { now, sleep } = runtime.platform;
  const deadline = now() + timeoutMs;
  for (;;) {
    if (!(await runtime.scanner.stillPresent(volume))) return 'volume-gone';
    if (volume.board.rp && bootselBefore !== undefined && bootselBefore > 0) {
      const count = await countBootselDevices(runtime);
      if (count !== undefined && count < bootselBefore) return 'usb-device-moved';
    }
    if (now() >= deadline) return undefined;
    await sleep(POLL_MS);
  }
}

/** Waits for a UF2 volume that was not there before. */
export async function waitForNewVolume(
  runtime: PicoRuntime,
  before: readonly Uf2Volume[],
  timeoutMs = BOOTSEL_WAIT_MS,
): Promise<Uf2Volume | undefined> {
  const { now, sleep } = runtime.platform;
  const known = new Set(before.map((v) => v.path));
  const deadline = now() + timeoutMs;
  for (;;) {
    const { volumes } = await runtime.scanVolumes();
    const fresh = volumes.find((v) => !known.has(v.path));
    if (fresh) return fresh;
    if (now() >= deadline) return undefined;
    await sleep(POLL_MS);
  }
}

/** Serial ports currently present, for comparing before and after a reboot. */
export async function portPaths(runtime: PicoRuntime): Promise<string[]> {
  try {
    const ports = await runtime.ctx.enumerator.list({ refresh: true });
    return ports.map((p) => p.path);
  } catch {
    return [];
  }
}

/** The serial port the rebooted board came back on, if it has one. */
export async function waitForNewPort(
  runtime: PicoRuntime,
  before: readonly string[],
  timeoutMs = NEW_PORT_WAIT_MS,
): Promise<string | undefined> {
  const { now, sleep } = runtime.platform;
  const deadline = now() + timeoutMs;
  for (;;) {
    const fresh = (await portPaths(runtime)).find((p) => !before.includes(p));
    if (fresh) return fresh;
    if (now() >= deadline) return undefined;
    await sleep(POLL_MS * 2);
  }
}
