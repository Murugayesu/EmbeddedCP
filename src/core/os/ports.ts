/**
 * Serial port name handling.
 *
 * Three naming worlds have to agree on one identity:
 *   - Windows presents `COM7`, and needs `\\.\COM10` once the number reaches 10.
 *   - macOS presents both `/dev/cu.usbserial-X` (call-out) and
 *     `/dev/tty.usbserial-X` (dial-in) for the same physical device.
 *   - CLI tools accept the plain form on both.
 *
 * `portKey` collapses all of those to one comparable string so the port
 * coordinator cannot be tricked into handing the same device to two owners.
 */

const WINDOWS_COM = /^(?:\\\\[.?]\\)?(COM)(\d{1,3})$/i;

/** Canonical identity for a port, used as the lock and session key. */
export function portKey(port: string): string {
  const trimmed = port.trim();
  const com = WINDOWS_COM.exec(trimmed);
  if (com) return `com${com[2]}`;

  // macOS and Linux: /dev/cu.X and /dev/tty.X are the same device.
  const dev = /^\/dev\/(?:cu|tty)\.(.+)$/.exec(trimmed)?.[1];
  if (dev !== undefined) return `dev:${dev.toLowerCase()}`;

  const linux = /^\/dev\/(ttyUSB\d+|ttyACM\d+|ttyS\d+)$/.exec(trimmed)?.[1];
  if (linux !== undefined) return `dev:${linux.toLowerCase()}`;

  return trimmed.toLowerCase();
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

export function isValidPortName(port: string): boolean {
  const trimmed = port.trim();
  if (trimmed.length === 0 || trimmed.length > 128) return false;
  if (WINDOWS_COM.test(trimmed)) return true;
  return /^\/dev\/[A-Za-z0-9._-]+$/.test(trimmed);
}
