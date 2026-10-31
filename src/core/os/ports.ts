/**
 * Serial port name handling.
 *
 * Three naming worlds have to agree on one identity:
 *   - Windows presents `COM7`, and needs `\\.\COM10` once the number reaches 10.
 *   - macOS presents both `/dev/cu.usbserial-X` (call-out) and
 *     `/dev/tty.usbserial-X` (dial-in) for the same physical device.
 *   - Linux presents a kernel node such as `/dev/ttyACM0`, plus symlinks to it
 *     under `/dev/serial/` that survive a replug.
 *   - CLI tools accept the plain form on all of them.
 *
 * `portKey` collapses every difference visible in the text to one comparable
 * string, so the port coordinator cannot be tricked into handing the same device
 * to two owners. It is pure, so it cannot see through a symlink; that needs I/O
 * and lives in `port-identity.ts`.
 */

import path from 'node:path';

const WINDOWS_COM = /^(?:\\\\[.?]\\)?(COM)(\d{1,3})$/i;

/**
 * Every Linux serial node is `tty<Driver><n>` or `rfcomm<n>`, and the driver part
 * is an open-ended set: ttyAMA, ttyAML, ttyGS, ttyO, ttyTHS, ttyXRUSB, ttymxc,
 * ttyCH343USB and more. Matching the shape means a new driver needs no change.
 */
const LINUX_TTY = /^\/dev\/(tty[A-Za-z][A-Za-z0-9]*\d|rfcomm\d+)$/;

/** Canonical identity for a port, used as the lock and session key. */
export function portKey(port: string): string {
  const trimmed = port.trim();
  const com = WINDOWS_COM.exec(trimmed);
  if (com) return `com${com[2]}`;

  // macOS and Linux: /dev/cu.X and /dev/tty.X are the same device.
  const dev = /^\/dev\/(?:cu|tty)\.(.+)$/.exec(trimmed)?.[1];
  if (dev !== undefined) return `dev:${dev.toLowerCase()}`;

  if (!trimmed.startsWith('/dev/')) return trimmed.toLowerCase();

  // `/dev//ttyUSB0` and `/dev/serial/../ttyUSB0` are the same node as the plain
  // name, and telling them apart takes no I/O.
  const normal = path.posix.normalize(trimmed);
  const linux = LINUX_TTY.exec(normal)?.[1];
  if (linux !== undefined) return `dev:${linux.toLowerCase()}`;

  // A symlink, kept exactly as spelled: `resolvePortPath` has to be able to
  // follow it from the key, and Linux names are case-sensitive.
  return normal;
}

/** True when two port spellings refer to the same physical device. */
export function samePort(a: string, b: string): boolean {
  return portKey(a) === portKey(b);
}

/**
 * The form to hand to a native serial open() call. Windows needs the `\\.\`
 * device-namespace prefix for COM10 and above; below that either works, and the
 * prefix is harmless.
 */
export function toOpenPath(port: string): string {
  const com = WINDOWS_COM.exec(port.trim());
  if (!com) return port;
  return `\\\\.\\COM${com[2]}`;
}

/**
 * The form to pass to a CLI tool. Every toolchain wrapped here accepts the
 * plain `COM7` spelling, and several reject the `\\.\` form.
 */
export function toCliPath(port: string): string {
  const com = WINDOWS_COM.exec(port.trim());
  if (!com) return port;
  return `COM${com[2]}`;
}

/** macOS dial-in nodes block on carrier detect; always prefer the call-out node. */
export function preferCallout(port: string): string {
  const m = /^\/dev\/tty\.(.+)$/.exec(port.trim());
  return m ? `/dev/cu.${m[1]}` : port;
}

/** Ports that exist on every Mac and are never a development board. */
const MACOS_NOISE = [/^\/dev\/cu\.Bluetooth-Incoming-Port$/i, /^\/dev\/cu\.debug-console$/i];

export function isLikelyBoardPort(port: string): boolean {
  return !MACOS_NOISE.some((re) => re.test(port));
}

const MAX_PORT_NAME = 128;
/** `/dev/serial/by-id/` plus the longest name a filesystem allows. */
const MAX_STABLE_NAME = 18 + 255;

/** Narrower than `WINDOWS_COM`, which also has to recognise spellings it is only comparing. */
const COM_NAME = /^(?:\\\\\.\\)?COM[1-9]\d{0,2}$/i;
/** The one directory that may appear in a port name, with `by-id` and `by-path` under it. */
// No `=`: it is not in any by-id or by-path name, and a recipe that splits on it
// would read `NAME=value` as an assignment.
const STABLE_PORT = /^\/dev\/serial\/by-(?:id|path)\/([A-Za-z0-9._:+@#,-]+)$/;
/**
 * Only nodes that can be a serial port, not any file under /dev: `/dev/null`,
 * `/dev/sda` and `/dev/mem` all matched the old pattern. The tty, rfcomm and macOS
 * `cu.`/`tty.` shapes, and the Raspberry Pi's `serial0` alias.
 */
const FLAT_PORT =
  /^\/dev\/((?:tty[A-Za-z][A-Za-z0-9]*\d|rfcomm\d+|serial\d+|(?:cu|tty)\.[A-Za-z0-9._-]+))$/;

/**
 * The one test a port name passes before it reaches any tool, and the whole string
 * has to pass it: nothing is trimmed, so `COM5\n` is refused rather than repaired,
 * and this must never be used to find a port inside a longer string.
 *
 * Being one argv element is not enough to make a name safe. SCons substitutes
 * `$UPLOAD_PORT` into a shell command, so `COM5" & calc & "` ran on a real cmd.exe.
 * arduino-cli expands the upload recipe and splits it into words again, so
 * `COM5" "-Ulfuse:w:0xFF:m` reached avrdude as a flag. Hence an allowlist: quotes,
 * spaces, shell syntax, glob characters and control characters are simply not in it.
 *
 * The stable names need `:` for PCI and USB addresses, and `,` is accepted there
 * because it means nothing to any shell or recipe here. Every value starts with
 * `COM`, `\\.\` or `/dev/`, so it cannot act as a flag.
 *
 * `..` is refused as a whole segment rather than as a substring, because
 * `usb-Acme_Inc.._1234-if00` is a real file name and `/dev/..` is not a port.
 */
export function isValidPortName(port: string): boolean {
  if (COM_NAME.test(port)) return true;

  const stable = port.length <= MAX_STABLE_NAME ? STABLE_PORT.exec(port) : null;
  if (stable) return isFileName(stable[1]);
  const flat = port.length <= MAX_PORT_NAME ? FLAT_PORT.exec(port) : null;
  return flat ? isFileName(flat[1]) : false;
}

function isFileName(segment: string | undefined): boolean {
  return segment !== undefined && segment !== '.' && segment !== '..';
}
