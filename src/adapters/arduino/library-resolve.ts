/**
 * Deciding which library provides a header a build could not find.
 *
 * The index does not answer this directly. `provides_includes` is optional and
 * written by each library's author, and read against the real index it misleads:
 * the official Servo library declares nothing, while four others declare Servo.h,
 * and the only library declaring ArduinoJson.h is an MQTT wrapper that depends on
 * it. Trusting it first would install a stranger's library for one of the most
 * common headers there are. There are no download counts in the index either.
 *
 * So a library named after the header comes first, official ones ahead of the
 * rest, and only then one that merely declares it. Anything weaker is offered as a
 * suggestion and never installed: this choice puts someone's code into every later
 * build, so when the evidence does not single out one library, a person decides.
 */

import type { LibraryCandidate } from './wire.js';

const MAX_CANDIDATES = 5;

/** Better evidence has a lower number. Equal numbers cannot be told apart. */
const RANK = {
  namedOfficial: 0,
  named: 1,
  declaredOfficial: 2,
  declared: 3,
  related: 4,
} as const;

const WHY: Record<number, string> = {
  [RANK.namedOfficial]: 'official library named after the header',
  [RANK.named]: 'named after the header',
  [RANK.declaredOfficial]: 'official library that declares the header',
  [RANK.declared]: 'declares the header',
  [RANK.related]: 'its name is similar; it does not declare the header',
};

export interface ResolvedCandidate {
  name: string;
  version?: string;
  author?: string;
  why: string;
  official: boolean;
  installed: boolean;
  /** Installed with it, unasked, so the person approving has to be able to see them. */
  dependencies?: string[];
}

export type HeaderStatus = 'resolved' | 'ambiguous' | 'unresolved' | 'already_installed';

export interface HeaderPlan {
  header: string;
  status: HeaderStatus;
  candidates: ResolvedCandidate[];
  /** The exact name@version to install. Set only when the evidence singles one out. */
  install?: string;
  /** What to ask a person, whenever this header cannot be settled here. */
  question?: string;
  /** Libraries that fit the header but do not support this board. */
  unsupported?: string[];
}

const comparable = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

function baseName(header: string): string {
  return header.split('/').at(-1) ?? header;
}

function stemOf(header: string): string {
  return baseName(header).replace(/\.[^.]*$/, '');
}

/**
 * The two index searches that find candidates, as single query strings.
 *
 * A plain search also matches descriptions, so `Servo.h` returns over 170 entries.
 * The name search is split into words because a library is often named with spaces
 * where its header has underscores: `LiquidCrystal_I2C.h` is `LiquidCrystal I2C`.
 */
export function searchQueries(header: string): string[] {
  const words = stemOf(header)
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
  const queries = [`provides:${baseName(header)}`];
  if (words.length > 0) queries.push(words.map((word) => `name:${word}`).join(' '));
  return queries;
}

/** The architecture an FQBN builds for: `arduino:avr:uno` is `avr`. */
export function architectureOf(fqbn: string): string {
  return (fqbn.split(':')[1] ?? '').toLowerCase();
}

function supports(candidate: LibraryCandidate, architecture: string): boolean {
  const supported = candidate.architectures.map((a) => a.toLowerCase());
  // Both spellings of "any" are in the index, and an entry with none has not said.
  return (
    supported.length === 0 ||
    supported.includes('*') ||
    supported.includes('all') ||
    supported.includes(architecture)
  );
}

function rankOf(candidate: LibraryCandidate, header: string): number {
  const official = candidate.types.includes('Arduino');
  if (comparable(candidate.name) === comparable(stemOf(header))) {
    return official ? RANK.namedOfficial : RANK.named;
  }
  if (candidate.providesIncludes.includes(baseName(header))) {
    return official ? RANK.declaredOfficial : RANK.declared;
  }
  return RANK.related;
}

/** Only five suggestions are shown, and a name that opens with the header's is the likelier. */
function startsLike(candidate: LibraryCandidate, header: string): number {
  return comparable(candidate.name).startsWith(comparable(stemOf(header))) ? 1 : 0;
}

function unique(hits: readonly LibraryCandidate[]): LibraryCandidate[] {
  return [...new Map(hits.map((hit) => [hit.name, hit])).values()];
}

function listed(candidates: readonly ResolvedCandidate[]): string {
  return candidates.map((c) => c.name).join(', ');
}

/**
 * A header whose search failed. It is never decided from whichever search worked:
 * without the name search, a library that only declares the header would look like
 * the best answer, which is the mistake the ranking exists to avoid.
 */
export function searchFailedPlan(header: string, reason: string): HeaderPlan {
  return {
    header,
    status: 'unresolved',
    candidates: [],
    question: `The library index could not be searched for ${header} (${reason}). Which library is the sketch expecting?`,
  };
}

export function planHeader(
  header: string,
  architecture: string,
  hits: readonly LibraryCandidate[],
  installed: ReadonlySet<string>,
): HeaderPlan {
  const all = unique(hits);
  const usable = all.filter((hit) => supports(hit, architecture));
  const unsupported = all
    .filter((hit) => !usable.includes(hit) && rankOf(hit, header) < RANK.related)
    .map((hit) => hit.name)
    .slice(0, MAX_CANDIDATES);

  const ranked = usable
    .map((hit) => ({ hit, rank: rankOf(hit, header) }))
    .sort(
      (a, b) =>
        a.rank - b.rank ||
        startsLike(b.hit, header) - startsLike(a.hit, header) ||
        a.hit.name.localeCompare(b.hit.name),
    );
  const candidates = ranked.slice(0, MAX_CANDIDATES).map(({ hit, rank }) => {
    const candidate: ResolvedCandidate = {
      name: hit.name,
      why: WHY[rank] ?? '',
      official: hit.types.includes('Arduino'),
      installed: installed.has(hit.name),
    };
    if (hit.version !== undefined) candidate.version = hit.version;
    if (hit.author !== undefined) candidate.author = hit.author;
    if (hit.dependencies.length > 0) candidate.dependencies = hit.dependencies;
    return candidate;
  });

  const plan = (status: HeaderStatus, question?: string): HeaderPlan => ({
    header,
    status,
    candidates,
    ...(question ? { question } : {}),
    ...(unsupported.length > 0 ? { unsupported } : {}),
  });

  const best = ranked[0];
  const top = candidates[0];
  if (!best || !top) {
    return plan(
      'unresolved',
      unsupported.length > 0
        ? `Only libraries for other boards provide ${header} (${unsupported.join(', ')}). Which library should this board use?`
        : `No library in the index matches ${header}. Which library is the sketch expecting?`,
    );
  }
  if (best.rank === RANK.related) {
    return plan(
      'unresolved',
      `No library is named after ${header} or declares it. Is one of these what the sketch expects: ${listed(candidates)}?`,
    );
  }
  const tied = ranked.filter((entry) => entry.rank === best.rank);
  if (tied.length > 1) {
    const names = tied.map((entry) => entry.hit.name).join(', ');
    return plan('ambiguous', `Several libraries fit ${header} equally well: ${names}. Which one?`);
  }
  if (top.installed) {
    return plan(
      'already_installed',
      `${top.name} is already installed, yet the build cannot find ${header}. Does it support this board, and is the header spelled as the library spells it?`,
    );
  }
  const spec = top.version === undefined ? top.name : `${top.name}@${top.version}`;
  return { ...plan('resolved'), install: spec };
}
