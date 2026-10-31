/**
 * What a mounted UF2 bootloader says about itself, and whether a file fits it.
 *
 * Every UF2 bootloader exposes an `INFO_UF2.TXT`. Its `Board-ID` is the only
 * machine-readable statement of what the board is, and by the specification its
 * first dash-separated token is the CPU type. That is enough to turn the file's
 * family id into a yes or no before anything is written, which matters because the
 * wrong answer is otherwise silent: the bootloader discards the blocks, the copy
 * reports success, and the board runs its old firmware.
 *
 * The file on the drive is plain text from a USB device, so it is treated as
 * hostile data: only a bounded prefix is read and every field is cleaned and
 * capped before it reaches a tool result.
 */

import { EmbeddedError } from '../../core/errors.js';
import { describeFamily, FAMILY, familyInfo } from './families.js';
import type { Uf2Group, Uf2Report } from './uf2.js';
import { RP_PAGE_SIZE } from './uf2.js';

export const INFO_FILE = 'INFO_UF2.TXT';
export const INFO_MAX_BYTES = 4096;

const MAX_FIELD_CHARS = 120;

export interface InfoUf2 {
  /** The bootloader's first line, e.g. `UF2 Bootloader v3.0`. */
  bootloader?: string;
  bootloaderVersion?: string;
  model?: string;
  boardId?: string;
  /** Every `Key: value` line, for the fields that vary by vendor. */
  fields: Record<string, string>;
}

export function parseInfoUf2(text: string): InfoUf2 {
  const info: InfoUf2 = { fields: {} };
  const lines = text.slice(0, INFO_MAX_BYTES).split(/\r?\n/);
  for (const [index, raw] of lines.entries()) {
    const line = clean(raw);
    if (line.length === 0) continue;
    const pair = /^([A-Za-z][A-Za-z0-9 _-]{0,30}):\s*(.*)$/.exec(line);
    if (pair?.[1] && pair[2] !== undefined) {
      info.fields[pair[1]] = pair[2];
      continue;
    }
    if (index === 0) info.bootloader = line;
  }
  if (info.bootloader) {
    const version = /bootloader\s+v?(\d+(?:\.\d+)+)/i.exec(info.bootloader)?.[1];
    if (version) info.bootloaderVersion = version;
  }
  const model = info.fields.Model;
  if (model) info.model = model;
  const boardId = info.fields['Board-ID'];
  if (boardId) info.boardId = boardId;
  return info;
}

/** Control characters out, so a crafted file cannot restyle or forge a result line. */
function clean(text: string): string {
  let out = '';
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code >= 0x20 && code !== 0x7f) out += ch;
  }
  return out.trim().slice(0, MAX_FIELD_CHARS);
}

export interface BoardIdentity {
  /** Absent when nothing identifies the chip. */
  chip?: string;
  /** Families this bootloader accepts. Empty means unknown, not "none". */
  accepted: number[];
  source: 'board-id' | 'model' | 'volume-label' | 'unknown';
  /** True when the bootloader is the RP-series boot ROM. */
  rp: boolean;
}

interface BoardRule {
  prefix: string;
  chip: string;
  accepted: number[];
  rp?: boolean;
}

const RP2040_ACCEPTS = [FAMILY.RP2040];

/**
 * From the RP2350 boot ROM's `_update_current_uf2_info`, which asks the partition
 * table what a family may target. With no table these program flash. `DATA` needs a
 * partition that takes it, and a table can narrow the rest, so this is an upper
 * bound the ROM may tighten. [R] The set has not been seen on a real RP2350.
 */
const RP2350_ACCEPTS = [
  FAMILY.RP2350_ARM_S,
  FAMILY.RP2350_ARM_NS,
  FAMILY.RP2350_RISCV,
  FAMILY.ABSOLUTE,
  FAMILY.DATA,
];

const STM32F4_FAMILIES = [0x57755a57, 0x6d0922fa, 0x8fb060fe, 0x2dc309c5, 0x06d1097b];

/**
 * Board-ID prefixes, compared with case and punctuation removed, so that
 * `ESP32-S3` and `ESP32S3` agree. The longest match wins. [R] The non-Raspberry-Pi
 * spellings come from the UF2 specification's description of the field and from
 * the bootloaders' documentation; none has been read from a real board.
 */
