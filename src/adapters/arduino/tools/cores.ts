/**
 * Cores: which board platforms are installed, and installing a missing one.
 *
 * A core install downloads a compiler toolchain and can take minutes and
 * hundreds of megabytes, so it is a `local` destructive operation that the user
 * has to confirm rather than something a model does on a hunch.
 */

import { z } from 'zod';
import { EmbeddedError } from '../../../core/errors.js';
import type { ToolRegistrar } from '../../../mcp/registrar.js';
import type { PlatformSummary } from '../wire.js';
import type { ArduinoToolDeps } from './deps.js';
import { callOptions } from './deps.js';

const LIST_TIMEOUT_MS = 60_000;
/** A core install fetches a full gcc toolchain; ESP32's is over 200 MB. */
const INSTALL_TIMEOUT_MS = 900_000;
const MAX_BOARDS_PER_CORE = 8;

/** `packager:arch`, optionally pinned with `@version`. */
const CORE_SPEC = /^[A-Za-z0-9_.-]+:[A-Za-z0-9_.-]+(?:@[A-Za-z0-9_.+-]+)?$/;

interface CoreListData {
  cores: PlatformSummary[];
  updatable: string[];
}

interface CoreInstallData {
  core: string;
  installed: boolean;
  durationMs: number;
  output: string;
}

export function registerCoreTools(reg: ToolRegistrar, deps: ArduinoToolDeps): void {
  reg.tool({
    name: 'arduino_list_cores',
    title: 'List installed Arduino cores',
    description:
      'Lists the board platforms installed on this machine, the version of each and whether a ' +
      'newer one exists. A board can only be built for once its core is installed.',
    input: z.object({
      all: z
        .boolean()
        .optional()
        .describe('Include every core in the index, not only the installed ones.'),
      updatable: z.boolean().optional().describe('List only cores with a newer version available.'),
    }),
    summarize: (data: CoreListData) => summarizeCores(data),
    handler: async (args, tool): Promise<CoreListData> => {
      const { cli } = await deps.runtime.require();
      const cores = await cli.coreList(
        {
          ...(args.all ? { all: true } : {}),
          ...(args.updatable ? { updatable: true } : {}),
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
      'Installs a board platform with arduino-cli. This downloads a compiler toolchain and can ' +
      'take several minutes and hundreds of megabytes of disk.',
    input: z.object({
      core: z
        .string()
        .min(1)
        .describe('Core identifier as packager:arch, optionally @version, e.g. esp32:esp32@3.0.5.'),
      noOverwrite: z
        .boolean()
        .optional()
        .describe('Fail instead of replacing a core that is already installed.'),
    }),
    destructive: 'local',
    summarize: (data: CoreInstallData) =>
      data.installed
        ? `Installed ${data.core} in ${Math.round(data.durationMs / 1000)}s.`
        : `Installing ${data.core} did not complete.`,
    handler: async (args, tool): Promise<CoreInstallData> => {
      assertCoreSpec(args.core);
      const { cli } = await deps.runtime.require();
      const started = Date.now();
      const result = await cli.coreInstall(args.core, {
        ...callOptions(tool, INSTALL_TIMEOUT_MS),
        ...(args.noOverwrite ? { noOverwrite: true } : {}),
      });
      return {
        core: args.core,
        installed: true,
        durationMs: Date.now() - started,
        // [R] Install progress is reported as text rather than parsed: no
        // install was run against the real CLI, so its streaming shape is
        // unconfirmed and guessing at it would be worse than passing it through.
        output: tail(`${result.stdout}\n${result.stderr}`, 2000),
      };
    },
  });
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
