/**
 * Which program holds a serial port an uploader could not open.
 *
 * Windows does not say who has a serial port open, and finding out for certain
 * needs a handle enumeration (Sysinternals Handle) this server does not run.
 * What is cheap is the process list: if the Arduino IDE 2.x Serial Monitor
 * (`serial-monitor.exe`) is running, it is almost always the holder, and naming
 * it turns "something has the port" into "close the Serial Monitor". That result
 * is only ever a suspicion, and is worded as one: a running PuTTY may be
 * connected to a different port entirely.
 *
 * macOS and Linux can answer properly, because `lsof <device>` names the process
 * that has the device open. Those results are marked `certain`. `fuser` is the
 * fallback on Linux, where lsof is not always installed, and gives only a pid.
 * [R] Both are written from their man pages: no macOS or Linux machine was
 * available, so neither has been run.
 *
 * A failure to look is swallowed, because this only enriches an error that is
 * already accurate.
 *
 * `tasklist.exe /FO CSV /NH` output was read on Windows 11; the row format is
 * in test/fixtures/arduino-cli/1.5.1/win32.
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
  /** The OS reported this process has the port open, rather than it merely running. */
  certain?: boolean;
}

/** Lower-case image names of programs known to hold a serial port open while they run. */
const KNOWN_HOLDERS: Record<string, string> = {
  'serial-monitor.exe': 'the Arduino IDE 2.x Serial Monitor or Serial Plotter',
  'serial-monitor': 'the Arduino IDE 2.x Serial Monitor or Serial Plotter',
  'putty.exe': 'PuTTY',
  putty: 'PuTTY',
  'ttermpro.exe': 'Tera Term',
  'coolterm.exe': 'CoolTerm',
  coolterm: 'CoolTerm',
  'realterm.exe': 'RealTerm',
  screen: 'GNU screen',
  minicom: 'minicom',
  picocom: 'picocom',
  tio: 'tio',
};

/** The IDE's monitor, under either spelling, whose advice names the IDE rather than a program. */
export function isArduinoSerialMonitor(image: string): boolean {
  const lower = image.toLowerCase();
  return lower === 'serial-monitor.exe' || lower === 'serial-monitor';
}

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

/**
 * `-F pc` asks for machine-readable output: one field per line, the first
 * character naming it. `--` ends the options, so the device cannot be read as a
 * flag, though it is only ever a `/dev/` path here.
 */
export function lsofArgv(device: string): string[] {
  return ['-F', 'pc', '--', device];
}

/** [R] `p<pid>` opens a process set and `c<command>` follows; other fields are ignored. */
export function parseLsofFields(stdout: string): Array<{ image: string; pid: number }> {
  const found: Array<{ image: string; pid: number }> = [];
  let pid: number | undefined;
  for (const line of stdout.split(/\r?\n/)) {
    if (line.startsWith('p')) {
      const parsed = Number(line.slice(1));
      pid = Number.isInteger(parsed) ? parsed : undefined;
    } else if (line.startsWith('c') && pid !== undefined) {
      found.push({ image: line.slice(1), pid });
      pid = undefined;
    }
  }
  return found;
}

/** [R] fuser prints the pids on stdout and the device name on stderr. */
export function parseFuserPids(stdout: string): number[] {
  return stdout
    .split(/\s+/)
    .filter((word) => /^\d+$/.test(word))
    .map(Number);
}

/** Fixed paths: the executable must never come from a tool argument or a guessed PATH. */
const LSOF_PATHS = ['/usr/sbin/lsof', '/usr/bin/lsof', '/bin/lsof', '/sbin/lsof'];
const FUSER_PATHS = ['/usr/bin/fuser', '/bin/fuser', '/usr/sbin/fuser', '/sbin/fuser'];

async function holdersOfDevice(
  device: string,
  runner: ProcessRunner,
  platform: NodeJS.Platform,
  signal?: AbortSignal,
): Promise<SuspectedHolder[]> {
  const options = { timeoutMs: TASKLIST_TIMEOUT_MS, platform, ...(signal ? { signal } : {}) };

  for (const candidate of LSOF_PATHS) {
    try {
      const run = await runner.run(markResolved(candidate), lsofArgv(device), options);
      // lsof exits 1 when nothing has the file open, which is a real answer.
      return parseLsofFields(run.stdout).map((p) => ({
        image: p.image,
        pid: p.pid,
        description: KNOWN_HOLDERS[p.image.toLowerCase()] ?? p.image,
        certain: true,
      }));
    } catch {
      // Not at this path; try the next.
    }
  }

  if (platform !== 'linux') return [];
  for (const candidate of FUSER_PATHS) {
    try {
      const run = await runner.run(markResolved(candidate), [device], options);
      return parseFuserPids(run.stdout).map((pid) => ({
        image: `pid ${pid}`,
        pid,
        description: `process ${pid}`,
        certain: true,
      }));
    } catch {
      // Not at this path; try the next.
    }
  }
  return [];
}

/**
 * Never throws; an empty list means "nothing recognised", not "nothing holds the
 * port". On Windows the port is not needed; elsewhere it is what is asked about.
 */
export async function findSuspectedPortHolders(
  os: OsInfo,
  runner: ProcessRunner,
  signal?: AbortSignal,
  port?: string,
): Promise<SuspectedHolder[]> {
  if (os.platform !== 'win32') {
    if (!port?.startsWith('/dev/')) return [];
    return holdersOfDevice(port, runner, os.platform, signal);
  }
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
