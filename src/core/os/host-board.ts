/**
 * What single-board computer, if any, this server is running on.
 *
 * A Raspberry Pi is a host as well as a target, and the two facts that follow
 * from that have nowhere else to live. Its 40-pin UART has no USB identity, so
 * the rule that keeps 32 phantom `/dev/ttyS*` off a PC would hide it. And which
 * node that UART is depends on the model: a Pi 3, 4 or Zero W gives the good
 * PL011 to Bluetooth, so `/dev/ttyAMA0` is the radio and the header is the mini
 * UART on `/dev/ttyS0`. `/dev/serial0` is the only name that means "the header"
 * on every model, so it is the evidence used here, and the node names are only
 * consulted when a distribution does not create it.
 *
 * Everything model-specific below comes from Raspberry Pi's documentation and
 * was never seen on a real Pi. [R]
 */

import type { HostFs } from './host-fs.js';
import { listIfPresent, readIfPresent } from './host-fs.js';
import type { OsInfo } from './platform.js';

export interface HostBoard {
  /** Exactly what the firmware reports, e.g. `Raspberry Pi 4 Model B Rev 1.4`. */
  model: string;
  family: 'raspberry-pi' | 'other';
  /** Pi 1, Zero and Zero W, the boards official Node builds no longer cover. */
  armv6: boolean;
}

/** `/proc/device-tree` is a symlink to this, and a container may hide only one. */
const MODEL_PATHS = ['/proc/device-tree/model', '/sys/firmware/devicetree/base/model'];

/**
 * Excludes `Zero 2`, a Cortex-A53, and `Compute Module 3` onwards. `Model A`,
 * `Model B` and `Compute Module` with nothing between them and `Raspberry Pi`
 * are the BCM2835 originals; `Pi 2 Model B` does not match because of the 2.
 */
const ARMV6_MODEL = /^Raspberry Pi (?:Zero(?! 2)|Model [AB]|Compute Module(?! \d))/;

/** The device tree is the only source that names the board, and only Linux has it. */
export async function detectHostBoard(os: OsInfo, hostFs: HostFs): Promise<HostBoard | undefined> {
  if (os.platform !== 'linux') return undefined;
  for (const path of MODEL_PATHS) {
    // Device-tree strings are NUL-terminated, and `trim` does not remove a NUL.
    const model = (await readIfPresent(hostFs, path))?.replace(/\0/g, '').trim();
    if (!model) continue;
    const isPi = model.startsWith('Raspberry Pi');
    return {
      model,
      family: isPi ? 'raspberry-pi' : 'other',
      armv6: ARMV6_MODEL.test(model),
    };
  }
  return undefined;
}

/** A serial port wired to a header, which has no USB identity to recognise it by. */
export interface UserUart {
  path: string;
  /** The stable name to use, when the system provides one. */
  alias?: string;
  description: string;
}

const HEADER_DESCRIPTION = 'Raspberry Pi GPIO UART (header pins 8 and 10)';
/** Tried only without `/dev/serial0`: Pi 1 and 2 use the first, later models the second. */
const FALLBACK_NODES = ['ttyAMA0', 'ttyS0'];

/**
 * The GPIO UARTs worth listing on this host. Empty off a Raspberry Pi, which is
 * what keeps a PC's phantom ports hidden.
 *
 * `/dev/serial1` is deliberately ignored: on a board with Bluetooth it names the
 * radio's UART, and listing that would invite a flash over the modem link.
 */
export async function detectUserUarts(
  board: HostBoard | undefined,
  hostFs: HostFs,
): Promise<UserUart[]> {
  if (board?.family !== 'raspberry-pi') return [];
  const primary = await hostFs.realpath('/dev/serial0').catch(() => undefined);
  if (primary?.startsWith('/dev/')) {
    return [{ path: primary, alias: '/dev/serial0', description: HEADER_DESCRIPTION }];
  }
  const found: UserUart[] = [];
  for (const name of FALLBACK_NODES) {
    if (await isHeaderUart(name, hostFs)) {
      found.push({ path: `/dev/${name}`, description: HEADER_DESCRIPTION });
    }
  }
  return found;
}

/**
 * Sysfs `type` is the kernel's detected UART type, and 0 is PORT_UNKNOWN: the
 * port is registered but no hardware answered, which is what a phantom is.
 * A `bluetooth` child in the device tree marks the UART the radio is wired to.
 */
async function isHeaderUart(name: string, hostFs: HostFs): Promise<boolean> {
  const type = await readIfPresent(hostFs, `/sys/class/tty/${name}/type`);
  if (type === undefined || type === '0') return false;
  const node = await listIfPresent(hostFs, `/sys/class/tty/${name}/device/of_node`);
  return !node.includes('bluetooth');
}

/** Facts for the doctor about the UART, and what is stopping it being used. */
export interface PiUartState {
  /** False when `/dev/serial0` is absent, which usually means it was never enabled. */
  enabled: boolean;
  /** The kernel console argument occupying the UART, e.g. `serial0,115200`. */
  console?: string;
}

const SERIAL_CONSOLE = /(?:^|\s)console=((?:serial\d|ttyAMA\d+|ttyS\d+)[^\s]*)/;

export async function readPiUartState(hostFs: HostFs): Promise<PiUartState> {
  const primary = await hostFs.realpath('/dev/serial0').catch(() => undefined);
  const state: PiUartState = { enabled: primary !== undefined };
  const console = SERIAL_CONSOLE.exec((await readIfPresent(hostFs, '/proc/cmdline')) ?? '')?.[1];
  if (console) state.console = console;
  return state;
}
