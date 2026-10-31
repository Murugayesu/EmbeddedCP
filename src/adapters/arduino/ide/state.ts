/**
 * What Arduino IDE 2.x remembers on disk, read without starting it.
 *
 * The IDE (an Eclipse Theia application) keeps its user-level state in
 * `~/.arduinoIDE`. Three files there answer questions this server cannot ask
 * the IDE directly:
 *
 *   - `recentworkspace.json` lists recently opened sketch folders as file URIs,
 *     most recent first. It is history, not the set of open windows.
 *   - `recent-sketches.json` maps sketch URIs to when each was last opened.
 *   - `settings.json` holds the user's preferences, including `files.autoSave`,
 *     which decides whether a human's edits reach the disk while they type.
 *
 * Board and port selection is deliberately not read: the IDE keeps it only in
 * Electron local storage (a leveldb), whose layout is private and changes
 * between releases. Board and port come from detection or `sketch.yaml`.
 *
 * Every reader here degrades to "unknown" rather than throwing: the files are
 * the IDE's, not ours, and a missing or half-written one is normal.
 *
 * File layouts were read from Arduino IDE 2.3.10 on Windows 11; see
 * test/fixtures/arduino-ide/2.3.10/win32. On a Mac, `~/.arduinoIDE` was seen to hold
 * `recentworkspace.json` and `settings.json` (listed, not read); `recent-sketches.json`
 * was absent there. The Linux location is the same relative to the home directory
 * per Theia's default config dir [R]. Paths compare
 * case-sensitively only on Linux, matching the default filesystems.
 */

import fs from 'node:fs/promises';
import type { OsInfo } from '../../../core/os/platform.js';

/** Where the IDE keeps per-user state: `%USERPROFILE%\.arduinoIDE`, `~/.arduinoIDE`. */
export function ideConfigDir(os: OsInfo): string {
  return os.path.join(os.homeDir, '.arduinoIDE');
}

/**
 * Converts a `file:` URI as the IDE writes it into a native path, or undefined.
 *
 * The IDE writes `file:///c%3A/Users/Jane%20Doe/...`: the drive colon is
 * percent-encoded and the letter is lower case. Decoding is done one segment at
 * a time so that an encoded separator (`%2F`, `%5C`) cannot invent a directory
 * boundary that was not in the URI; such an entry is rejected instead.
 */
export function fileUriToPath(uri: string, os: OsInfo): string | undefined {
  const match = /^file:\/\/([^/]*)(\/.*)?$/i.exec(uri.trim());
  if (!match) return undefined;
  const host = match[1] ?? '';
  const rawPath = match[2] ?? '/';

  const segments: string[] = [];
  for (const raw of rawPath.split('/').slice(1)) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      return undefined;
    }
    if (decoded.includes('/') || decoded.includes('\\') || decoded.includes('\0')) {
      return undefined;
    }
    segments.push(decoded);
  }
  while (segments.length > 1 && segments[segments.length - 1] === '') segments.pop();

  if (os.platform === 'win32') {
    const decodedHost = safeDecode(host);
    if (decodedHost && decodedHost.toLowerCase() !== 'localhost') {
      // file://server/share/dir is the UNC path \\server\share\dir.
      return `\\\\${decodedHost}\\${segments.join('\\')}`;
    }
    const [drive, ...rest] = segments;
    if (!drive || !/^[A-Za-z]:$/.test(drive)) return undefined;
    return `${drive.toUpperCase()}\\${rest.join('\\')}`;
  }

  if (host && host.toLowerCase() !== 'localhost') return undefined;
  return `/${segments.join('/')}`;
}

function safeDecode(text: string): string | undefined {
  try {
    return decodeURIComponent(text);
  } catch {
    return undefined;
  }
}

export interface RecentSketch {
  path: string;
  /** Epoch milliseconds, from `recent-sketches.json` when it has the entry. */
  lastOpenedAt?: number;
}

/**
 * Most recently opened sketch folders, newest first.
 *
 * Entries that do not decode to a path are dropped rather than guessed at.
 */
