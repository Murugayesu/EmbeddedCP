/**
 * Which physical device a port name refers to, as far as the filesystem knows.
 *
 * `portKey` is pure and can only compare spellings, but on Linux the same device
 * has names that share no text: `/dev/ttyUSB0`, its `/dev/serial/by-id/...` and
 * `/dev/serial/by-path/...` symlinks, a user's own udev symlink, and on a Pi
 * `/dev/serial0`. Those are the names Linux users are told to prefer, so a lock
 * keyed on the spelling would let one device be granted twice. Following the link
 * takes I/O, which is why it is here and not in `portKey`: every lock and session
 * lookup would otherwise become asynchronous, including the ones that only
 * compare two strings. Callers that grant ownership resolve first.
 *
 * A link can move while it is held, because a board that resets can come back as
 * `ttyACM1`. A held lock keeps the identity it was taken under, and the next
 * acquisition resolves afresh.
 */

import type { HostFs } from './host-fs.js';
import type { OsInfo } from './platform.js';
import { portKey } from './ports.js';

export interface PortIdentityDeps {
  os: OsInfo;
  fs: Pick<HostFs, 'realpath'>;
}

/**
 * The real node behind a port name, or the name itself when it cannot be
 * resolved. A device that is gone is reported by whoever tries to open it, so
 * failing to resolve one is not an error here.
 *
 * A target outside `/dev` is refused because the result becomes a lock identity,
 * and a symlink must not be able to choose which identity that is.
 */
export async function resolvePortPath(port: string, deps: PortIdentityDeps): Promise<string> {
  const trimmed = port.trim();
  if (deps.os.platform === 'win32' || !trimmed.startsWith('/dev/')) return trimmed;
  try {
    const real = await deps.fs.realpath(trimmed);
    return real.startsWith('/dev/') ? real : trimmed;
  } catch {
    return trimmed;
  }
}

/** The key two spellings of one device are guaranteed to share. */
export async function resolvedPortKey(port: string, deps: PortIdentityDeps): Promise<string> {
  return portKey(await resolvePortPath(port, deps));
}
