/**
 * Board discovery: what is plugged in, what a board is, and what boards exist.
 *
 * `arduino-cli board list` reports every serial port the OS offers, including
 * Bluetooth and console pseudo-ports that are never development hardware, and
 * marks only some of them with a `matching_boards` entry. The split below keeps
 * those apart, because "four ports, none of them a board" and "no ports at all"
 * lead to different advice.
 */

import { z } from 'zod';
import type { ToolRegistrar } from '../../../mcp/registrar.js';
import { assertAdditionalUrls } from '../board-manager.js';
import { assertFqbn } from '../chip/board.js';
import type { BoardDetails, BoardListing, DetectedPort } from '../wire.js';
import type { ArduinoToolDeps } from './deps.js';
import { additionalUrlsField, callOptions, truncationNote } from './deps.js';

const LIST_TIMEOUT_MS = 30_000;
const DETAILS_TIMEOUT_MS = 30_000;
const MAX_BOARD_RESULTS = 60;

interface DetectedBoard {
  port: string;
  protocol?: string;
  fqbn?: string;
  name?: string;
  serialNumber?: string;
  vid?: string;
  pid?: string;
}

interface BoardListData {
  boards: DetectedBoard[];
  /** Ports the discovery found but could not identify a board on. */
  unidentifiedPorts: Array<{ port: string; protocol?: string; label?: string }>;
  hint?: string;
}

interface SearchBoardsData {
  boards: BoardListing[];
  total: number;
  note?: string;
}

export function registerBoardTools(reg: ToolRegistrar, deps: ArduinoToolDeps): void {
  reg.tool({
    name: 'arduino_list_boards',
    title: 'List connected Arduino boards',
    description:
      'Lists the serial ports arduino-cli can see and which of them it identified as a board. ' +
      'An empty list means no board is connected, which is a normal answer and not an error.',
    output: z.object({
      boards: z.array(
        z.object({
          port: z.string(),
          protocol: z.string().optional(),
          fqbn: z.string().optional(),
          name: z.string().optional(),
          serialNumber: z.string().optional(),
          vid: z.string().optional(),
          pid: z.string().optional(),
        }),
      ),
      unidentifiedPorts: z.array(
        z.object({
          port: z.string(),
          protocol: z.string().optional(),
          label: z.string().optional(),
        }),
      ),
      hint: z.string().optional(),
    }),
    input: z.object({
      fqbn: z
        .string()
        .optional()
        .describe('Only report ports whose detected board matches this FQBN.'),
      discoverySeconds: z
        .number()
        .int()
        .min(1)
        .max(30)
        .optional()
        .describe('How long to wait for discovery. Raise it for a board that enumerates slowly.'),
    }),
    summarize: (data: BoardListData) => summarizeBoardList(data),
    handler: async (args, tool): Promise<BoardListData> => {
      const fqbn = args.fqbn ? assertFqbn(args.fqbn) : undefined;
      const { cli } = await deps.runtime.require();
      const ports = await cli.boardList(
        {
          ...(fqbn ? { fqbn } : {}),
          ...(args.discoverySeconds ? { discoveryTimeout: `${args.discoverySeconds}s` } : {}),
        },
        callOptions(tool, LIST_TIMEOUT_MS),
      );
      return toBoardListData(ports);
    },
  });

  reg.tool({
    name: 'arduino_board_details',
    title: 'Describe a board',
    output: z.object({
      fqbn: z.string().optional(),
      name: z.string().optional(),
      version: z.string().optional(),
      official: z.boolean().optional(),
      packageName: z.string().optional(),
      platformName: z.string().optional(),
      programmers: z.array(z.object({ id: z.string().optional(), name: z.string().optional() })),
      identificationProperties: z.array(z.record(z.string(), z.string())),
      toolDependencies: z.array(
        z.object({ name: z.string().optional(), version: z.string().optional() }),
      ),
    }),
    description:
      'Reports what arduino-cli knows about one FQBN: its platform, version, available ' +
      'programmers and the USB identifiers it is recognised by.',
    input: z.object({
      fqbn: z.string().min(1).describe('Fully qualified board name, e.g. arduino:avr:uno.'),
      full: z.boolean().optional().describe('Include every build property the platform defines.'),
      additionalUrls: additionalUrlsField,
    }),
    summarize: (data: BoardDetails) => summarizeDetails(data),
    handler: async (args, tool): Promise<BoardDetails> => {
      const fqbn = assertFqbn(args.fqbn);
      const explicit = assertAdditionalUrls(args.additionalUrls ?? []);
      const { cli, indexes } = await deps.runtime.require();
      return cli.boardDetails(fqbn, {
        ...callOptions(tool, DETAILS_TIMEOUT_MS),
        ...(args.full ? { full: true } : {}),
        additionalUrls: indexes.forCall({ explicit }),
      });
    },
  });

  reg.tool({
    name: 'arduino_search_boards',
    title: 'Search known boards',
    output: z.object({
      boards: z.array(
        z.object({
          name: z.string().optional(),
          fqbn: z.string().optional(),
          platformId: z.string().optional(),
          platformName: z.string().optional(),
          installed: z.boolean(),
        }),
      ),
      total: z.number(),
      note: z.string().optional(),
    }),
    description:
      'Searches every board the installed cores provide, returning their FQBNs. ' +
      'Use this to turn a board name a user typed into the FQBN the other tools need. With ' +
      'includeNotInstalled it also searches cores that are in a Board Manager index but not ' +
      'installed, which shows which core to install for a board.',
    input: z.object({
      query: z
        .string()
        .optional()
        .describe('Substring of the board name, e.g. "uno". Omit to list every board.'),
      showHidden: z.boolean().optional().describe('Include boards a platform marks as hidden.'),
      includeNotInstalled: z
        .boolean()
        .optional()
        .describe('Also search indexed cores that are not installed. Their boards have no FQBN.'),
      additionalUrls: additionalUrlsField,
    }),
    summarize: (data: SearchBoardsData) => summarizeSearch(data),
    handler: async (args, tool): Promise<SearchBoardsData> => {
      const explicit = assertAdditionalUrls(args.additionalUrls ?? []);
      const { cli, indexes } = await deps.runtime.require();
      const options = {
        ...callOptions(tool, LIST_TIMEOUT_MS),
        ...(args.showHidden ? { showHidden: true } : {}),
        additionalUrls: indexes.forCall({ explicit }),
      };
      const all = args.includeNotInstalled
        ? await cli.boardSearch(args.query, options)
        : await cli.boardListAll(args.query, options);
      const boards = all.slice(0, MAX_BOARD_RESULTS);
      const note = truncationNote(boards.length, all.length, 'boards');
      return { boards, total: all.length, ...(note ? { note } : {}) };
    },
  });
}