export async function readRecentSketches(os: OsInfo): Promise<RecentSketch[]> {
  const dir = ideConfigDir(os);
  const roots = parseRecentWorkspace(await readText(os.path.join(dir, 'recentworkspace.json')));
  const opened = parseRecentSketchTimes(
    await readText(os.path.join(dir, 'recent-sketches.json')),
    os,
  );

  const seen = new Set<string>();
  const out: RecentSketch[] = [];
  for (const uri of roots) {
    const p = fileUriToPath(uri, os);
    if (!p) continue;
    const key = os.platform === 'linux' ? p : p.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const at = opened.get(key);
    out.push(at === undefined ? { path: p } : { path: p, lastOpenedAt: at });
  }
  return out;
}

/** The `recentRoots` URIs, in file order. */
export function parseRecentWorkspace(text: string | undefined): string[] {
  const parsed = parseJsonLoose(text);
  if (!isRecord(parsed) || !Array.isArray(parsed.recentRoots)) return [];
  return parsed.recentRoots.filter((r): r is string => typeof r === 'string');
}

/** Keyed by path, lower-cased where the filesystem ignores case. */
export function parseRecentSketchTimes(text: string | undefined, os: OsInfo): Map<string, number> {
  const out = new Map<string, number>();
  const parsed = parseJsonLoose(text);
  if (!isRecord(parsed)) return out;
  for (const [uri, value] of Object.entries(parsed)) {
    if (typeof value !== 'number' || !Number.isFinite(value)) continue;
    const p = fileUriToPath(uri, os);
    if (!p) continue;
    out.set(os.platform === 'linux' ? p : p.toLowerCase(), Math.round(value));
  }
  return out;
}

export type AutoSaveMode = 'off' | 'afterDelay' | 'onFocusChange' | 'onWindowChange';

export interface IdeSettings {
  autoSave: AutoSaveMode | string;
  /** Milliseconds; only meaningful for `afterDelay`. */
  autoSaveDelayMs: number;
  /** Whether the values came from settings.json or are the IDE's defaults. */
  source: 'settings' | 'default';
}

/**
 * Arduino IDE 2.x ships with auto save on ("Auto save" is ticked in a fresh
 * install's Preferences) and Theia's delay of 1000 ms. Both defaults are taken
 * from the IDE's behaviour and Theia's preference schema, not re-verified [R].
 */
const DEFAULT_AUTOSAVE: AutoSaveMode = 'afterDelay';
const DEFAULT_AUTOSAVE_DELAY_MS = 1000;

export async function readIdeSettings(os: OsInfo): Promise<IdeSettings> {
  return parseIdeSettings(await readText(os.path.join(ideConfigDir(os), 'settings.json')));
}

export function parseIdeSettings(text: string | undefined): IdeSettings {
  const parsed = parseJsonLoose(text);
  const settings = isRecord(parsed) ? parsed : {};
  const mode = settings['files.autoSave'];
  const delay = settings['files.autoSaveDelay'];
  const hasMode = typeof mode === 'string';
  return {
    autoSave: hasMode ? mode : DEFAULT_AUTOSAVE,
    autoSaveDelayMs:
      typeof delay === 'number' && Number.isFinite(delay) && delay >= 0
        ? delay
        : DEFAULT_AUTOSAVE_DELAY_MS,
    source: hasMode ? 'settings' : 'default',
  };
}

/**
 * JSON with the comments and trailing commas Theia tolerates in its settings
 * file. Strings are skipped over so a `//` inside a URL survives.
 */
export function parseJsonLoose(text: string | undefined): unknown {
  if (text === undefined) return undefined;
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  try {
    return JSON.parse(source);
  } catch {
    // fall through to the tolerant path
  }
  let out = '';
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === '"') {
      let j = i + 1;
      while (j < source.length && source[j] !== '"') j += source[j] === '\\' ? 2 : 1;
      out += source.slice(i, j + 1);
      i = j + 1;
    } else if (ch === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') i++;
    } else if (ch === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      i = end === -1 ? source.length : end + 2;
    } else {
      out += ch;
      i++;
    }
  }
  try {
    return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
  } catch {
    return undefined;
  }
}

async function readText(file: string): Promise<string | undefined> {
  try {
    return await fs.readFile(file, 'utf8');
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
