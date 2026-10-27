/**
 * A best guess at which program holds a COM port avrdude could not open.
 *
 * Windows does not say who has a serial port open, and finding out for certain
 * needs a handle enumeration (Sysinternals Handle) this server does not run.
 * What is cheap is the process list: if the Arduino IDE 2.x Serial Monitor
 * (`serial-monitor.exe`) is running, it is almost always the holder, and naming
 * it turns "something has the port" into "close the Serial Monitor".
 *
 * The result is only ever a suspicion, and is worded as one: a running PuTTY
 * may be connected to a different port entirely. A failure to list processes
 * is swallowed, because this only enriches an error that is already accurate.
 *
 * `tasklist.exe /FO CSV /NH` output was read on Windows 11; the row format is
 * in fixtures/arduino-cli/1.5.1/win32.
 */

import type { OsInfo } from '../../core/os/platform.js';
import type { ProcessRunner } from '../../core/process/runner.js';
import { markResolved } from '../../core/process/runner.js';

const TASKLIST_TIMEOUT_MS = 5_000;

export interface SuspectedHolder {
  image: string;
  pid?: number;
  /** What the program is, in words the user will recognise. */
  description: string;
}

/** Lower-case image names of programs known to hold a serial port open while they run. */
const KNOWN_HOLDERS: Record<string, string> = {
  'serial-monitor.exe': 'the Arduino IDE 2.x Serial Monitor or Serial Plotter',
  'putty.exe': 'PuTTY',
  'ttermpro.exe': 'Tera Term',
  'coolterm.exe': 'CoolTerm',
  'realterm.exe': 'RealTerm',
};

/** `/NH` drops the header row; the image filter is applied here so one call finds every candidate. */
export function tasklistArgv(): string[] {
  return ['/FO', 'CSV', '/NH'];
}

export function tasklistPath(os: OsInfo): string {
  const root = os.env.SystemRoot ?? os.env.windir ?? 'C:\\Windows';
  return os.path.join(root, 'System32', 'tasklist.exe');
}

/**
 * Rows look like `"explorer.exe","12456","Console","1","3,87,800 K"`. The memory
 * column carries locale digit grouping, so a naive split on commas misreads it;
 * only the first two quoted fields are read.
 */
export function parseTasklistCsv(stdout: string): Array<{ image: string; pid?: number }> {
  const rows: Array<{ image: string; pid?: number }> = [];
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^"([^"]*)","(\d+)"/.exec(line.trim());
    if (!match?.[1]) continue;
    rows.push({ image: match[1], pid: Number(match[2]) });
  }
  return rows;
}

export function suspectsAmong(
  processes: Array<{ image: string; pid?: number }>,
): SuspectedHolder[] {
  const found: SuspectedHolder[] = [];
  for (const p of processes) {
    const description = KNOWN_HOLDERS[p.image.toLowerCase()];
    if (!description) continue;
    found.push({ image: p.image, description, ...(p.pid === undefined ? {} : { pid: p.pid }) });
  }
  return found;
}

/** Never throws; an empty list means "nothing recognised", not "nothing holds the port". */
export async function findSuspectedPortHolders(
  os: OsInfo,
  runner: ProcessRunner,
  signal?: AbortSignal,
): Promise<SuspectedHolder[]> {
  if (os.platform !== 'win32') return [];
  try {
    // Built from SystemRoot, never from tool input, so minting the executable
    // here cannot let an argument choose what runs.
    const run = await runner.run(markResolved(tasklistPath(os)), tasklistArgv(), {
      timeoutMs: TASKLIST_TIMEOUT_MS,
      platform: 'win32',
      ...(signal ? { signal } : {}),
    });
    if (run.code !== 0) return [];
    return suspectsAmong(parseTasklistCsv(run.stdout));
  } catch {
    return [];
  }
}
