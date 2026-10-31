/**
 * Enough of an ELF header to tell an RP image from something else.
 *
 * An ELF names no chip, so it cannot be family-checked the way a UF2 can. What it
 * can show is the architecture and where it loads, which catches the likely
 * mistake in a repository holding several projects: an STM32 ELF, linked at
 * 0x08000000, handed to picotool. Only the header and program table are read.
 */

import fs from 'node:fs/promises';
import { EmbeddedError } from '../../core/errors.js';

const ELF_MAGIC = 0x7f454c46;
const CLASS_32 = 1;
const DATA_LITTLE = 1;
const MACHINE_ARM = 40;
const MACHINE_RISCV = 243;
const PT_LOAD = 1;
const PROGRAM_HEADER_SIZE = 32;
const MAX_PROGRAM_HEADERS = 64;

const FLASH_BASE = 0x10000000;
/** XIP flash starts here and striped SRAM ends here; everything between is the part's. */
const SRAM_END = 0x20100000;

export interface ElfSummary {
  architecture: 'arm' | 'riscv' | 'other';
  entry: string;
  /** Bytes the image places into memory. */
  loadBytes: number;
  lowestAddress?: string;
  /** Whether it links at RP-series flash or RAM. */
  rpAddresses: boolean;
}

/** Returns undefined when the file is not a 32-bit little-endian ELF. */
export async function inspectElf(file: string): Promise<ElfSummary | undefined> {
  const handle = await fs.open(file, 'r');
  try {
    const header = Buffer.alloc(52);
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    if (bytesRead < header.length) return undefined;
    if (header.readUInt32BE(0) !== ELF_MAGIC) return undefined;
    if (header[4] !== CLASS_32 || header[5] !== DATA_LITTLE) return undefined;

    const machine = header.readUInt16LE(18);
    const entry = header.readUInt32LE(24);
    const tableOffset = header.readUInt32LE(28);
    const entrySize = header.readUInt16LE(42);
    const count = Math.min(header.readUInt16LE(44), MAX_PROGRAM_HEADERS);

    let loadBytes = 0;
    let lowest = Number.MAX_SAFE_INTEGER;
    if (entrySize >= PROGRAM_HEADER_SIZE && count > 0) {
      const table = Buffer.alloc(entrySize * count);
      const read = await handle.read(table, 0, table.length, tableOffset);
      for (
        let i = 0;
        i + PROGRAM_HEADER_SIZE <= read.bytesRead && i < table.length;
        i += entrySize
      ) {
        if (table.readUInt32LE(i) !== PT_LOAD) continue;
        const size = table.readUInt32LE(i + 16);
        if (size === 0) continue;
        loadBytes += size;
        // The load address, which is what lands in flash; the virtual one may be RAM.
        lowest = Math.min(lowest, table.readUInt32LE(i + 12));
      }
    }

    const summary: ElfSummary = {
      architecture: machine === MACHINE_ARM ? 'arm' : machine === MACHINE_RISCV ? 'riscv' : 'other',
      entry: hex(entry),
      loadBytes,
      rpAddresses: isRpAddress(lowest === Number.MAX_SAFE_INTEGER ? entry : lowest),
    };
    if (lowest !== Number.MAX_SAFE_INTEGER) summary.lowestAddress = hex(lowest);
    return summary;
  } finally {
    await handle.close();
  }
}

function isRpAddress(address: number): boolean {
  return address >= FLASH_BASE && address < SRAM_END;
}

const hex = (n: number) => `0x${n.toString(16).padStart(8, '0')}`;

/** Refuses an ELF picotool could never place on an RP-series chip. */
export function assertRpElf(file: string, elf: ElfSummary | undefined): ElfSummary {
  if (!elf) {
    throw new EmbeddedError('ARTIFACT_INVALID', `\`${file}\` is not a 32-bit little-endian ELF.`, {
      remediation: ['Pass the .elf the Pico SDK or Arduino-Pico build produced.'],
      details: { file },
    });
  }
  if (elf.architecture === 'other' || !elf.rpAddresses) {
    throw new EmbeddedError(
      'BOARD_MISMATCH',
      `\`${file}\` is not built for an RP-series chip: it links at ${elf.lowestAddress ?? elf.entry}.`,
      {
        hint: 'RP2040 and RP2350 images link at 0x10000000 (flash) or 0x20000000 (RAM).',
        remediation: ['Check this is the right project. STM32 images link at 0x08000000.'],
        details: { file, elf },
      },
    );
  }
  return elf;
}
