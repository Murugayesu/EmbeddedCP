/**
 * The operating system as a set of files, and who this process is.
 *
 * Linux answers almost every question this server asks through `/sys`, `/proc`,
 * `/dev` and `/etc`, so diagnosis needs no subprocess and no `lsusb`. Those reads
 * go through this interface rather than `node:fs` so that a Raspberry Pi can be
 * described by a fixture and exercised from a Windows machine, the same way an
 * injected `OsInfo` lets path logic be tested for a platform that is not present.
 *
 * Diagnosis must be safe to run with a board attached and in use, and opening a
 * serial port is not a neutral act: on an Arduino it pulses DTR and resets the
 * board, and it can steal the port from a running monitor. So this interface has
 * no way to open a device. Permissions are asked with `access(2)` and `stat(2)`,
 * which never touch the driver, and `readFile` refuses `/dev` outright so that a
 * mistaken path fails here rather than on the user's hardware.
 */

import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import nodeOs from 'node:os';
import path from 'node:path';
import type { OsInfo } from './platform.js';

export interface HostStat {
  uid: number;
  gid: number;
  mode: number;
}

export interface HostFs {
  readFile(path: string): Promise<string>;
  /** Entry names only. Rejects for a missing directory. */
  readdir(path: string): Promise<string[]>;
  readlink(path: string): Promise<string>;
  realpath(path: string): Promise<string>;
  stat(path: string): Promise<HostStat>;
  /** Rejects unless this process may read and write the path, ACLs included. */
  accessReadWrite(path: string): Promise<void>;
}

export const realHostFs: HostFs = {
  readFile: (file) =>
    path.posix.normalize(file).startsWith('/dev/')
      ? Promise.reject(new Error(`Refusing to open a device node: ${file}`))
      : fs.readFile(file, 'utf8'),
  readdir: (dir) => fs.readdir(dir),
  readlink: (link) => fs.readlink(link),
  realpath: (file) => fs.realpath(file),
  stat: (file) => fs.stat(file),
  accessReadWrite: (file) => fs.access(file, constants.R_OK | constants.W_OK),
};

/** Reads a file that may legitimately be absent, trimmed of its newline. */
export async function readIfPresent(hostFs: HostFs, file: string): Promise<string | undefined> {
  try {
    return (await hostFs.readFile(file)).trim();
  } catch {
    return undefined;
  }
}

export async function listIfPresent(hostFs: HostFs, dir: string): Promise<string[]> {
  try {
    return await hostFs.readdir(dir);
  } catch {
    return [];
  }
}

export interface ProcessIdentity {
  /** Undefined only on Windows, where none of this applies. */
  uid?: number;
  /** Supplementary groups as this process actually holds them, fixed at login. */
  gids: number[];
  user: string;
}

/** A name safe to print inside a command the user will paste into a shell. */
const SHELL_SAFE_USER = /^[a-z_][a-z0-9_-]*\$?$/i;

export function currentIdentity(os: OsInfo): ProcessIdentity {
  const identity: ProcessIdentity = {
    gids: process.getgroups?.() ?? [],
    user: pasteableUser(os),
  };
  const uid = process.getuid?.();
  if (uid !== undefined) identity.uid = uid;
  return identity;
}

/**
 * `$USER` is the fallback because it still works when pasted. GUI-launched hosts
 * can have an empty environment, and `userInfo` throws for a uid with no passwd
 * entry, which is the normal state of a container.
 */
function pasteableUser(os: OsInfo): string {
  const named = os.env.USER ?? os.env.LOGNAME ?? safeUserInfoName();
  return named && SHELL_SAFE_USER.test(named) ? named : '$USER';
}

function safeUserInfoName(): string | undefined {
  try {
    return nodeOs.userInfo().username;
  } catch {
    return undefined;
  }
}