const BOARD_RULES: readonly BoardRule[] = [
  { prefix: 'RPIRP2', chip: 'RP2040', accepted: RP2040_ACCEPTS, rp: true },
  { prefix: 'RP2040', chip: 'RP2040', accepted: RP2040_ACCEPTS, rp: true },
  { prefix: 'RP2350', chip: 'RP2350', accepted: RP2350_ACCEPTS, rp: true },
  { prefix: 'SAMD21', chip: 'SAMD21', accepted: [0x68ed2b88] },
  { prefix: 'SAMD51', chip: 'SAMD51', accepted: [0x55114460] },
  { prefix: 'SAME51', chip: 'SAME51', accepted: [0x55114460] },
  { prefix: 'SAME54', chip: 'SAME54', accepted: [0x55114460] },
  { prefix: 'SAML21', chip: 'SAML21', accepted: [0x1851780a] },
  { prefix: 'NRF52840', chip: 'nRF52840', accepted: [0xada52840] },
  { prefix: 'NRF52833', chip: 'nRF52833', accepted: [0x621e937a] },
  { prefix: 'NRF52832', chip: 'nRF52832', accepted: [0x72721d4e, 0x6f752678, 0x1b57745f] },
  { prefix: 'NRF52820', chip: 'nRF52820', accepted: [0x820d9a5f] },
  { prefix: 'ESP32S2', chip: 'ESP32-S2', accepted: [0xbfdd4eee] },
  { prefix: 'ESP32S3', chip: 'ESP32-S3', accepted: [0xc47e5767] },
  { prefix: 'STM32F1', chip: 'STM32F1', accepted: [0x5ee21072] },
  { prefix: 'STM32F3', chip: 'STM32F3', accepted: [0x6b846188] },
  { prefix: 'STM32F4', chip: 'STM32F4', accepted: STM32F4_FAMILIES },
  { prefix: 'STM32G0', chip: 'STM32G0', accepted: [0x300f5633] },
  { prefix: 'STM32H7', chip: 'STM32H7', accepted: [0x6db66082] },
  { prefix: 'STM32L4', chip: 'STM32L4', accepted: [0x00ff6919] },
  { prefix: 'MIMXRT10', chip: 'i.MX RT10xx', accepted: [0x4fb2d5bd] },
  { prefix: 'LPC55', chip: 'LPC55xx', accepted: [0x2abc77ec] },
  { prefix: 'RA4M1', chip: 'RA4M1', accepted: [0x7be8976d] },
];

const normalize = (text: string) => text.toUpperCase().replace(/[^A-Z0-9]/g, '');

function ruleFor(text: string): BoardRule | undefined {
  const wanted = normalize(text);
  return [...BOARD_RULES]
    .sort((a, b) => b.prefix.length - a.prefix.length)
    .find((rule) => wanted.startsWith(rule.prefix));
}

/**
 * `Board-ID` first, as the specification intends. An RP2350 can be white-labelled
 * through OTP, which rewrites `Board-ID`, `Model` and the volume label, so the
 * others are only fallbacks, and an unrecognised board stays unknown rather than
 * being guessed at.
 */
export function identifyBoard(info: InfoUf2, label: string): BoardIdentity {
  const candidates: Array<[BoardIdentity['source'], string | undefined]> = [
    ['board-id', info.boardId],
    ['volume-label', label],
  ];
  for (const [source, text] of candidates) {
    const rule = text ? ruleFor(text) : undefined;
    if (rule) return identity(rule, source);
  }
  const model = normalize(info.model ?? '');
  if (model.includes('RP2350')) return identity(BOARD_RULES[2] as BoardRule, 'model');
  if (model.includes('RP2040') || model.endsWith('RP2')) {
    return identity(BOARD_RULES[0] as BoardRule, 'model');
  }
  return { accepted: [], source: 'unknown', rp: false };
}

function identity(rule: BoardRule, source: BoardIdentity['source']): BoardIdentity {
  return { chip: rule.chip, accepted: rule.accepted, source, rp: rule.rp === true };
}

export interface FamilyVerdict {
  /** Families in the file that this board takes. */
  matched: number[];
  /**
   * Bytes after which the board may legitimately reboot. It reboots as soon as it
   * holds one complete image, which in a multi-family file can be before the last
   * byte, so a write failing past this point is not evidence of a failed flash.
   */
  completeAt: number;
  notes: string[];
}

export interface TargetDescription {
  /** How to name the board in messages. */
  name: string;
  board: BoardIdentity;
  /** The caller's statement of the family, for a board that does not identify itself. */
  family?: number;
}

/**
 * Decides whether `report` can go to the target, or throws saying why not.
 *
 * Everything here stands between the user and a flash that "worked" while the
 * board ignored every block, so the only silent path is a real match.
 */
