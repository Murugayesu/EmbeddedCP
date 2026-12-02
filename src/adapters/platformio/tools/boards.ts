/**
 * Searching PlatformIO's board list.
 *
 * The listing has 1,656 boards and 600 KB of JSON (6.2.0), so it is filtered,
 * ranked and capped here and each entry reduced to what choosing a board needs.
 *
 * `pio boards <query>` is one substring matched against a board's whole JSON,
 * URL included, so "nucleo f401" finds nothing and "esp32dev" finds boards that
 * merely mention it. The first word goes to the CLI to keep the work small, and
 * every word is then matched here, against the fields a person would mean.
 *
 * Upload protocols are not in the listing at all. They are filled in from the
 * platform's own board manifest when that platform is installed.
 */

import { z } from 'zod';
import { EmbeddedError } from '../../../core/errors.js';
import type { ToolRegistrar } from '../../../mcp/registrar.js';
import { assertQuery, boardsArgv } from '../argv.js';
import { jsonFrom } from '../config.js';
import type { BoardSummary } from '../parse.js';
import { summarizeBoard, tailLines } from '../parse.js';
import { manifestProtocols, readBoardManifest } from '../target.js';
import type { PioToolDeps } from './common.js';

const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 100;
/** The listing comes from the registry the first time, then from a local cache. */
const BOARDS_TIMEOUT_MS = 120_000;

interface BoardsData {
  query?: string;
  /** Boards matching, before the cap. */
  matched: number;
  boards: BoardSummary[];
  truncated: boolean;
}

function rank(board: BoardSummary, words: string[]): number {
  const id = board.id.toLowerCase();
  if (words.length === 1 && id === words[0]) return 0;
  if (words.every((w) => id.includes(w))) return 1;
  return 2;
}

export function matchBoards(boards: BoardSummary[], query: string | undefined): BoardSummary[] {
  const words = (query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return boards;
  const haystack = (b: BoardSummary) =>
    [b.id, b.name, b.mcu, b.vendor, b.platform].join(' ').toLowerCase();
  return boards
    .filter((b) => words.every((w) => haystack(b).includes(w)))
    .map((board, index) => ({ board, index, score: rank(board, words) }))
    .sort((a, b) => a.score - b.score || a.index - b.index)
    .map((entry) => entry.board);
}

export function registerBoardsTool(reg: ToolRegistrar, deps: PioToolDeps): void {
  reg.tool({
    name: 'pio_boards',
    title: 'Search PlatformIO boards',
    output: z.object({
      query: z.string().optional(),
      matched: z.number(),
      boards: z.array(
        z.object({
          id: z.string(),
          name: z.string(),
          platform: z.string(),
          vendor: z.string().optional(),
          mcu: z.string().optional(),
          frequencyMHz: z.number().optional(),
          flashBytes: z.number().optional(),
          ramBytes: z.number().optional(),
          frameworks: z.array(z.string()),
          debugTools: z.array(z.string()),
          uploadProtocols: z.array(z.string()).optional(),
          defaultUploadProtocol: z.string().optional(),
        }),
      ),
      truncated: z.boolean(),
    }),
    description:
      'Finds boards PlatformIO supports, across ESP8266, ESP32, STM32, nRF52, RP2040, Teensy, ' +
      'SAM, AVR and RISC-V. Returns each id, name, platform, MCU, clock, flash and RAM size, ' +
      'frameworks and debug tools; upload protocols appear once the platform is installed. ' +
      'Pass the id to pio_init. Search words all have to match, for example "nucleo f401".',
    input: z.object({
      query: z
        .string()
        .optional()
        .describe('Words to search for, e.g. "esp32 s3" or "nucleo f401".'),
      platform: z.string().optional().describe('Only this platform, e.g. espressif32 or ststm32.'),
      framework: z
        .string()
        .optional()
        .describe('Only boards supporting this framework, e.g. arduino.'),
      installedOnly: z
        .boolean()
        .optional()
        .describe('Only boards from platforms already installed.'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(MAX_LIMIT)
        .optional()
        .describe(`Most boards to return. Default ${DEFAULT_LIMIT}.`),
    }),
    summarize: (data: BoardsData) => summarizeBoards(data),
    handler: async (args, tool): Promise<BoardsData> => {
      const query = args.query === undefined ? undefined : assertQuery(args.query);
      const firstWord = query?.split(/\s+/)[0];
      const run = await deps.runtime.run(
        boardsArgv({
          ...(firstWord ? { query: firstWord } : {}),
          ...(args.installedOnly ? { installed: true } : {}),
        }),
        { timeoutMs: BOARDS_TIMEOUT_MS, signal: tool.signal },
      );
      if (run.code !== 0) {
        throw new EmbeddedError('TOOL_FAILED', 'PlatformIO could not list its boards.', {
          hint: 'The list comes from the PlatformIO registry on first use, which needs internet access.',
          remediation: ['Check the connection, then try again.'],
          stderrTail: tailLines(`${run.stdout}\n${run.stderr}`, 10),
          retryable: true,
        });
      }

      const raw = jsonFrom(run.stdout) as Parameters<typeof summarizeBoard>[0][];
      const all = raw.flatMap((b) => summarizeBoard(b) ?? []);
      const filtered = matchBoards(all, query).filter(
        (b) =>
          (args.platform === undefined || b.platform === args.platform) &&
          (args.framework === undefined || b.frameworks.includes(args.framework)),
      );

      const limit = args.limit ?? DEFAULT_LIMIT;
      const boards = filtered.slice(0, limit);
      await Promise.all(boards.map((b) => addProtocols(deps, b)));
      return {
        ...(query ? { query } : {}),
        matched: filtered.length,
        boards,
        truncated: filtered.length > boards.length,
      };
    },
  });
}

async function addProtocols(deps: PioToolDeps, board: BoardSummary): Promise<void> {
  const manifest = await readBoardManifest(deps.ctx.os, {
    platform: board.platform,
    board: board.id,
  });
  const { protocol, available } = manifestProtocols(manifest);
  if (protocol) board.defaultUploadProtocol = protocol;
  if (available.length > 0) board.uploadProtocols = available;
}

function summarizeBoards(data: BoardsData): string {
  if (data.matched === 0) {
    return `No board matches ${data.query ? `"${data.query}"` : 'those filters'}. Try fewer or shorter words.`;
  }
  const lines = [
    data.truncated
      ? `${data.matched} boards match; showing the first ${data.boards.length}. Narrow the search or raise limit.`
      : `${data.matched} board(s) match.`,
  ];
  for (const b of data.boards) {
    const memory = [
      b.flashBytes ? `${Math.round(b.flashBytes / 1024)} KB flash` : '',
      b.ramBytes ? `${Math.round(b.ramBytes / 1024)} KB RAM` : '',
    ]
      .filter(Boolean)
      .join(', ');
    lines.push(
      `  ${b.id}: ${b.name} (${b.platform}, ${b.mcu ?? 'unknown MCU'}${memory ? `, ${memory}` : ''})`,
    );
  }
  return lines.join('\n');
}
