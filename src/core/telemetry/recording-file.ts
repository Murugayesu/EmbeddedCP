/**
 * The on-disk side of a recording: names, rows, the reserved header and the
 * exclusive create.
 *
 * Every file is created through `createInsideRoots`, which proves on the open
 * handle that it is inside the project roots. After that the recorder writes
 * only through the handle and never opens, renames or reads the path again, so
 * a path swapped in mid-run cannot redirect a write or put foreign content into
 * a report. That rules out rewriting the header through a temp file, so the
 * header is a fixed-size block that is overwritten in place as names appear.
 */

import path from 'node:path';
import { EmbeddedError } from '../errors.js';
import type { CreatedFile } from '../paths.js';
import { createInsideRoots } from '../paths.js';
import { channelLabel, headerCell } from './csv.js';

const MAX_STEM_CHARS = 40;
const MAX_NAME_TRIES = 20;

/**
 * Room for MAX_CHANNELS names of MAX_NAME_CHARS each, with units, and a margin.
 * Fixed so that updating a name never moves a data row.
 */
export const HEADER_BYTES = 8192;

/** No colons: they are invalid in a Windows file name. */
export function recordingStamp(ms: number): string {
  return new Date(ms)
    .toISOString()
    .replaceAll(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z');
}

/** A label comes from a model and a session id from us, so both are reduced to a safe subset. */
export function safeFileStem(raw: string | undefined, fallback: string): string {
  const reduce = (text: string) => text.replaceAll(/[^A-Za-z0-9_-]/g, '_').slice(0, MAX_STEM_CHARS);
  const primary = reduce(raw ?? '');
  // A label of only punctuation reduces to underscores, which says nothing about the session.
  if (primary.replaceAll('_', '').length > 0) return primary;
  const secondary = reduce(fallback);
  return secondary.length > 0 ? secondary : 'session';
}

export interface UniqueFile extends CreatedFile {
  /** The name without extension, including any collision suffix, so a sibling can share it. */
  stem: string;
}

/**
 * `createInsideRoots` reports an existing file as INVALID_ARGUMENT carrying the
 * path, so a collision is told apart by that path rather than by message text.
 */
function isTaken(err: unknown, fileName: string): boolean {
  if (!(err instanceof EmbeddedError) || err.code !== 'INVALID_ARGUMENT') return false;
  const taken = err.details?.path;
  return typeof taken === 'string' && path.basename(taken) === fileName;
}

export async function createUnique(
  dir: string,
  stem: string,
  ext: string,
  roots: readonly string[],
): Promise<UniqueFile> {
  for (let attempt = 1; attempt <= MAX_NAME_TRIES; attempt++) {
    const name = attempt === 1 ? stem : `${stem}-${attempt}`;
    try {
      const created = await createInsideRoots(path.join(dir, `${name}${ext}`), roots, {
        label: 'recording file',
      });
      return { ...created, stem: name };
    } catch (err) {
      if (!isTaken(err, `${name}${ext}`)) throw err;
    }
  }
  throw new EmbeddedError(
    'INVALID_ARGUMENT',
    `Every name like \`${stem}${ext}\` is already taken.`,
    {
      remediation: ['Choose a different recordTo folder, or move the old recordings out of it.'],
      details: { dir, stem },
    },
  );
}

/**
 * The padding is a final empty header cell, after a comma, so no real channel
 * name carries trailing spaces and `df['name']` keeps working. Data rows do not
 * have that cell.
 *
 * Names that do not fit are left out rather than giving up on the header: columns
 * are positional, so the leading names stay right, and with no header at all the
 * file would begin with a hole of NUL bytes. `named` says how many fitted.
 */
export function reservedHeader(
  channels: readonly string[],
  units?: Record<string, string>,
): { text: string; named: number } {
  let body = `${['t_ms', 'text'].map(headerCell).join(',')},`;
  let named = 0;
  for (const channel of channels) {
    const next = `${body}${headerCell(channelLabel(channel, units))},`;
    if (Buffer.byteLength(next) + 1 > HEADER_BYTES) break;
    body = next;
    named += 1;
  }
  return { text: `${body}${' '.repeat(HEADER_BYTES - Buffer.byteLength(body) - 1)}\n`, named };
}

/** A missing or null reading is an empty cell, and a number is written plain. */
export function sampleRow(
  t: number,
  channels: readonly string[],
  values: Record<string, number | null>,
): string {
  const cells = channels.map((channel) => {
    const value = Object.hasOwn(values, channel) ? values[channel] : undefined;
    return typeof value === 'number' && Number.isFinite(value) ? String(value) : '';
  });
  return `${[String(t), '', ...cells].join(',')}\n`;
}

export function lineRow(t: number, text: string): string {
  return `${t},${headerCell(text)}\n`;
}
