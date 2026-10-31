/**
 * The Linux environment around a board, as far as files can show it.
 *
 * Some of the commonest "my port vanished" reports have nothing to do with the
 * board. On Ubuntu `brltty`, a braille display daemon, matches CH340 and CP210x
 * ids and takes the device seconds after it is plugged in. `ModemManager` opens
 * every new `/dev/ttyACM*` to see whether it is a modem. Inside WSL2 no USB device
 * exists at all until Windows forwards it, and a strict snap cannot see `/dev`.
 *
 * All of this is read from files rather than `systemctl` or `ps`, because neither
 * is guaranteed in a container or on a minimal image, and this code exists to
 * work when things are already wrong. None of it has run on a real Linux host:
 * the file shapes are from documentation and distribution packaging. [R]
 */

import type { HostFs } from './host-fs.js';
import { listIfPresent, readIfPresent } from './host-fs.js';
import type { OsInfo } from './platform.js';

export type WslKind = 'wsl1' | 'wsl2';

/**
 * The kernel release is the signature: `5.15.167.4-microsoft-standard-WSL2`, or
 * `4.4.0-19041-Microsoft` for WSL1. The environment variable is a fallback for a
 * custom WSL2 kernel, which can carry any release string.
 */
export async function detectWsl(os: OsInfo, hostFs: HostFs): Promise<WslKind | undefined> {
  if (os.platform !== 'linux') return undefined;
  const release = (await readIfPresent(hostFs, '/proc/sys/kernel/osrelease')) ?? '';
  if (/microsoft/i.test(release)) return /wsl2|-standard/i.test(release) ? 'wsl2' : 'wsl1';
  return os.env.WSL_DISTRO_NAME ? 'wsl2' : undefined;
}

export const WSL2_USB_ADVICE: readonly string[] = [
  'WSL2 has no USB of its own: a board stays invisible here until Windows forwards it with usbipd-win.',
  'In an administrator PowerShell on Windows: `winget install usbipd`, then `usbipd list` to find the busid.',
  'Then `usbipd bind --busid <busid>` once, and `usbipd attach --wsl --busid <busid>` after each re-plug.',
  'A board that resets into a bootloader changes its USB id and needs attaching again.',
];

export const WSL1_ADVICE: readonly string[] = [
  'WSL1 maps Windows COM ports to /dev/ttyS<n> (COM7 is /dev/ttyS7) and has no USB devices at all.',
  'Run this server on Windows, or move the distribution to WSL2 and forward the board with usbipd-win.',
];

/** Long enough for any real machine, short enough that a fork bomb cannot stall the doctor. */
const MAX_PROCESSES = 8192;

/**
 * Which of `names` are running. A kernel `comm` is cut to 15 characters, which
 * neither name here reaches. With `hidepid` mounted other users' processes are
 * invisible, so this can only ever prove presence.
 */
export async function runningProcesses(hostFs: HostFs, names: string[]): Promise<Set<string>> {
  const wanted = new Set(names);
  const found = new Set<string>();
  const pids = (await listIfPresent(hostFs, '/proc')).filter((e) => /^\d+$/.test(e));
  for (const pid of pids.slice(0, MAX_PROCESSES)) {
    const comm = await readIfPresent(hostFs, `/proc/${pid}/comm`);
    if (comm && wanted.has(comm)) found.add(comm);
    if (found.size === wanted.size) break;
  }
  return found;
}

/** Packaged rules live in the first two; the merged-usr symlink makes them one on most systems. */
export const UDEV_RULE_DIRS = ['/etc/udev/rules.d', '/usr/lib/udev/rules.d', '/lib/udev/rules.d'];

async function ruleFiles(hostFs: HostFs): Promise<string[]> {
  const all: string[] = [];
  for (const dir of UDEV_RULE_DIRS) {
    for (const name of await listIfPresent(hostFs, dir)) all.push(`${dir}/${name}`);
  }
  return all;
}

/**
 * Whether installed brltty udev rules name this device. Debian's
 * `85-brltty.rules` spells them `ENV{PRODUCT}=="1a86/7523/*"`, with a comment
 * above each in the `1A86:7523` form, so both are accepted. The kernel writes
 * `PRODUCT` without leading zeros, so FTDI's `0403:6001` is `403/6001` there. [R]
 */
