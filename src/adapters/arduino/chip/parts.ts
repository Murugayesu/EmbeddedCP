/**
 * The AVR parts this server can identify from their signature bytes, and the
 * flash geometry needed to find the bootloader on each.
 *
 * Signatures and flash sizes are from avrdude 6.3's `avrdude.conf` (the copy
 * shipped as 6.3.0-arduino17) and the Microchip datasheets. The boot-section
 * sizes are the datasheets' BOOTSZ tables: two fuse bits select one of four
 * sizes, each double the last, and "11" (unprogrammed) is always the smallest.
 * On the ATmega168 family those bits live in the extended fuse; everywhere else
 * in the high fuse.
 */

export interface AvrPart {
  /** The name `build.mcu` uses and avrdude's `-p` accepts. */
  mcu: string;
  name: string;
  /** Lower-case hex, no prefix, e.g. `1e950f`. */
  signature: string;
  flashBytes: number;
  boot: { fuse: 'high' | 'extended'; smallestWords: number };
}

export const AVR_PARTS: readonly AvrPart[] = [
  {
    mcu: 'atmega328p',
    name: 'ATmega328P',
    signature: '1e950f',
    flashBytes: 32_768,
    boot: { fuse: 'high', smallestWords: 256 },
  },
  {
    mcu: 'atmega328',
    name: 'ATmega328 (non-P)',
    signature: '1e9514',
    flashBytes: 32_768,
    boot: { fuse: 'high', smallestWords: 256 },
  },
  {
    mcu: 'atmega328pb',
    name: 'ATmega328PB',
    signature: '1e9516',
    flashBytes: 32_768,
    boot: { fuse: 'high', smallestWords: 256 },
  },
  {
    mcu: 'atmega168',
    name: 'ATmega168',
    signature: '1e9406',
    flashBytes: 16_384,
    boot: { fuse: 'extended', smallestWords: 128 },
  },
  {
    mcu: 'atmega168p',
    name: 'ATmega168P',
    signature: '1e940b',
    flashBytes: 16_384,
    boot: { fuse: 'extended', smallestWords: 128 },
  },
  {
    mcu: 'atmega8',
    name: 'ATmega8',
    signature: '1e9307',
    flashBytes: 8_192,
    boot: { fuse: 'high', smallestWords: 128 },
  },
  {
    mcu: 'atmega32u4',
    name: 'ATmega32U4',
    signature: '1e9587',
    flashBytes: 32_768,
    boot: { fuse: 'high', smallestWords: 256 },
  },
  {
    mcu: 'atmega1280',
    name: 'ATmega1280',
    signature: '1e9703',
    flashBytes: 131_072,
    boot: { fuse: 'high', smallestWords: 512 },
  },
  {
    mcu: 'atmega2560',
    name: 'ATmega2560',
    signature: '1e9801',
    flashBytes: 262_144,
    boot: { fuse: 'high', smallestWords: 512 },
  },
  {
    mcu: 'atmega1284p',
    name: 'ATmega1284P',
    signature: '1e9705',
    flashBytes: 131_072,
    boot: { fuse: 'high', smallestWords: 512 },
  },
  {
    mcu: 'atmega644p',
    name: 'ATmega644P',
    signature: '1e960a',
    flashBytes: 65_536,
    boot: { fuse: 'high', smallestWords: 512 },
  },
];

export function partByMcu(mcu: string): AvrPart | undefined {
  const wanted = mcu.toLowerCase();
  return AVR_PARTS.find((p) => p.mcu === wanted);
}

export function partBySignature(signature: string): AvrPart | undefined {
  const wanted = signature.toLowerCase().replace(/^0x/, '');
  return AVR_PARTS.find((p) => p.signature === wanted);
}

/**
 * Boot-section size in bytes for a fuse value as boards.txt writes it
 * (`0xDE`), or undefined when the value cannot be read.
 *
 * BOOTSZ is bits 2:1 of the fuse; programmed (0) bits make the section bigger.
 */
export function bootSectionBytes(part: AvrPart, fuse: string | undefined): number | undefined {
  if (fuse === undefined) return undefined;
  const value = parseFuse(fuse);
  if (value === undefined) return undefined;
  const bootsz = (value >> 1) & 0b11;
  return part.boot.smallestWords * 2 * 2 ** (3 - bootsz);
}

export function parseFuse(text: string): number | undefined {
  const m = /^\s*0x([0-9a-f]{1,2})\s*$/i.exec(text);
  if (!m?.[1]) return undefined;
  return Number.parseInt(m[1], 16);
}

/** `1e950f` -> `1E 95 0F`, the way datasheets and avrdude's own messages print it. */
export function formatSignature(signature: string): string {
  return (signature.match(/../g) ?? []).map((b) => b.toUpperCase()).join(' ');
}
