/**
 * `board_find`: from a name or a USB id to how to work with that board.
 *
 * Models know that boards exist but misremember the details that matter, such as
 * a Nano's old-bootloader FQBN or that a Blue Pill needs a separate probe. This
 * tool answers from a checked table, touches no hardware and spawns nothing, so
 * it is safe to call before anything else. Finding nothing is a normal answer
 * that points at the live board lists rather than an error.
 */

import { z } from 'zod';
import { type BoardPlan, EXPLICIT_PORT_RULE, planFor } from '../core/boards/plan.js';
import { type BoardMatch, findByText, findByUsb, parseUsbQuery } from '../core/boards/search.js';
import { EmbeddedError } from '../core/errors.js';
import type { OsInfo, PlatformId } from '../core/os/platform.js';
import type { DriverRef } from '../core/serial/usb-ids.js';
import {
  describeDevice,
  driverFor,
  expectsSerialPort,
  lookupUsb,
  normalizeId,
} from '../core/serial/usb-ids.js';
import type { ToolRegistrar } from '../mcp/registrar.js';

export interface BoardToolDeps {
  os: OsInfo;
}

const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 20;
const HEX_ID = /^(0x)?[0-9a-fA-F]{1,4}$/;

interface UsbIdentity {
  vid: string;
  pid?: string;
  description: string;
  chip?: string;
  vendor?: string;
  commonBoards?: string[];
  /** False means silence on the port list is correct, not a fault. */
  expectsSerialPort: boolean;
  driver?: DriverRef;
}

interface PlannedMatch extends BoardPlan {
  matchedBy: BoardMatch['kind'];
}

interface BoardFindData {
  query: string;
  platform: PlatformId;
  usb?: UsbIdentity;
  matches: PlannedMatch[];
  /** Matches found, which can exceed `matches.length` when `limit` applies. */
  total: number;
  /** Set when every match came from a bridge chip, which never names a board. */
  ambiguous?: boolean;
  nextTool: { tool: string; why: string };
  safety: string;
  hint?: string;
}

function identify(platform: PlatformId, vid: string, pid?: string): UsbIdentity {
  const info = lookupUsb(vid, pid);
  const driver = driverFor(platform, vid, pid);
  return {
    vid,
    ...(pid ? { pid } : {}),
    description: describeDevice(info),
    ...(info && info.chip !== 'Unknown' ? { chip: info.chip } : {}),
    ...(info ? { vendor: info.vendor } : {}),
    ...(info?.commonBoards ? { commonBoards: info.commonBoards } : {}),
    expectsSerialPort: expectsSerialPort(vid, pid),
    ...(driver ? { driver } : {}),
  };
}

function firstStep(matches: readonly PlannedMatch[]): BoardFindData['nextTool'] {
  const step = matches[0]?.steps[0];
  if (step) return { tool: step.tool, why: step.why };
  return {
    tool: 'arduino_search_boards',
    why: 'Not in the catalog. Search the installed Arduino cores, or pio_boards for PlatformIO.',
  };
}

function missHint(usb: UsbIdentity | undefined): string {
  if (usb?.chip) {
    return `${usb.description}. No catalog board reports this id itself; ask the user which board it is on.`;
  }
  return (
    'This board is not in the catalog, which does not mean it is unsupported. ' +
    'Try arduino_search_boards or pio_boards, which read the live lists.'
  );
}

function summaryLine(match: PlannedMatch): string {
  const bits = [`${match.name} (${match.mcu})`, `path: ${match.recommendedPath}`];
  if (match.build.arduino) bits.push(`fqbn ${match.build.arduino.fqbn}`);
  if (match.build.espIdfTarget) bits.push(`target ${match.build.espIdfTarget}`);
  if (match.build.platformio) bits.push(`pio ${match.build.platformio.board}`);
  bits.push(`verified: ${match.verification.level}`);
  return `- ${bits.join(', ')}`;
}

function summarize(data: BoardFindData): string {
  const lines: string[] = [];
  if (data.usb) lines.push(`USB ${data.usb.vid}:${data.usb.pid ?? '*'}: ${data.usb.description}.`);
  if (data.matches.length === 0) {
    lines.push(`No catalog board matches "${data.query}".`);
    if (data.hint) lines.push(data.hint);
  } else {
    const more = data.total > data.matches.length ? ` (top ${data.matches.length})` : '';
    lines.push(`${data.total} board(s) match "${data.query}"${more}:`);
    lines.push(...data.matches.map(summaryLine));
    if (data.ambiguous) {
      lines.push('This id belongs to a bridge chip, so it does not identify the board.');
    }
    lines.push(EXPLICIT_PORT_RULE);
  }
  lines.push(`Next: ${data.nextTool.tool}. ${data.nextTool.why}`);
  return lines.join('\n');
}

