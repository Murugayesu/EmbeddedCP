/**
 * Platform facts the rest of the server branches on.
 *
 * Kept behind an injectable `OsInfo` value rather than reading `process.platform`
 * directly, so path-building and PATH-scanning logic can be unit-tested for
 * Windows from a macOS machine and vice versa.
 */

import os from 'node:os';
import path from 'node:path';

export type PlatformId = 'darwin' | 'win32' | 'linux';

export interface OsInfo {
  platform: PlatformId;
  arch: string;
  homeDir: string;
  tmpDir: string;
  /** Path helpers matching `platform`, not necessarily the host. */
  path: path.PlatformPath;
  /** PATH entry separator: ';' on Windows, ':' elsewhere. */
  delimiter: string;
  /** Executable extensions to try when scanning PATH. Empty string means "as given". */
  pathExt: string[];
  env: NodeJS.ProcessEnv;
}

export function currentOsInfo(env: NodeJS.ProcessEnv = process.env): OsInfo {
  const platform = normalizePlatform(process.platform);
  return buildOsInfo(platform, {
    arch: process.arch,
    homeDir: os.homedir(),
    tmpDir: os.tmpdir(),
    env,
  });
}

export interface OsInfoOverrides {
  arch?: string;
  homeDir?: string;
  tmpDir?: string;
  env?: NodeJS.ProcessEnv;
}

/** Builds an OsInfo for an arbitrary platform. Used by tests and by doctor output. */
export function buildOsInfo(platform: PlatformId, overrides: OsInfoOverrides = {}): OsInfo {
  const isWin = platform === 'win32';
  const p = isWin ? path.win32 : path.posix;
  const env = overrides.env ?? {};
  return {
    platform,
    arch: overrides.arch ?? process.arch,
    homeDir: overrides.homeDir ?? (isWin ? 'C:\\Users\\user' : '/home/user'),
    tmpDir: overrides.tmpDir ?? (isWin ? 'C:\\Windows\\Temp' : '/tmp'),
    path: p,
    delimiter: isWin ? ';' : ':',
    pathExt: isWin ? parsePathExt(env.PATHEXT) : [''],
    env,
  };
}

function normalizePlatform(platform: NodeJS.Platform): PlatformId {
  if (platform === 'win32' || platform === 'darwin') return platform;
  return 'linux';
}

/** PATHEXT drives which extensions a bare command name may resolve to on Windows. */
export function parsePathExt(raw: string | undefined): string[] {
  const fallback = ['.COM', '.EXE', '.BAT', '.CMD'];
  const list = (raw ?? '')
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  const exts = list.length > 0 ? list : fallback;
  // An exact name (already carrying its extension) must be tried first.
  return ['', ...exts.map((e) => (e.startsWith('.') ? e : `.${e}`))];
}

export function isWindows(os: OsInfo): boolean {
  return os.platform === 'win32';
}

/** Scripts Windows cannot spawn directly: they must go through cmd.exe. */
export function isBatchScript(file: string): boolean {
  const lower = file.toLowerCase();
  return lower.endsWith('.bat') || lower.endsWith('.cmd');
}

/** Per-user config directory for this server. */
export function configDir(os: OsInfo): string {
  if (os.platform === 'win32') {
    const appData = os.env.APPDATA ?? os.path.join(os.homeDir, 'AppData', 'Roaming');
    return os.path.join(appData, 'embedded-mcp');
  }
  if (os.platform === 'darwin') {
    return os.path.join(os.homeDir, '.config', 'embedded-mcp');
  }
  const xdg = os.env.XDG_CONFIG_HOME;
  return xdg
    ? os.path.join(xdg, 'embedded-mcp')
    : os.path.join(os.homeDir, '.config', 'embedded-mcp');
}

/** Per-user cache directory (discovery results, captured toolchain environments). */
export function cacheDir(os: OsInfo): string {
  if (os.platform === 'win32') {
    const local = os.env.LOCALAPPDATA ?? os.path.join(os.homeDir, 'AppData', 'Local');
    return os.path.join(local, 'embedded-mcp', 'cache');
  }
  if (os.platform === 'darwin') {
    return os.path.join(os.homeDir, 'Library', 'Caches', 'embedded-mcp');
  }
  const xdg = os.env.XDG_CACHE_HOME;
  return xdg
    ? os.path.join(xdg, 'embedded-mcp')
    : os.path.join(os.homeDir, '.cache', 'embedded-mcp');
}

/**
 * Directory holding cross-process port lock files.
 *
 * Every process must arrive at the same directory or the locks exclude nothing,
 * so macOS and Linux use `/tmp` by name rather than trust `TMPDIR`. It differs
 * between two hosts on one machine: pam_tmpdir sets it per user on Linux, a host
 * can set its own, and the MCP client's stdio transport passes on only a short
 * allowlist that leaves it out. On a Mac that puts a server started that way in
 * `/tmp` and one that inherited a shell's environment in `/var/folders`. A process
 * with a private `/tmp`, such as a strict snap or a systemd `PrivateTmp` unit,
 * still cannot see other processes' locks; only `EMBEDDED_MCP_LOCK_DIR` can bridge
 * that.
 */
export function lockDir(os: OsInfo): string {
  if (os.env.EMBEDDED_MCP_LOCK_DIR) return os.env.EMBEDDED_MCP_LOCK_DIR;
  const base = os.platform === 'win32' ? os.tmpDir : '/tmp';
  return os.path.join(base, 'embedded-mcp', 'locks');
}
