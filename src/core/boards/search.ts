/**
 * Turning what a person typed into catalog entries.
 *
 * People write "bluepill", "Blue Pill" and "blue-pill" for one thing, so matching
 * runs on a compacted form with case and punctuation removed. Ranking has one job
 * above the others: an exact alias beats a prefix, so "pico" is the Pico and not
 * the Pico W, while "pico w" still reaches the Pico W.
 *
 * A USB id is treated differently from text, because the two carry different
 * certainty. A board's own id names the board. A bridge id names only a chip that
 * sits on many boards, so those matches rank last and say so.
 */

import { normalizeId } from '../serial/usb-ids.js';
import { BOARD_CATALOG } from './catalog.js';
import type { BoardEntry } from './types.js';

export type MatchKind = 'exact' | 'mcu' | 'family' | 'partial' | 'usb' | 'bridge';

export interface BoardMatch {
  board: BoardEntry;
  score: number;
  kind: MatchKind;
}

const SCORE_EXACT = 100;
const SCORE_USB = 90;
const SCORE_MCU = 70;
const SCORE_FAMILY = 65;
const SCORE_PREFIX = 60;
const SCORE_CONTAINS = 50;
const SCORE_TOKENS = 40;
const SCORE_BRIDGE = 30;

const compact = (text: string) => text.toLowerCase().replace(/[^a-z0-9+]/g, '');
const tokensOf = (text: string) =>
  text
    .toLowerCase()
    .split(/[^a-z0-9+.]+/)
    .filter(Boolean);

export interface UsbQuery {
  vid: string;
  pid?: string;
}

/** Reads the spellings USB ids come in: `2341:0043`, Windows' `VID_2341&PID_0043`, lsusb's. */
export function parseUsbQuery(text: string): UsbQuery | undefined {
  const trimmed = text.trim();
  const named = /\bvid[_ =:]*(?:0x)?([0-9a-f]{4})\b.*?\bpid[_ =:]*(?:0x)?([0-9a-f]{4})\b/i.exec(
    trimmed,
  );
  const bare = /^(?:0x)?([0-9a-f]{4})\s*[: ]\s*(?:0x)?([0-9a-f]{4})$/i.exec(trimmed);
  const vid = named?.[1] ?? bare?.[1];
  const pid = named?.[2] ?? bare?.[2];
  return vid && pid ? { vid: normalizeId(vid), pid: normalizeId(pid) } : undefined;
}

function scoreText(board: BoardEntry, query: string): { score: number; kind: MatchKind } {
  const q = compact(query);
  const names = [board.name, board.id, ...board.aliases].map(compact);
  if (names.includes(q)) return { score: SCORE_EXACT, kind: 'exact' };

  const mcu = compact(board.mcu);
  if (mcu === q) return { score: SCORE_MCU, kind: 'mcu' };
  if (compact(board.family) === q) return { score: SCORE_FAMILY, kind: 'family' };
  if (q.length >= 5 && mcu.startsWith(q)) return { score: SCORE_MCU - 1, kind: 'mcu' };

  if (names.some((n) => n.startsWith(q))) return { score: SCORE_PREFIX, kind: 'partial' };
  if (q.length >= 3 && names.some((n) => n.includes(q))) {
    return { score: SCORE_CONTAINS, kind: 'partial' };
  }

  const haystack = names.join(' ');
  const tokens = tokensOf(query).map(compact).filter(Boolean);
  if (tokens.length > 1 && tokens.every((t) => haystack.includes(t))) {
    return { score: SCORE_TOKENS, kind: 'partial' };
  }
  return { score: 0, kind: 'partial' };
}

function rank(matches: BoardMatch[]): BoardMatch[] {
  // Array.prototype.sort is stable, so ties stay in catalog order, which puts the
  // first-party board ahead of third-party ones built on the same chip.
  return matches.sort((a, b) => b.score - a.score);
}

export function findByText(
  query: string,
  catalog: readonly BoardEntry[] = BOARD_CATALOG,
): BoardMatch[] {
  const matches: BoardMatch[] = [];
  for (const board of catalog) {
    const { score, kind } = scoreText(board, query);
    if (score > 0) matches.push({ board, score, kind });
  }
  return rank(matches);
}

function usbKindFor(board: BoardEntry, usb: UsbQuery): MatchKind | undefined {
  const hit = (id: string) =>
    usb.pid ? id === `${usb.vid}:${usb.pid}` : id.startsWith(`${usb.vid}:`);
  if (board.usb?.some(hit)) return 'usb';
  if (board.bridges?.some(hit)) return 'bridge';
  return undefined;
}

export function findByUsb(
  usb: UsbQuery,
  catalog: readonly BoardEntry[] = BOARD_CATALOG,
): BoardMatch[] {
  const matches: BoardMatch[] = [];
  for (const board of catalog) {
    const kind = usbKindFor(board, usb);
    if (kind) matches.push({ board, kind, score: kind === 'usb' ? SCORE_USB : SCORE_BRIDGE });
  }
  return rank(matches);
}
