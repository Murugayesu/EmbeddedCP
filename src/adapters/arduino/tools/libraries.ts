/**
 * Libraries: finding one that provides a missing header, and installing it.
 *
 * The search index carries thousands of entries and the CLI returns every
 * matching one, so results are capped here. The registrar would otherwise
 * truncate the payload mid-object, which costs the caller the whole result
 * rather than the tail of a list.
 */

import { z } from 'zod';
import { EmbeddedError } from '../../../core/errors.js';
import type { ToolContext, ToolRegistrar } from '../../../mcp/registrar.js';
import { assertFqbn } from '../chip/board.js';
import type { InstalledLibrary, LibrarySearchHit } from '../wire.js';
import type { ArduinoToolDeps } from './deps.js';
import { callOptions, truncationNote } from './deps.js';

const SEARCH_TIMEOUT_MS = 60_000;
const LIST_TIMEOUT_MS = 30_000;
const INSTALL_TIMEOUT_MS = 300_000;
const DEFAULT_LIMIT = 20;
/** How long one index search may take. */
export const LIBRARY_SEARCH_TIMEOUT_MS = SEARCH_TIMEOUT_MS;

/** A library name may contain spaces and dots; a version may be pinned with @. */
const LIBRARY_SPEC = /^[^\p{Cc}@]{1,180}(?:@[A-Za-z0-9_.+-]{1,40})?$/u;

interface LibSearchData {
  libraries: LibrarySearchHit[];
  total: number;
  query: string;
  note?: string;
}

interface LibListData {
  libraries: InstalledLibrary[];
  sketchbook?: string;
}

export interface LibInstallData {
  library: string;
  installed: boolean;
  output: string;
}

