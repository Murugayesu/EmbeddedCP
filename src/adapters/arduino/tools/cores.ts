/**
 * Cores: which board platforms are installed, and installing a missing one.
 *
 * A core install downloads a compiler toolchain and can take minutes and
 * hundreds of megabytes, so it is a `local` destructive operation that the user
 * has to confirm rather than something a model does on a hunch.
 *
 * Most cores outside `arduino:*` need a Board Manager URL, and a new URL needs
 * `core update-index` before the core can be found. That is one step from the
 * caller's side, so `arduino_install_core` does both: the index for a well-known
 * packager comes from `board-manager.ts`, and any other is passed as
 * `additionalUrls`. The index refresh is best-effort. A flaky mirror should not
 * block a core whose index is already cached; its failure is only reported when
 * the install then cannot find the core.
 */

import { z } from 'zod';
import { EmbeddedError } from '../../../core/errors.js';
import type { ToolRegistrar } from '../../../mcp/registrar.js';
import { assertAdditionalUrls, KNOWN_PACKAGERS_TEXT, knownIndexUrl } from '../board-manager.js';
import type { PlatformSummary } from '../wire.js';
import type { ArduinoToolDeps } from './deps.js';
import { additionalUrlsField, callOptions } from './deps.js';

const LIST_TIMEOUT_MS = 60_000;
/** An index refresh took 15 s for six URLs; a slow link needs more, not minutes. */
const INDEX_TIMEOUT_MS = 180_000;
/** esp32:esp32 3.3.12 took 568 s on a home connection; it unpacks several gigabytes. */
const INSTALL_TIMEOUT_MS = 900_000;
const MAX_INSTALL_TIMEOUT_MS = 3_600_000;
const MAX_BOARDS_PER_CORE = 8;

/** `packager:arch`, optionally pinned with `@version`. */
const CORE_SPEC = /^[A-Za-z0-9_.-]+:[A-Za-z0-9_.-]+(?:@[A-Za-z0-9_.+-]+)?$/;

/** Recorded on 1.5.1: `Invalid argument passed: Platform 'x:y' not found`, exit 7. */
const PLATFORM_NOT_FOUND = /Platform '[^']+' not found/;

interface CoreListData {
  cores: PlatformSummary[];
  updatable: string[];
}

interface CoreInstallData {
  core: string;
  installed: boolean;
  durationMs: number;
  output: string;
  /** Whether `core update-index` ran first, and succeeded. */
  indexUpdated: boolean;
  /** Why the index refresh failed, when the install went ahead regardless. */
  indexWarning?: string;
  /** The URLs arduino-cli was given, when any were needed. */
  additionalUrls?: string[];
}

export function registerCoreTools(reg: ToolRegistrar, deps: ArduinoToolDeps): void {
  reg.tool({
    name: 'arduino_list_cores',
    title: 'List installed Arduino cores',
    output: z.object({
      cores: z.array(
        z.object({
          id: z.string(),
          installedVersion: z.string().optional(),
          latestVersion: z.string().optional(),
          maintainer: z.string().optional(),
          name: z.string().optional(),
          boards: z.array(z.string()),
        }),
      ),
      updatable: z.array(z.string()),
    }),
    description:
      'Lists the board platforms installed on this machine, the version of each and whether a ' +
      'newer one exists. A board can only be built for once its core is installed.',
    input: z.object({
      all: z
        .boolean()
        .optional()
        .describe('Include every core in the index, not only the installed ones.'),
      updatable: z.boolean().optional().describe('List only cores with a newer version available.'),
      additionalUrls: additionalUrlsField,
    }),
    summarize: (data: CoreListData) => summarizeCores(data),
    handler: async (args, tool): Promise<CoreListData> => {
      const explicit = assertAdditionalUrls(args.additionalUrls ?? []);
      const { cli, indexes } = await deps.runtime.require();
      const cores = await cli.coreList(
        {
          ...(args.all ? { all: true } : {}),
          ...(args.updatable ? { updatable: true } : {}),
          additionalUrls: indexes.forCall({ explicit }),
        },
        callOptions(tool, LIST_TIMEOUT_MS),
      );
      const trimmed = cores.map((core) => ({
        ...core,
        boards: core.boards.slice(0, MAX_BOARDS_PER_CORE),
      }));
      const updatable = cores
        .filter(
          (c) => c.installedVersion && c.latestVersion && c.installedVersion !== c.latestVersion,
        )
        .map((c) => c.id);
      return { cores: trimmed, updatable };
    },
  });

  reg.tool({
    name: 'arduino_install_core',
    title: 'Install an Arduino core',
    description:
      'Installs a board platform with arduino-cli, refreshing its Board Manager index first. ' +
      'This downloads a compiler toolchain and can take many minutes and gigabytes of disk. ' +
      `The index URL is built in for these packagers: ${KNOWN_PACKAGERS_TEXT}. Any other ` +
      'third-party core needs its URL in additionalUrls.',
    input: z.object({
      core: z
        .string()
        .min(1)
        .describe('Core identifier as packager:arch, optionally @version, e.g. esp32:esp32@3.0.5.'),
      additionalUrls: additionalUrlsField,
      updateIndex: z
        .boolean()
        .optional()
        .describe(
          'Refresh the Board Manager index first. Default: yes whenever the core needs a URL.',
        ),
      noOverwrite: z
        .boolean()
        .optional()
        .describe('Fail instead of replacing a core that is already installed.'),
      timeoutMs: z
        .number()
        .int()
        .min(10_000)
        .max(MAX_INSTALL_TIMEOUT_MS)
        .optional()
        .describe('Raise this on a slow connection; large cores download over a gigabyte.'),
    }),
    destructive: 'local',
    output: z.object({
      core: z.string(),
      installed: z.boolean(),
      durationMs: z.number(),
      output: z.string(),
      indexUpdated: z.boolean(),
      indexWarning: z.string().optional(),
      additionalUrls: z.array(z.string()).optional(),
    }),
    summarize: (data: CoreInstallData) => summarizeInstall(data),
    handler: async (args, tool): Promise<CoreInstallData> => {
      assertCoreSpec(args.core);
      const explicit = assertAdditionalUrls(args.additionalUrls ?? []);
      const { cli, indexes } = await deps.runtime.require();
      const request = { explicit, target: args.core };
      const urls = indexes.forCall(request);
      const started = Date.now();

      let indexUpdated = false;
      let indexWarning: string | undefined;
      if (args.updateIndex ?? indexes.requested(request).length > 0) {
        try {
          await cli.coreUpdateIndex({
            ...callOptions(tool, INDEX_TIMEOUT_MS),
            additionalUrls: urls,
          });
          indexUpdated = true;
        } catch (err) {
          if (!(err instanceof EmbeddedError) || err.code !== 'TOOL_FAILED') throw err;
          indexWarning = err.message;
        }
      }

      let result: Awaited<ReturnType<typeof cli.coreInstall>>;
      try {
        result = await cli.coreInstall(args.core, {
          ...callOptions(tool, args.timeoutMs ?? INSTALL_TIMEOUT_MS),
          ...(args.noOverwrite ? { noOverwrite: true } : {}),
          additionalUrls: urls,
        });
      } catch (err) {
        throw coreNotFound(err, args.core, urls, indexWarning);
      }

      // Kept so a core installed from a custom URL stays visible to later calls.
      indexes.remember(indexes.requested(request));
      return {
        core: args.core,
        installed: true,
        durationMs: Date.now() - started,
        // Recorded on 1.5.1: a successful `core install --json` prints nothing
        // at all, on either stream, so this is normally empty.
        output: tail(`${result.stdout}\n${result.stderr}`, 2000),
        indexUpdated,
        ...(indexWarning ? { indexWarning } : {}),
        ...(urls.length > 0 ? { additionalUrls: urls } : {}),
      };
    },
  });
}