function toBoardListData(ports: DetectedPort[]): BoardListData {
  const boards: DetectedBoard[] = [];
  const unidentifiedPorts: BoardListData['unidentifiedPorts'] = [];

  for (const port of ports) {
    const match = port.matchingBoards[0];
    if (!match) {
      unidentifiedPorts.push({
        port: port.address,
        ...(port.protocol ? { protocol: port.protocol } : {}),
        ...(port.label ? { label: port.label } : {}),
      });
      continue;
    }
    boards.push({
      port: port.address,
      ...(port.protocol ? { protocol: port.protocol } : {}),
      ...(match.fqbn ? { fqbn: match.fqbn } : {}),
      ...(match.name ? { name: match.name } : {}),
      ...(port.properties?.serialNumber ? { serialNumber: port.properties.serialNumber } : {}),
      ...(port.properties?.vid ? { vid: port.properties.vid } : {}),
      ...(port.properties?.pid ? { pid: port.properties.pid } : {}),
    });
  }

  const data: BoardListData = { boards, unidentifiedPorts };
  if (boards.length === 0) {
    data.hint =
      unidentifiedPorts.length > 0
        ? 'Serial ports exist but none of them is an identified board. A clone with a CH340 or ' +
          'CP2102 chip is often listed here without being recognised; pass its port to ' +
          'arduino_upload explicitly along with the FQBN.'
        : 'No serial ports at all were found.';
  }
  return data;
}

function summarizeBoardList(data: BoardListData): string {
  if (data.boards.length === 0) {
    return [
      'No Arduino board is currently connected. This is a normal result, not a failure.',
      data.hint ?? '',
      '- Check that the board is plugged in with a data-capable USB cable; charge-only cables carry no data.',
      '- Check that the USB-to-serial driver for the board is installed (CH340 and CP2102 clones need one).',
      data.unidentifiedPorts.length > 0
        ? `- ${data.unidentifiedPorts.length} unidentified serial port(s): ${data.unidentifiedPorts
            .map((p) => p.port)
            .join(', ')}`
        : '',
    ]
      .filter((line) => line.length > 0)
      .join('\n');
  }

  const lines = data.boards.map((b) => {
    const bits = [b.port, b.name ?? 'unknown board', b.fqbn ?? 'no FQBN'];
    return `- ${bits.join(' — ')}`;
  });
  return [`${data.boards.length} board(s) connected:`, ...lines].join('\n');
}

function summarizeDetails(data: BoardDetails): string {
  const lines = [
    `${data.name ?? 'Unknown board'} (${data.fqbn ?? 'no FQBN'})`,
    `Platform: ${data.platformName ?? 'unknown'} ${data.version ?? ''}`.trim(),
  ];
  if (data.programmers.length > 0) {
    lines.push(`Programmers: ${data.programmers.map((p) => p.id ?? p.name).join(', ')}`);
  }
  const usb = data.identificationProperties
    .flatMap((p) => (p.vid && p.pid ? [`${p.vid}:${p.pid}`] : []))
    .join(', ');
  if (usb) lines.push(`Recognised by USB id: ${usb}`);
  return lines.join('\n');
}

function summarizeSearch(data: SearchBoardsData): string {
  if (data.boards.length === 0) {
    return [
      'No board matched.',
      'Only boards from installed cores are listed by default. Search again with ' +
        'includeNotInstalled: true, then install the core with arduino_install_core.',
    ].join('\n');
  }
  const lines = data.boards.map((b) =>
    b.fqbn
      ? `- ${b.fqbn} — ${b.name ?? 'unnamed'}${b.installed ? '' : ' (core not installed)'}`
      : `- ${b.name ?? 'unnamed'} — install core ${b.platformId ?? 'unknown'} to get its FQBN`,
  );
  return [`${data.total} board(s) matched:`, ...lines, data.note ?? '']
    .filter((line) => line.length > 0)
    .join('\n');
}
