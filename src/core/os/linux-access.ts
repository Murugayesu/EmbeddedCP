/**
 * Why this user cannot open a device on Linux.
 *
 * A freshly installed desktop leaves the user out of the group that owns serial
 * ports, and the failure reaches them as a bare "Permission denied" from a tool.
 * That group is `dialout` on Debian, Ubuntu, Raspberry Pi OS and Fedora, and
 * `uucp` on Arch, but nothing here relies on that table: the device's own group
 * is read and named, so the command printed is the one that fixes this machine.
 *
 * One trap is handled explicitly. Groups are fixed at login, so a user who ran
 * `usermod` an hour ago is listed in `/etc/group` and still denied until they log
 * in again, and repeating the same advice to them would be useless.
 */

import type { HostFs, HostStat, ProcessIdentity } from './host-fs.js';
import { readIfPresent } from './host-fs.js';

export interface GroupEntry {
  name: string;
  gid: number;
  members: string[];
}

/** Only local groups: one served by LDAP is absent, and is then named by its number. */
export function parseEtcGroup(text: string): GroupEntry[] {
  const out: GroupEntry[] = [];
  for (const line of text.split('\n')) {
    const [name, , gid, members] = line.trim().split(':');
    if (!name || gid === undefined || name.startsWith('#')) continue;
    const parsed = Number.parseInt(gid, 10);
    if (Number.isNaN(parsed)) continue;
    out.push({ name, gid: parsed, members: (members ?? '').split(',').filter(Boolean) });
  }
  return out;
}

export async function readGroups(hostFs: HostFs): Promise<GroupEntry[]> {
  return parseEtcGroup((await readIfPresent(hostFs, '/etc/group')) ?? '');
}

/** The serial group this distribution uses, for when no device exists to read it from. */
export function serialGroupName(groups: GroupEntry[]): string | undefined {
  return ['dialout', 'uucp'].find((name) => groups.some((g) => g.name === name));
}

export interface AccessDeps {
  fs: HostFs;
  identity: ProcessIdentity;
}

export type TtyAccessStatus = 'ok' | 'denied' | 'missing';

export interface TtyAccess {
  port: string;
  status: TtyAccessStatus;
  /** Owning group of the device node, as a name when `/etc/group` knows it. */
  group?: string;
  /** What to tell the user. Empty unless access is denied. */
  remediation: string[];
}

const RELOGIN =
  'Log out and back in (or reboot) and restart the MCP host: group changes only reach processes started after a new login.';

const SERIAL_CONSOLE_ADVICE =
  'The owning group is `tty`, which means a login console is attached to this UART. Disable it instead of joining the group: on Raspberry Pi OS run `sudo raspi-config nonint do_serial_cons 1` and reboot.';

/** The command that adds this user to a group, exactly as it should be pasted. */
export function usermodCommand(group: string, user: string): string {
  return `sudo usermod -aG ${group} ${user}`;
}

/**
 * Whether this process can open a tty, and if not, the reason in terms of its
 * group. `access` is asked first because it honours the ACL logind grants through
 * `uaccess`, which a mode-and-group comparison would misreport as a denial.
 */
export async function checkTtyAccess(port: string, deps: AccessDeps): Promise<TtyAccess> {
  let stat: HostStat;
  try {
    stat = await deps.fs.stat(port);
  } catch {
    return { port, status: 'missing', remediation: [] };
  }
  const groups = await readGroups(deps.fs);
  const group = groups.find((g) => g.gid === stat.gid);
  const named = group?.name ?? `gid ${stat.gid}`;

  const granted = await deps.fs.accessReadWrite(port).then(
    () => true,
    () => false,
  );
  if (granted || deps.identity.uid === 0) {
    return { port, status: 'ok', group: named, remediation: [] };
  }
  return {
    port,
    status: 'denied',
    group: named,
    remediation: deniedAdvice(port, stat, group, deps.identity),
  };
}

function deniedAdvice(
  port: string,
  stat: HostStat,
  group: GroupEntry | undefined,
  identity: ProcessIdentity,
): string[] {
  if (group?.name === 'tty') return [SERIAL_CONSOLE_ADVICE];

  // The group does not open the node, so joining it cannot be the answer.
  const groupCanOpen = (stat.mode & 0o060) === 0o060;
  if (stat.gid === 0 || !groupCanOpen) {
    return [
      `${port} is owned by group ${group?.name ?? stat.gid} and that group has no read-write access, so no group change will help.`,
      'A udev rule has to set its permissions: see packaging/linux/README.md.',
    ];
  }
  if (identity.gids.includes(stat.gid)) {
    return [
      `This process is already in group ${group?.name ?? stat.gid}, so something else is blocking ${port}.`,
      'If this server runs inside a snap or a container, that sandbox is the likely cause.',
    ];
  }

  const name = group?.name ?? String(stat.gid);
  if (group?.members.includes(identity.user)) {
    return [`${identity.user} is already listed in group ${name}.`, RELOGIN];
  }
  return [`Run: ${usermodCommand(name, identity.user)}`, RELOGIN];
}

/** Group membership when no device is present to ask. Undefined means nothing to fix. */
export function missingSerialGroup(
  groups: GroupEntry[],
  identity: ProcessIdentity,
): { group: string; remediation: string[] } | undefined {
  if (identity.uid === 0) return undefined;
  const name = serialGroupName(groups);
  const entry = groups.find((g) => g.name === name);
  if (!entry || identity.gids.includes(entry.gid)) return undefined;
  return {
    group: entry.name,
    remediation: entry.members.includes(identity.user)
      ? [`${identity.user} is already listed in group ${entry.name}.`, RELOGIN]
      : [`Run: ${usermodCommand(entry.name, identity.user)}`, RELOGIN],
  };
}

/** What to do about a USB device node libusb cannot open. */
export const UDEV_RULES_ADVICE: readonly string[] = [
  'Install the udev rules from packaging/linux/99-embedded-mcp.rules: `sudo install -m 0644 packaging/linux/99-embedded-mcp.rules /etc/udev/rules.d/`',
  'Then run `sudo udevadm control --reload-rules && sudo udevadm trigger` and unplug and re-plug the device.',
  'Over SSH, where no desktop session grants access, also join the fallback group: `sudo usermod -aG plugdev $USER`, then log in again. Arch and Fedora have no plugdev group: run `sudo groupadd plugdev` first, then reload the rules as above.',
];
