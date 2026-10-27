/**
 * Naming the program that is holding an ST-Link.
 *
 * "ST-LINK USB communication error" is what the programmer says when another
 * program has the probe open, and it names neither the program nor the fix.
 * Listing processes is cheap and turns that into "STM32CubeIDE's GDB server is
 * running: stop the debug session". This is advisory: a match means the
 * program is running, not proven to hold this particular probe.
 */

import type { ProcessRunner, ResolvedExecutable } from '../../core/process/runner.js';

interface KnownHolder {
  pattern: RegExp;
  describe: string;
}

/** Process image names, matched case-insensitively against the start of the name. */
const KNOWN: KnownHolder[] = [
  {
    pattern: /^ST-LINK_gdbserver/i,
    describe: 'ST-LINK GDB server (an STM32CubeIDE debug session)',
  },
  {
    pattern: /^openocd/i,
    describe: 'OpenOCD (a debug session, e.g. from STM32CubeIDE or VS Code)',
  },
  {
    pattern: /^STM32CubeProgrammer(\.exe)?$/i,
    describe: 'the STM32CubeProgrammer window (disconnect it there)',
  },
  { pattern: /^STM32_Programmer_CLI/i, describe: 'another STM32_Programmer_CLI run' },
  { pattern: /^pyocd/i, describe: 'pyOCD' },
  { pattern: /^UV4(\.exe)?$/i, describe: 'Keil uVision' },
  { pattern: /^IarIdePm(\.exe)?$/i, describe: 'IAR Embedded Workbench' },
  {
    pattern: /^stm32cubeide(\.exe)?$/i,
    describe: 'STM32CubeIDE (only a problem while a debug session is running)',
  },
  {
    pattern: /^stlinkserver/i,
    describe: 'ST-LINK server (shares the probe; another tool may hold it through the server)',
  },
];

/** Parses `tasklist /FO CSV /NH` or `ps -axo comm=` output into image names. */
export function processNames(output: string): string[] {
  const names: string[] = [];
  for (const raw of output.replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.trim();
    if (line.length === 0) continue;
    const csv = /^"([^"]+)"/.exec(line);
    const name = csv?.[1] ?? line.split('/').pop() ?? line;
    names.push(name);
  }
  return names;
}

export function knownHolders(names: readonly string[]): string[] {
  const found: string[] = [];
  for (const holder of KNOWN) {
    if (names.some((n) => holder.pattern.test(n)) && !found.includes(holder.describe)) {
      found.push(holder.describe);
    }
  }
  return found;
}

export function listerArgs(platform: string): string[] {
  return platform === 'win32' ? ['/FO', 'CSV', '/NH'] : ['-axo', 'comm='];
}

/** Never throws: naming the holder is a nicety on top of an error already being reported. */
export async function detectHolders(
  runner: ProcessRunner,
  lister: ResolvedExecutable | undefined,
  platform: string,
): Promise<string[]> {
  if (!lister) return [];
  try {
    const result = await runner.run(lister, listerArgs(platform), { timeoutMs: 10_000 });
    if (result.code !== 0) return [];
    return knownHolders(processNames(result.stdout));
  } catch {
    return [];
  }
}