export function registerLibraryTools(reg: ToolRegistrar, deps: ArduinoToolDeps): void {
  reg.tool({
    name: 'arduino_lib_search',
    title: 'Search the Arduino library index',
    output: z.object({
      libraries: z.array(
        z.object({
          name: z.string(),
          latestVersion: z.string().optional(),
          author: z.string().optional(),
          sentence: z.string().optional(),
          architectures: z.array(z.string()),
          website: z.string().optional(),
        }),
      ),
      total: z.number(),
      query: z.string(),
      note: z.string().optional(),
    }),
    description:
      'Searches the Arduino library index by name or keyword. Use this to find the library that ' +
      'provides a header a compile reported as missing, then install it with arduino_lib_install.',
    input: z.object({
      query: z.string().min(1).describe('Library name or keyword, e.g. "servo" or "MFRC522".'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(50)
        .optional()
        .describe(`How many results to return. Defaults to ${DEFAULT_LIMIT}.`),
    }),
    summarize: (data: LibSearchData) => summarizeSearch(data),
    handler: async (args, tool): Promise<LibSearchData> => {
      const { cli } = await deps.runtime.require();
      const hits = await cli.libSearch(args.query, callOptions(tool, SEARCH_TIMEOUT_MS));
      const limit = args.limit ?? DEFAULT_LIMIT;
      // An exact name match is what the caller almost always wants, and the
      // index does not return it first.
      const ranked = [...hits].sort((a, b) => rank(a, args.query) - rank(b, args.query));
      const libraries = ranked.slice(0, limit);
      const note = truncationNote(libraries.length, hits.length, 'libraries');
      return { libraries, total: hits.length, query: args.query, ...(note ? { note } : {}) };
    },
  });

  reg.tool({
    name: 'arduino_lib_list',
    title: 'List installed Arduino libraries',
    output: z.object({
      libraries: z.array(
        z.object({
          name: z.string().optional(),
          version: z.string().optional(),
          location: z.string().optional(),
          installDir: z.string().optional(),
          sentence: z.string().optional(),
        }),
      ),
      sketchbook: z.string().optional(),
    }),
    description:
      'Lists the libraries installed in the sketchbook, with their versions and locations.',
    input: z.object({
      all: z
        .boolean()
        .optional()
        .describe('Include the libraries bundled with installed cores, not only user libraries.'),
      updatable: z.boolean().optional().describe('List only libraries with a newer version.'),
      fqbn: z
        .string()
        .optional()
        .describe('Restrict the listing to libraries usable by this board.'),
    }),
    summarize: (data: LibListData) => summarizeList(data),
    handler: async (args, tool): Promise<LibListData> => {
      const fqbn = args.fqbn ? assertFqbn(args.fqbn) : undefined;
      const { cli, directories } = await deps.runtime.require();
      const libraries = await cli.libList(
        {
          ...(args.all ? { all: true } : {}),
          ...(args.updatable ? { updatable: true } : {}),
          ...(fqbn ? { fqbn } : {}),
        },
        callOptions(tool, LIST_TIMEOUT_MS),
      );
      return {
        libraries,
        ...(directories.user ? { sketchbook: directories.user } : {}),
      };
    },
  });

  reg.tool({
    name: 'arduino_lib_install',
    title: 'Install an Arduino library',
    description:
      'Installs a library from the Arduino library index into the sketchbook. Dependencies are ' +
      'installed too unless noDeps is set.',
    input: z.object({
      library: z
        .string()
        .min(1)
        .describe('Exact library name from arduino_lib_search, optionally @version.'),
      noDeps: z.boolean().optional().describe('Do not install the library’s dependencies.'),
    }),
    destructive: 'local',
    output: z.object({ library: z.string(), installed: z.boolean(), output: z.string() }),
    summarize: (data: LibInstallData) =>
      data.installed
        ? `Installed ${data.library} into the sketchbook.`
        : `Installing ${data.library} did not complete.`,
    handler: async (args, tool): Promise<LibInstallData> =>
      installLibrary(deps, args.library, tool, args.noDeps === true),
  });
}

/** The one path to `lib install`: it takes an index name, so never a URL or a git repository. */
export async function installLibrary(
  deps: ArduinoToolDeps,
  library: string,
  tool: ToolContext,
  noDeps = false,
): Promise<LibInstallData> {
  assertLibrarySpec(library);
  const { cli } = await deps.runtime.require();
  const result = await cli.libInstall(library, {
    ...callOptions(tool, INSTALL_TIMEOUT_MS),
    ...(noDeps ? { noDeps: true } : {}),
  });
  return {
    library,
    installed: true,
    output: `${result.stdout}\n${result.stderr}`.trim().slice(0, 2000),
  };
}

/** Exact name first, then a prefix match, then everything else. */
function rank(hit: LibrarySearchHit, query: string): number {
  const name = hit.name.toLowerCase();
  const needle = query.toLowerCase();
  if (name === needle) return 0;
  if (name.startsWith(needle)) return 1;
  return 2;
}

function assertLibrarySpec(spec: string): void {
  if (LIBRARY_SPEC.test(spec) && !spec.startsWith('-')) return;
  throw new EmbeddedError('INVALID_ARGUMENT', `\`${spec}\` is not a library name.`, {
    remediation: [
      'Use the exact name arduino_lib_search reported, for example "Adafruit NeoPixel".',
      'Pin a version by appending @version, e.g. "Servo@1.2.1".',
    ],
    details: { library: spec },
  });
}

function summarizeSearch(data: LibSearchData): string {
  if (data.libraries.length === 0) {
    return [
      `No library in the index matched "${data.query}".`,
      'Try a shorter keyword, or the chip name for a sensor library.',
      'If the index looks stale, refresh it by running `arduino-cli update` in a terminal.',
    ].join('\n');
  }
  const lines = data.libraries.map((lib) =>
    `- ${lib.name} ${lib.latestVersion ?? ''} — ${lib.sentence ?? 'no description'}`.trim(),
  );
  return [`${data.total} librar(ies) matched "${data.query}":`, ...lines, data.note ?? '']
    .filter((line) => line.length > 0)
    .join('\n');
}

function summarizeList(data: LibListData): string {
  if (data.libraries.length === 0) {
    return [
      'No libraries are installed.',
      data.sketchbook ? `The sketchbook is ${data.sketchbook}.` : '',
      'Install one with arduino_lib_install after finding it with arduino_lib_search.',
    ]
      .filter((line) => line.length > 0)
      .join('\n');
  }
  const lines = data.libraries.map((lib) =>
    `- ${lib.name ?? 'unnamed'} ${lib.version ?? ''}`.trim(),
  );
  return [`${data.libraries.length} librar(ies) installed:`, ...lines].join('\n');
}
