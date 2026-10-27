/**
 * Reading meaning out of a flash image: where the bootloader is, whether it is
 * the core's stock one, and how much of the rest is the sketch.
 *
 * The comparison is deliberately literal. Every byte the stock `.hex` defines
 * is compared with the same address on the board, and every other byte of the
 * boot section is expected to be erased (0xFF), because burning a bootloader
 * erases the chip first. Anything cleverer, such as recognising a "close
 * enough" Optiboot, would be a judgement this tool is not in a position to make.
 */

import { createHash } from 'node:crypto';
import type { HexImage } from './intel-hex.js';
import { fillImage } from './intel-hex.js';

export type BootloaderStatus = 'exact-match' | 'differs' | 'empty' | 'not-compared';

export interface BootloaderReport {
  status: BootloaderStatus;
  /** First byte of the boot section, from the fuse or the stock file's range. */
  sectionStart: number;
  sectionBytes: number;
  sectionSource: 'high-fuse' | 'extended-fuse' | 'stock-hex';
  /** Stock file name, as boards.txt gives it. */
  stockFile?: string;
  /** Bytes the stock file defines, and how many of them differ on the board. */
  comparedBytes?: number;
  differingBytes?: number;
  /** Up to eight addresses that differ, as hex strings, for a human to look at. */
  firstDifferences?: string[];
  /** Boot-section bytes the stock file leaves erased that are not 0xFF on the board. */
  extraBytes?: number;
  /** Non-0xFF bytes in the boot section on the board. */
  usedBytes: number;
  sha256: string;
  /** Why no comparison was made, when status is not-compared. */
  reason?: string;
}

export interface OptibootVersion {
  /** The last word of flash, low byte first as stored: e.g. `04 04`. */
  raw: string;
  /** major.minor when the word is set; Optiboot stores minor at the lower address. */
  version?: string;
}

export interface ApplicationReport {
  /** Bytes from 0 up to and including the last non-0xFF byte below the boot section. */
  bytes: number;
  sha256?: string;
  empty: boolean;
}

export interface FlashAnalysis {
  flashBytes: number;
  bootloader: BootloaderReport;
  optibootWord: OptibootVersion;
  application: ApplicationReport;
}

export interface BootSection {
  start: number;
  source: BootloaderReport['sectionSource'];
}

export function analyseFlash(
  flash: Uint8Array,
  section: BootSection,
  stock?: { file: string; hex: HexImage },
  notComparedReason?: string,
): FlashAnalysis {
  const size = flash.length;
  const start = Math.min(Math.max(section.start, 0), size);
  const boot = flash.subarray(start);
  const usedBytes = boot.reduce((n, b) => (b === 0xff ? n : n + 1), 0);

  const bootloader: BootloaderReport = {
    status: 'not-compared',
    sectionStart: start,
    sectionBytes: size - start,
    sectionSource: section.source,
    usedBytes,
    sha256: sha256(boot),
  };

  if (usedBytes === 0) {
    bootloader.status = 'empty';
  } else if (stock) {
    const { bytes: expected, covered } = fillImage(stock.hex, size);
    let compared = 0;
    let differing = 0;
    let extra = 0;
    const firstDifferences: string[] = [];
    for (let address = 0; address < size; address++) {
      const actual = flash[address];
      if (covered[address]) {
        compared++;
        if (actual !== expected[address]) {
          differing++;
          if (firstDifferences.length < 8) firstDifferences.push(hexAddress(address));
        }
      } else if (address >= start && actual !== 0xff) {
        extra++;
      }
    }
    bootloader.stockFile = stock.file;
    bootloader.comparedBytes = compared;
    bootloader.differingBytes = differing;
    bootloader.extraBytes = extra;
    if (firstDifferences.length > 0) bootloader.firstDifferences = firstDifferences;
    bootloader.status = differing === 0 && extra === 0 ? 'exact-match' : 'differs';
  } else if (notComparedReason) {
    bootloader.reason = notComparedReason;
  }

  return {
    flashBytes: size,
    bootloader,
    optibootWord: optibootWord(flash),
    application: application(flash, start),
  };
}

/**
 * Optiboot 4.x and later keep `256 * major + minor` in the last word of flash
 * (`optiboot.c`, section `.version`); the stock 4.4 hex carries it as the
 * record `:027FFE00040479`. Other bootloaders put code or nothing there, so
 * this is only a version when the bootloader is Optiboot.
 */
export function optibootWord(flash: Uint8Array): OptibootVersion {
  const lo = flash[flash.length - 2] ?? 0xff;
  const hi = flash[flash.length - 1] ?? 0xff;
  const raw = `${byteHex(lo)} ${byteHex(hi)}`;
  if (lo === 0xff && hi === 0xff) return { raw };
  return { raw, version: `${hi}.${lo}` };
}

function application(flash: Uint8Array, bootStart: number): ApplicationReport {
  let last = -1;
  for (let i = bootStart - 1; i >= 0; i--) {
    if (flash[i] !== 0xff) {
      last = i;
      break;
    }
  }
  if (last < 0) return { bytes: 0, empty: true };
  const bytes = last + 1;
  return { bytes, sha256: sha256(flash.subarray(0, bytes)), empty: false };
}

function sha256(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

function hexAddress(n: number): string {
  return `0x${n.toString(16).toUpperCase().padStart(4, '0')}`;
}

function byteHex(n: number): string {
  return n.toString(16).toUpperCase().padStart(2, '0');
}
