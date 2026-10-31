/**
 * Whether the Arduino IDE is running, which sketch its window shows, and
 * whether its Serial Monitor is holding a port.
 *
 * Read from the Windows process list. `tasklist /V` adds a window-title column,
 * and IDE 2.x titles its window `<sketch> | Arduino IDE <version>`, which is the
 * only place outside the IDE's private storage that says what is open. Two
 * limits follow from where the information comes from, and are reported rather
 * than hidden:
 *
 *   - Windows lists one title per process. Every IDE window belongs to the one
 *     Electron main process, so with several windows open only one title is
 *     visible and the others are not listed (verified: once a second sketch
 *     was opened, only its title was listed).
 *   - The title carries the sketch's folder name, not its path. A path is
 *     inferred from the IDE's recent-sketch history, which is a guess when two
 *     sketches share a name.
 *
 * The Serial Monitor runs as its own `serial-monitor.exe`, which holds the port
 * open for as long as the monitor tab is connected; avrdude then fails with
 * "Access is denied". Which port it holds is not visible in the process list.
 *
 * Real `tasklist` output is recorded in test/fixtures/arduino-ide/2.3.10/win32.
 *
 * On macOS and Linux the process list comes from `ps`, which answers whether the
 * IDE and its Serial Monitor run but has no window titles, so which sketch is
 * open there stays unknown and is reported as such. [R] The `ps` flags are from
 * its POSIX and BSD man pages, and the command lines from the IDE's packaging: no
 * macOS or Linux machine was available.
 */

import type { OsInfo } from '../../../core/os/platform.js';
import type { ProcessRunner } from '../../../core/process/runner.js';
import type { ToolchainLocator, ToolSpec } from '../../../core/toolchain/locator.js';
import type { SuspectedHolder } from '../port-holder.js';
import { parseTasklistCsv, suspectsAmong, tasklistArgv, tasklistPath } from '../port-holder.js';

const TASKLIST_TIMEOUT_MS = 10_000;
export const IDE_IMAGE_NAME = 'Arduino IDE.exe';

/** Like `WINDOWS_TASKLIST`: existence is the check, and `ps` is at a fixed path on both. */
export const POSIX_PS: ToolSpec = {
  id: 'posix-ps',
  binaryNames: [],
  candidates: (os) => (os.platform === 'win32' ? [] : ['/bin/ps', '/usr/bin/ps']),
  versionArgs: [],
  parseVersion: () => undefined,
  probeVersion: async () => undefined,
};

/** Every process, untruncated: `-ww` matters because IDE paths run long. */
export function psArgv(): string[] {
  return ['-A', '-ww', '-o', 'pid=', '-o', 'args='];
}

export function parsePsOutput(stdout: string): Array<{ pid: number; args: string }> {
  const rows: Array<{ pid: number; args: string }> = [];
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(.+)$/.exec(line);
    if (match?.[1] && match[2]) rows.push({ pid: Number(match[1]), args: match[2] });
  }
  return rows;
}

/**
 * The macOS bundle path covers its helpers and backend too; on Linux the Electron
 * binary is named `arduino-ide` whether unzipped or mounted from an AppImage.
 */
const POSIX_IDE_PROCESS = /Arduino IDE\.app\/|(?:^|\/)arduino-ide(?:\s|$)/;
const POSIX_SERIAL_MONITOR = /(?:^|\/)serial-monitor(?:\s|$)/;

/**
 * `tasklist.exe` as a located tool, so the executable is minted by the locator
 * like every other. Its existence is the whole check: running it bare would
 * cost a process listing for nothing.
 */
export const WINDOWS_TASKLIST: ToolSpec = {
  id: 'windows-tasklist',
  binaryNames: [],
  candidates: (os) => (os.platform === 'win32' ? [tasklistPath(os)] : []),
  versionArgs: [],
  parseVersion: () => undefined,
  probeVersion: async () => undefined,
};

/** `/FI` is applied by tasklist itself, so the image name is never matched here by hand. */
export function ideTasklistArgv(): string[] {
  return ['/V', '/FO', 'CSV', '/NH', '/FI', `IMAGENAME eq ${IDE_IMAGE_NAME}`];
}

/**
 * Splits one CSV row as tasklist writes it: every field quoted, `""` for a
 * literal quote. The memory column carries locale digit grouping (`1,66,008 K`)
 * so the commas inside quotes matter.
 */
export function splitCsvRow(line: string): string[] | undefined {
  const fields: string[] = [];
  let i = 0;
  const text = line.trim();
  if (!text.startsWith('"')) return undefined;
  while (i < text.length) {
    if (text[i] !== '"') return undefined;
    let value = '';
    i++;
    for (;;) {
      if (i >= text.length) return undefined;
      const ch = text[i];
      if (ch === '"') {
        if (text[i + 1] === '"') {
          value += '"';
          i += 2;
          continue;
        }
        i++;
        break;
      }
      value += ch;
      i++;
    }
    fields.push(value);
    if (i >= text.length) break;
    if (text[i] !== ',') return undefined;
    i++;
  }
  return fields;
}

export interface IdeProcess {
  pid: number;
  /** Absent for the IDE's helper processes, which own no window. */
  windowTitle?: string;
}

/**
 * Rows of `tasklist /V /FO CSV /NH`. The window title is the last of nine
 * columns. `N/A` means no window; tasklist writes that in English on the
 * machine recorded, and a localised build may not [R], so any title that is
 * not an IDE title is simply not recognised later.
 */
