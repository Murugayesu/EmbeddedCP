/**
 * Finding the code addresses in an ESP-IDF panic.
 *
 * The two CPU families report a crash differently. Xtensa prints a `Backtrace:`
 * line of `pc:sp` pairs, which is the call stack. RISC-V prints no such line: the
 * panic handler dumps registers (`MEPC`, `RA`) and raw `Stack memory:`, and
 * `idf.py monitor` reconstructs a stack by running gdb on that dump, which this
 * does not. Words from the stack dump that look like code are kept as a separate,
 * weaker kind of frame, because a stale return address looks the same as a live
 * one.
 *
 * The formats are from ESP-IDF 5.5.5 `components/esp_system/port/arch/*` and
 * `panic_handler.c`. [R] No chip has crashed for these tests: the panic text is
 * written to that format around addresses taken from a real ELF.
 */

export type FrameSource = 'pc' | 'backtrace' | 'ra' | 'stack';

export interface PanicAddress {
  address: string;
  source: FrameSource;
}

export interface PanicReport {
  /** e.g. `Core 0 panic'ed (LoadProhibited)`, `abort() was called`. */
  reason?: string;
  /** Set when the backtrace ended early because the stack itself was damaged. */
  corrupted: boolean;
  /** The hash the running firmware reports for itself, to compare with the ELF. */
  elfSha256Prefix?: string;
  addresses: PanicAddress[];
}

/** Enough for every frame of a deep stack, without one log becoming a huge command. */
export const MAX_ADDRESSES = 64;

const REASONS = [
  /Guru Meditation Error:\s*Core\s+(\d+)\s+panic'ed\s*\(([^)]*)\)/,
  /(abort\(\) was called at PC 0x[0-9a-fA-F]+ on core \d+)/,
  /(assert failed: .*)/,
  /(Stack smashing protect failure!)/,
  /(\*\*\*ERROR\*\*\* A stack overflow in task .*)/,
  /(Task watchdog got triggered.*)/,
];

/** Instruction and flash-mapped code all sit in 0x4xxxxxxx on every ESP32 family chip. */
const isCode = (value: number) => value >= 0x4000_0000 && value < 0x5000_0000;

const canonical = (value: string) => `0x${Number(value).toString(16).padStart(8, '0')}`;

export function parsePanic(text: string): PanicReport {
  const report: PanicReport = { corrupted: false, addresses: [] };
  const seen = new Set<string>();
  const add = (raw: string | undefined, source: FrameSource) => {
    if (!raw || !isCode(Number(raw))) return;
    const address = canonical(raw);
    if (seen.has(address) || report.addresses.length >= MAX_ADDRESSES) return;
    seen.add(address);
    report.addresses.push({ address, source });
  };

  let inStackDump = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!report.reason) report.reason = reasonIn(line);
    const sha = /ELF file SHA256:\s*([0-9a-fA-F]{8,64})/.exec(line)?.[1];
    if (sha) report.elfSha256Prefix = sha.toLowerCase();

    if (/^Backtrace:/.test(line)) {
      inStackDump = false;
      if (/CORRUPTED/.test(line)) report.corrupted = true;
      for (const m of line.matchAll(/(0x[0-9a-fA-F]{8}):0x[0-9a-fA-F]{8}/g)) add(m[1], 'backtrace');
      continue;
    }
    if (/^Stack memory:/.test(line)) {
      inStackDump = true;
      continue;
    }
    if (inStackDump) {
      const words = /^[0-9a-fA-F]{8}:\s+(.*)$/.exec(line)?.[1];
      if (words === undefined) {
        inStackDump = false;
      } else {
        for (const m of words.matchAll(/0x[0-9a-fA-F]{8}/g)) add(m[0], 'stack');
        continue;
      }
    }
    add(/\b(?:PC|MEPC)\s*:\s*(0x[0-9a-fA-F]{8})/.exec(line)?.[1], 'pc');
    // Not A0: on RISC-V that is an argument, and on Xtensa its top bits hold the
    // window size, while the Backtrace line already has the same call.
    add(/\bRA\s*:\s*(0x[0-9a-fA-F]{8})/.exec(line)?.[1], 'ra');
    add(/abort\(\) was called at PC (0x[0-9a-fA-F]+)/.exec(line)?.[1], 'pc');
  }
  return report;
}

function reasonIn(line: string): string | undefined {
  for (const re of REASONS) {
    const m = re.exec(line);
    if (!m) continue;
    return m[2] !== undefined ? `Core ${m[1]} panic'ed (${m[2]})` : m[1];
  }
  return undefined;
}

export interface DecodedFrame {
  address: string;
  source: FrameSource;
  /** Absent when addr2line has no symbol there, as for code in ROM. */
  function?: string;
  file?: string;
  line?: number;
  /** Innermost first: calls the compiler inlined at this address. */
  inlined?: Array<{ function: string; file?: string; line?: number }>;
}

const LOCATION = /^(.*?) at (.*?):(\d+|\?)(?: \(discriminator \d+\))?$/;

function location(text: string): { function: string; file?: string; line?: number } | undefined {
  const m = LOCATION.exec(text.trim());
  if (!m) return undefined;
  const [, name = '??', file = '??', line = '?'] = m;
  if (name === '??') return undefined;
  return {
    function: name,
    ...(file !== '??' ? { file } : {}),
    ...(line !== '?' && line !== '0' ? { line: Number(line) } : {}),
  };
}

/**
 * Reads `addr2line -pfiaC`, one `0xADDR: name at file:line` line per address and
 * ` (inlined by) name at file:line` lines for what was folded into it.
 */
export function parseAddr2line(stdout: string, addresses: PanicAddress[]): DecodedFrame[] {
  const decoded = new Map<string, DecodedFrame>();
  let current: DecodedFrame | undefined;
  for (const raw of stdout.split(/\r?\n/)) {
    const head = /^(0x[0-9a-fA-F]+):\s*(.*)$/.exec(raw.trim());
    if (head) {
      const address = canonical(head[1] ?? '0');
      const found = location(head[2] ?? '');
      current = { address, source: 'backtrace', ...(found ?? {}) };
      decoded.set(address, current);
      continue;
    }
    const inlined = /^\(inlined by\)\s*(.*)$/.exec(raw.trim());
    const place = inlined ? location(inlined[1] ?? '') : undefined;
    if (current && place) current.inlined = [...(current.inlined ?? []), place];
  }
  return addresses.map((a) => ({ ...(decoded.get(a.address) ?? a), source: a.source }));
}