export function brlttyRulesMatch(text: string, vendorId: string, productId: string): boolean {
  const bare = (id: string) => id.toLowerCase().replace(/^0+(?=.)/, '');
  const [vendor, product] = [bare(vendorId), bare(productId)];
  if (!/^[0-9a-f]+$/.test(vendor) || !/^[0-9a-f]+$/.test(product)) return false;
  // Lookarounds stop `403/6001` matching inside `1403/6001` or `403/60015`.
  const pattern = new RegExp(`(?<![0-9a-f])0*${vendor}[/:]0*${product}(?![0-9a-f])`);
  return pattern.test(text.toLowerCase());
}

/** The combined text of every brltty rule file, or undefined when brltty is not installed. */
export async function readBrlttyRules(hostFs: HostFs): Promise<string | undefined> {
  const files = (await ruleFiles(hostFs)).filter((f) => /brltty/i.test(f.split('/').pop() ?? ''));
  if (files.length === 0) return undefined;
  const parts = await Promise.all(files.map((f) => readIfPresent(hostFs, f)));
  return parts.filter((p) => p !== undefined).join('\n');
}

export const BRLTTY_ADVICE: readonly string[] = [
  'brltty, a braille display daemon, claims this USB-to-serial chip, which removes the serial port seconds after it appears.',
  'Unless you use a braille display, remove it: `sudo apt remove brltty`, then re-plug the board.',
  'To keep it, stop it taking USB devices: `sudo systemctl mask brltty-udev.service` and `sudo systemctl stop brltty-udev.service`.',
];

export const MODEMMANAGER_ADVICE: readonly string[] = [
  'ModemManager opens each new /dev/ttyACM* to probe for a modem, which can hold the port and reset a board for several seconds after it appears.',
  'Install packaging/linux/99-embedded-mcp.rules, which tells it to ignore development boards.',
  'If you use no cellular modem, this also works: `sudo systemctl disable --now ModemManager`.',
];

/**
 * Rule files that already grant probe access, ours or a vendor's. Any of them
 * means a denial is not simply a missing install. [R]
 */
const KNOWN_RULE_FILES = [
  /embedded-mcp\.rules$/,
  /openocd\.rules$/,
  /probe-rs\.rules$/,
  /platformio-udev\.rules$/,
  /stlink.*\.rules$/,
  /jlink.*\.rules$/i,
  /picotool.*\.rules$/,
];

export async function installedProbeRules(hostFs: HostFs): Promise<string[]> {
  const files = await ruleFiles(hostFs);
  return files.filter((f) => KNOWN_RULE_FILES.some((re) => re.test(f)));
}

/** Whether our own rules are present, so advice to install them is not repeated. */
export function hasOwnRules(ruleList: string[]): boolean {
  return ruleList.some((f) => f.endsWith('embedded-mcp.rules'));
}

export interface SnapFinding {
  /** Which program is confined, as the snap it belongs to. */
  snap: string;
  path: string;
}

/**
 * Fedora and Arch keep snaps in `/var/lib/snapd/snap`, and `/snap` only exists
 * there if someone adds the symlink, so both roots are accepted. [R]
 */
const SNAP_PATH = /^(?:\/var\/lib\/snapd)?\/snap\/(?:bin\/([^/.]+)|([^/]+)\/)/;

/**
 * Programs that came from a snap. The `node` snap is classic and fine, but this
 * cannot tell classic from strict by looking at a path, so the wording stays
 * conditional. `SNAP_NAME` covers a server started from inside a confined host.
 */
export function detectSnaps(
  os: OsInfo,
  paths: readonly (string | undefined)[],
): readonly SnapFinding[] {
  const found: SnapFinding[] = [];
  for (const path of paths) {
    const m = path ? SNAP_PATH.exec(path) : null;
    const snap = m?.[1] ?? m?.[2];
    if (snap && path) found.push({ snap, path });
  }
  const host = os.env.SNAP_NAME;
  if (host && !found.some((f) => f.snap === host)) {
    found.push({ snap: host, path: os.env.SNAP ?? `/snap/${host}` });
  }
  return found;
}

export function snapAdvice(snap: string): string[] {
  return [
    `If the ${snap} snap uses strict confinement it cannot reach /dev until it is allowed to.`,
    `Run \`sudo snap connect ${snap}:raw-usb\` and, where the snap declares it, \`sudo snap connect ${snap}:serial-port\`.`,
    'If it still cannot see a board, install a non-snap build: a sandboxed tool also gets a private /tmp, so port locks are not shared with it.',
  ];
}