export function checkFamily(report: Uf2Report, target: TargetDescription): FamilyVerdict {
  const { board, name, family } = target;
  const notes: string[] = [];

  if (family !== undefined && board.accepted.length > 0 && !board.accepted.includes(family)) {
    throw new EmbeddedError(
      'BOARD_MISMATCH',
      `${name} reports ${board.chip ?? 'a chip'}, which does not accept ${describeFamily(family)}.`,
      {
        hint: 'The `family` argument is for boards that do not identify themselves, and cannot override one that does.',
        remediation: ['Remove `family`, or check that this is the board you meant.'],
        details: { family, accepted: board.accepted },
      },
    );
  }
  const accepted =
    board.accepted.length > 0 ? board.accepted : family === undefined ? [] : [family];

  if (accepted.length === 0) {
    if (report.families.length === 0) {
      return { matched: [], completeAt: report.bytes, notes: [noFamilyNote(name)] };
    }
    throw new EmbeddedError(
      'BOARD_MISMATCH',
      `${name} does not say which chip it is, so this file cannot be checked against it.`,
      {
        hint: `The file is for ${report.families.map(describeFamily).join(', ')}.`,
        remediation: [
          'If you are sure the board has that chip, call again with `family` set to it.',
          'A UF2 bootloader silently ignores a file for another chip, so this is not safe to guess.',
        ],
        details: { families: report.families, target: name },
      },
    );
  }

  const groups = report.groups.filter(
    (g) => !g.ignored && g.family !== undefined && accepted.includes(g.family),
  );
  if (groups.length === 0) {
    if (report.families.length === 0 && !board.rp) {
      return { matched: [], completeAt: report.bytes, notes: [noFamilyNote(name)] };
    }
    throw mismatch(report, name, board, accepted);
  }

  if (board.rp) assertWholePages(report, groups);
  const matched = [...new Set(groups.map((g) => g.family as number))];
  const completeAt = Math.min(...groups.map((g) => g.endOffset));
  const others = report.families.filter((f) => !matched.includes(f));
  if (others.length > 0) {
    notes.push(
      `This is a multi-chip file; ${name} uses ${matched.map(describeFamily).join(', ')} and ` +
        `ignores ${others.map(describeFamily).join(', ')}.`,
    );
  }
  if (matched.length === 1 && matched[0] === FAMILY.DATA) {
    notes.push(
      'The file holds only data-family blocks, which an RP2350 writes only into a partition that accepts them.',
    );
  }
  if (groups.every((g) => g.ram)) {
    notes.push(
      'This image loads into RAM. It runs once and is gone at the next power cycle, and it may ' +
        'do anything to flash: flash_nuke.uf2, for one, is a RAM image that erases it.',
    );
  }
  return { matched, completeAt, notes };
}

function noFamilyNote(name: string): string {
  return (
    `The file carries no family id, so nothing confirms it suits ${name}. A bootloader that ` +
    'checks families will ignore it; one that does not will write it anyway.'
  );
}

function assertWholePages(report: Uf2Report, groups: Uf2Group[]): void {
  const bad = groups.reduce((sum, g) => sum + g.nonPageBlocks, 0);
  if (bad === 0) return;
  throw new EmbeddedError(
    'ARTIFACT_INVALID',
    `${bad} blocks in \`${report.file}\` do not carry a ${RP_PAGE_SIZE}-byte page.`,
    {
      hint: `RP-series boot ROMs silently drop any block whose payload is not ${RP_PAGE_SIZE} bytes.`,
      remediation: ['Build the UF2 with picotool or the Pico SDK rather than a generic converter.'],
      details: { file: report.file, blocks: bad },
    },
  );
}

function mismatch(
  report: Uf2Report,
  name: string,
  board: BoardIdentity,
  accepted: number[],
): EmbeddedError {
  const fileFor =
    report.families.length > 0
      ? report.families.map(describeFamily).join(', ')
      : 'no particular chip: it carries no family id, which an RP-series boot ROM requires';
  const chip = board.chip ?? familyInfo(accepted[0] ?? 0)?.name ?? 'another chip';
  return new EmbeddedError(
    'BOARD_MISMATCH',
    `This file is for ${fileFor}, but ${name} is ${chip}, so the board would ignore it.`,
    {
      hint: 'A UF2 bootloader discards blocks for another chip without any error: the copy would appear to work and the old firmware would keep running. Nothing was written.',
      remediation: [
        `Build for ${chip}, or fetch the ${chip} download of this firmware.`,
        'If a different board was meant, check `pico_list` for what is attached.',
      ],
      details: {
        file: report.file,
        fileFamilies: report.families,
        accepted,
        target: name,
        chip,
      },
    },
  );
}