export function registerBoardTools(reg: ToolRegistrar, deps: BoardToolDeps): void {
  reg.tool({
    name: 'board_find',
    title: 'Find a board and how to work with it',
    output: z.object({
      query: z.string(),
      platform: z.enum(['darwin', 'win32', 'linux']),
      usb: z
        .object({
          vid: z.string(),
          pid: z.string().optional(),
          description: z.string(),
          chip: z.string().optional(),
          vendor: z.string().optional(),
          commonBoards: z.array(z.string()).optional(),
          expectsSerialPort: z.boolean(),
          driver: z
            .object({
              name: z.string(),
              url: z.string(),
              bundled: z.enum(['recent', 'always']).optional(),
            })
            .optional(),
        })
        .optional(),
      matches: z.array(
        z.object({
          id: z.string(),
          name: z.string(),
          family: z.string(),
          mcu: z.string(),
          build: z.object({
            arduino: z
              .object({
                fqbn: z.string(),
                core: z.string(),
                boardManagerUrl: z.string().optional(),
              })
              .optional(),
            platformio: z.object({ board: z.string(), platform: z.string() }).optional(),
            espIdfTarget: z.string().optional(),
          }),
          flashMethods: z.array(
            z.enum([
              'arduino_upload',
              'esp_flash',
              'stm32_flash',
              'pio_upload',
              'pico_flash',
              'probe_flash',
              'mpy_put',
              'rpi_deploy',
            ]),
          ),
          recommendedPath: z.enum([
            'arduino',
            'espidf',
            'stm32',
            'platformio',
            'pico',
            'micropython',
            'probe',
            'rpi',
          ]),
          steps: z.array(
            z.object({
              tool: z.string(),
              args: z.record(z.string(), z.string()).optional(),
              needs: z.array(z.string()).optional(),
              why: z.string(),
            }),
          ),
          install: z.array(
            z.object({
              what: z.string(),
              command: z.string().optional(),
              url: z.string().optional(),
              note: z.string().optional(),
            }),
          ),
          notes: z.array(z.string()),
          verification: z.object({
            level: z.enum(['hardware', 'compiled', 'unproven']),
            evidence: z.string(),
          }),
          usb: z.array(z.string()),
          matchedBy: z.enum(['exact', 'mcu', 'family', 'partial', 'usb', 'bridge']),
        }),
      ),
      total: z.number(),
      ambiguous: z.boolean().optional(),
      nextTool: z.object({ tool: z.string(), why: z.string() }),
      safety: z.string(),
      hint: z.string().optional(),
    }),
    description:
      'Looks up a development board by name or USB id and returns how to build and flash it: ' +
      'the Arduino FQBN and core, PlatformIO id, ESP-IDF target, the flash tools that apply, what ' +
      'to install on this OS, the tools to call in order, and how far this path has been ' +
      'verified. Accepts text like "blue pill", "esp32-c3", "pico w", or "2341:0043". Reads a ' +
      'built-in table only: it touches no hardware.',
    input: z.object({
      query: z
        .string()
        .max(200)
        .optional()
        .describe('A board, chip or family name, or a USB id such as 2341:0043.'),
      vid: z
        .string()
        .regex(HEX_ID, 'A hex USB vendor id such as 2341.')
        .optional()
        .describe('USB vendor id, for when you have it as a separate value.'),
      pid: z
        .string()
        .regex(HEX_ID, 'A hex USB product id such as 0043.')
        .optional()
        .describe('USB product id. Needs vid.'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(MAX_LIMIT)
        .optional()
        .describe(`Most boards to return. Default ${DEFAULT_LIMIT}.`),
    }),
    summarize: (data: BoardFindData) => summarize(data),
    handler: async (args): Promise<BoardFindData> => {
      const text = args.query?.trim() ?? '';
      if (args.pid && !args.vid) {
        throw new EmbeddedError('INVALID_ARGUMENT', 'A USB product id needs its vendor id.', {
          remediation: ['Pass vid as well, or the pair as query, e.g. 2341:0043.'],
        });
      }
      const usbQuery = args.vid
        ? { vid: normalizeId(args.vid), ...(args.pid ? { pid: normalizeId(args.pid) } : {}) }
        : parseUsbQuery(text);
      if (!usbQuery && !text) {
        throw new EmbeddedError('INVALID_ARGUMENT', 'board_find needs something to look up.', {
          remediation: ['Pass query with a board name, or vid and pid from port_list.'],
        });
      }

      const found = usbQuery ? findByUsb(usbQuery) : findByText(text);
      const limit = args.limit ?? DEFAULT_LIMIT;
      const platform = deps.os.platform;
      const matches = found.slice(0, limit).map(
        (match): PlannedMatch => ({
          ...planFor(match.board, platform),
          matchedBy: match.kind,
        }),
      );
      const usb = usbQuery ? identify(platform, usbQuery.vid, usbQuery.pid) : undefined;
      const query = text || `${usbQuery?.vid}:${usbQuery?.pid ?? '*'}`;

      return {
        query,
        platform,
        ...(usb ? { usb } : {}),
        matches,
        total: found.length,
        ...(matches.length > 0 && found.every((m) => m.kind === 'bridge')
          ? { ambiguous: true }
          : {}),
        nextTool: firstStep(matches),
        safety: EXPLICIT_PORT_RULE,
        ...(matches.length === 0 ? { hint: missHint(usb) } : {}),
      };
    },
  });
}