/** The CLI's message names the core but not what to do about a missing index. */
function coreNotFound(
  err: unknown,
  core: string,
  urls: string[],
  indexWarning: string | undefined,
): unknown {
  if (!(err instanceof EmbeddedError) || !PLATFORM_NOT_FOUND.test(err.message)) return err;
  const known = knownIndexUrl(core);
  return new EmbeddedError(
    'INVALID_ARGUMENT',
    `The core ${core} is not in any Board Manager index arduino-cli can see.` +
      (indexWarning ? ` Refreshing the indexes also failed: ${indexWarning}` : ''),
    {
      remediation: [
        known
          ? `${core} comes from ${known}. Check this machine can reach it, and that the core id is spelled exactly as the index writes it.`
          : 'A third-party core needs its index URL: pass the URL from the vendor as additionalUrls.',
        'Run arduino_list_cores with all: true to see the identifiers in the index, and ' +
          'arduino_search_boards with includeNotInstalled: true to find a core by board name.',
      ],
      ...(err.stderrTail ? { stderrTail: err.stderrTail } : {}),
      details: { core, additionalUrls: urls, ...(err.details ?? {}) },
    },
  );
}

function assertCoreSpec(spec: string): void {
  if (CORE_SPEC.test(spec)) return;
  throw new EmbeddedError('INVALID_ARGUMENT', `\`${spec}\` is not a core identifier.`, {
    hint: 'A core is written packager:arch, for example arduino:avr or esp32:esp32.',
    remediation: [
      'Run arduino_list_cores with all: true to see the identifiers in the index.',
      'Pin a version by appending @version, e.g. esp32:esp32@3.0.5.',
    ],
    details: { core: spec },
  });
}

function summarizeInstall(data: CoreInstallData): string {
  const lines = [
    data.installed
      ? `Installed ${data.core} in ${Math.round(data.durationMs / 1000)}s.`
      : `Installing ${data.core} did not complete.`,
  ];
  if (data.indexWarning) {
    lines.push(`The Board Manager index could not be refreshed: ${data.indexWarning}`);
  }
  return lines.join('\n');
}

function summarizeCores(data: CoreListData): string {
  if (data.cores.length === 0) {
    return [
      'No Arduino cores are installed, so no board can be built for yet.',
      'Install one with arduino_install_core, e.g. core: "arduino:avr" for Uno and Nano.',
    ].join('\n');
  }
  const lines = data.cores.map((c) => {
    const version = c.installedVersion ?? 'not installed';
    const update =
      c.latestVersion && c.installedVersion && c.latestVersion !== c.installedVersion
        ? ` (${c.latestVersion} available)`
        : '';
    return `- ${c.id} ${version}${update} — ${c.name ?? 'unnamed platform'}`;
  });
  return [`${data.cores.length} core(s):`, ...lines].join('\n');
}

function tail(text: string, limit: number): string {
  const trimmed = text.trim();
  return trimmed.length <= limit ? trimmed : `...${trimmed.slice(trimmed.length - limit)}`;
}