export function parseVerboseTasklist(stdout: string): IdeProcess[] {
  const out: IdeProcess[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const fields = splitCsvRow(line);
    if (!fields || fields.length < 9) continue;
    const pid = Number(fields[1]);
    if (!Number.isInteger(pid)) continue;
    const title = fields[fields.length - 1] ?? '';
    out.push(title && title !== 'N/A' ? { pid, windowTitle: title } : { pid });
  }
  return out;
}

export interface IdeWindow {
  pid: number;
  title: string;
  sketchName: string;
  ideVersion: string;
  /**
   * True when the title carries an unsaved-changes marker. Theia prefixes the
   * title with "● " for a dirty editor; not observed on IDE 2.3.10 [R], so
   * false means "no marker seen", never "certainly saved".
   */
  dirtyMarker: boolean;
}

/** `demo_display_2 | Arduino IDE 2.3.10`, as recorded. */
const IDE_TITLE = /^(●\s*)?(.+?) \| Arduino IDE (\d+\.\d+\.\d+\S*)$/;

export function parseIdeWindowTitle(pid: number, title: string): IdeWindow | undefined {
  const m = IDE_TITLE.exec(title.trim());
  if (!m?.[2] || !m[3]) return undefined;
  return {
    pid,
    title,
    sketchName: m[2].trim(),
    ideVersion: m[3],
    dirtyMarker: m[1] !== undefined,
  };
}

export interface IdeProcessReport {
  /** 'unknown' when the process list could not be read. */
  running: boolean | 'unknown';
  processCount: number;
  windows: IdeWindow[];
  /** False where the process list has no titles, so an empty `windows` says nothing. */
  windowTitles?: boolean;
  /** Programs known to hold serial ports, `serial-monitor.exe` among them. */
  portHolders: SuspectedHolder[];
  serialMonitorRunning: boolean | 'unknown';
  notes: string[];
}

/** Never throws: a status report with "unknown" beats no report. */
export async function inspectIdeProcesses(
  os: OsInfo,
  runner: ProcessRunner,
  locator: Pick<ToolchainLocator, 'locate'>,
  signal?: AbortSignal,
): Promise<IdeProcessReport> {
  const unknown: IdeProcessReport = {
    running: 'unknown',
    processCount: 0,
    windows: [],
    portHolders: [],
    serialMonitorRunning: 'unknown',
    notes: [],
  };
  if (os.platform !== 'win32') return inspectWithPs(unknown, os, runner, locator, signal);
  const tasklist = await locator.locate(WINDOWS_TASKLIST);
  if (!tasklist) {
    unknown.notes.push(`tasklist.exe was not found at ${tasklistPath(os)}.`);
    return unknown;
  }

  const options = {
    timeoutMs: TASKLIST_TIMEOUT_MS,
    platform: 'win32' as const,
    ...(signal ? { signal } : {}),
  };
  const [ide, all] = await Promise.allSettled([
    runner.run(tasklist.path, ideTasklistArgv(), options),
    runner.run(tasklist.path, tasklistArgv(), options),
  ]);

  const report: IdeProcessReport = { ...unknown, notes: [] };
  if (ide.status === 'fulfilled' && ide.value.code === 0) {
    const processes = parseVerboseTasklist(ide.value.stdout);
    report.running = processes.length > 0;
    report.processCount = processes.length;
    report.windows = processes.flatMap((p) => {
      const w = p.windowTitle ? parseIdeWindowTitle(p.pid, p.windowTitle) : undefined;
      return w ? [w] : [];
    });
  } else {
    report.notes.push('Could not list Arduino IDE processes.');
  }
  if (all.status === 'fulfilled' && all.value.code === 0) {
    report.portHolders = suspectsAmong(parseTasklistCsv(all.value.stdout));
    report.serialMonitorRunning = report.portHolders.some(
      (h) => h.image.toLowerCase() === 'serial-monitor.exe',
    );
  } else {
    report.notes.push('Could not list running programs to look for a Serial Monitor.');
  }
  return report;
}

async function inspectWithPs(
  unknown: IdeProcessReport,
  os: OsInfo,
  runner: ProcessRunner,
  locator: Pick<ToolchainLocator, 'locate'>,
  signal?: AbortSignal,
): Promise<IdeProcessReport> {
  const noTitles = 'Window titles are not available here, so which sketch is open is unknown.';
  const ps = await locator.locate(POSIX_PS);
  if (!ps) {
    unknown.notes.push('`ps` was not found at /bin/ps or /usr/bin/ps.');
    return unknown;
  }
  let stdout: string;
  try {
    const run = await runner.run(ps.path, psArgv(), {
      timeoutMs: TASKLIST_TIMEOUT_MS,
      platform: os.platform,
      ...(signal ? { signal } : {}),
    });
    if (run.code !== 0) throw new Error(`ps exited ${run.code}`);
    stdout = run.stdout;
  } catch {
    unknown.notes.push('Could not list running programs.');
    return unknown;
  }

  const rows = parsePsOutput(stdout);
  const ide = rows.filter((r) => POSIX_IDE_PROCESS.test(r.args));
  const monitors = rows.filter((r) => POSIX_SERIAL_MONITOR.test(r.args));
  return {
    running: ide.length > 0,
    processCount: ide.length,
    windows: [],
    windowTitles: false,
    portHolders: suspectsAmong(monitors.map((m) => ({ image: 'serial-monitor', pid: m.pid }))),
    serialMonitorRunning: monitors.length > 0,
    notes: ide.length > 0 ? [noTitles] : [],
  };
}
