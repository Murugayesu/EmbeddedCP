/**
 * The Arduino IDE companion's view of the desktop: what is installed, what is
 * running, which sketch the IDE shows, and what a given sketch looks like on
 * disk. Shared by `arduino_ide_status` (which reports it) and
 * `arduino_sketch_write` (which uses it to warn before replacing a file a
 * person has open).
 *
 * Everything here only reads: files the IDE keeps, the process list, and the
 * sketch folder. Nothing starts the IDE.
 */

import fs from 'node:fs/promises';
import type { OsInfo } from '../../../core/os/platform.js';
import type { LocatedTool, LocateSource } from '../../../core/toolchain/locator.js';
import type { AdapterContext } from '../../types.js';
import { isInside, resolveInsideRoots } from '../paths.js';
import type { SuspectedHolder } from '../port-holder.js';
import { isArduinoSerialMonitor } from '../port-holder.js';
import type { IdeInstall } from './install.js';
import { arduinoIdeSpec, listIdeInstalls, preferredInstallOrder } from './install.js';
import type { IdeProcessReport, IdeWindow } from './processes.js';
import { inspectIdeProcesses } from './processes.js';
import { SKETCH_EXTENSIONS, sha256 } from './sketch-files.js';
import type { SketchYamlDefaults } from './sketch-yaml.js';
import { readSketchYaml } from './sketch-yaml.js';
import type { IdeSettings, RecentSketch } from './state.js';
import { readIdeSettings, readRecentSketches } from './state.js';

export type SketchIdeState =
  | 'shown-in-ide'
  | 'same-name-shown-in-ide'
  | 'not-in-visible-ide-window'
  | 'ide-not-running'
  | 'unknown';

function samePath(a: string, b: string, os: OsInfo): boolean {
  return os.platform === 'linux' ? a === b : a.toLowerCase() === b.toLowerCase();
}

function sameName(a: string, b: string, os: OsInfo): boolean {
  return samePath(a, b, os);
}

/** Best guess at a window's sketch folder: the most recent sketch with that name. */
export function windowSketchPath(
  window: IdeWindow,
  recent: readonly RecentSketch[],
  os: OsInfo,
): string | undefined {
  return recent.find((r) => sameName(os.path.basename(r.path), window.sketchName, os))?.path;
}

/**
 * Whether the IDE is visibly showing `sketchDir`. Only a positive answer is
 * certain: Windows reports one window title for the whole IDE, so a sketch in
 * a second window reads as "not in a visible window".
 */
export function sketchIdeState(
  sketchDir: string,
  report: IdeProcessReport,
  recent: readonly RecentSketch[],
  os: OsInfo,
): { state: SketchIdeState; window?: IdeWindow } {
  if (report.running === 'unknown') return { state: 'unknown' };
  if (!report.running) return { state: 'ide-not-running' };
  // With no titles at all, "not in a visible window" would be a claim nothing supports.
  if (report.windowTitles === false) return { state: 'unknown' };
  const name = os.path.basename(sketchDir);
  const window = report.windows.find((w) => sameName(w.sketchName, name, os));
  if (!window) return { state: 'not-in-visible-ide-window' };
  const guess = windowSketchPath(window, recent, os);
  if (guess !== undefined && !samePath(guess, sketchDir, os)) {
    return { state: 'same-name-shown-in-ide', window };
  }
  return { state: 'shown-in-ide', window };
}

export interface SketchFileStatus {
  name: string;
  bytes: number;
  sha256: string;
  modifiedAt: string;
  modifiedSecondsAgo: number;
  content?: string;
  /** Set when content was asked for but left out to keep the result small. */
  contentOmitted?: boolean;
}

export interface SketchStatus {
  path: string;
  name: string;
  source: 'argument' | 'ide-window' | 'recent';
  insideProjectRoots: boolean;
  exists: boolean;
  mainIno: string;
  mainInoPresent: boolean;
  ide: SketchIdeState;
  files?: SketchFileStatus[];
  sketchYaml?: SketchYamlDefaults;
  /** Only checked when sketch.yaml names a port. */
  defaultPortConnected?: boolean;
}

export interface IdeStatus {
  ide: {
    installed: boolean;
    path?: string;
    version?: string;
    /** 'override' when ARDUINO_IDE_PATH (or config) named it. */
    source?: LocateSource;
    /** Every install at a well-known location; there may be more than one. */
    installs: IdeInstall[];
  };
  running: boolean | 'unknown';
  windows: Array<{
    pid: number;
    sketchName: string;
    ideVersion: string;
    sketchPath?: string;
    unsavedMarker: boolean;
  }>;
  serialMonitorRunning: boolean | 'unknown';
  portHolders: SuspectedHolder[];
  settings: IdeSettings;
  recentSketches: Array<{ path: string; lastOpenedAt?: string; insideProjectRoots: boolean }>;
  sketch?: SketchStatus;
  hints: string[];
  notes: string[];
}

export interface StatusRequest {
  sketch?: string | undefined;
  includeContent?: boolean | undefined;
  signal?: AbortSignal | undefined;
  now: number;
}

const RECENT_LIMIT = 5;
/**
 * Content is printed in the text block (the one channel every client reads) and
 * also sits in the structured data, so it is paid for twice; 16k keeps both
 * well under the registrar's result cap.
 */
export const CONTENT_BUDGET_CHARS = 16_000;
const PORT_CHECK_TIMEOUT_MS = 5_000;

/** The first recent sketch whose folder is still on disk. */
export async function firstExistingSketch(
  recent: readonly RecentSketch[],
): Promise<string | undefined> {
  for (const r of recent) {
    const stat = await fs.stat(r.path).catch(() => undefined);
    if (stat?.isDirectory()) return r.path;
  }
  return undefined;
}

export async function collectIdeStatus(
  ctx: AdapterContext,
  request: StatusRequest,
): Promise<IdeStatus> {
  const { os } = ctx;
  const roots = ctx.config.projectRoots;

  const [installs, processes, settings, recent] = await Promise.all([
    listIdeInstalls(os),
    inspectIdeProcesses(os, ctx.runner, ctx.locator, request.signal),
    readIdeSettings(os),
    readRecentSketches(os),
  ]);

  const insideRoots = (p: string) => roots.some((r) => isInside(p, os.path.resolve(r), os.path));

  const status: IdeStatus = {
    ide: { installed: false, installs },
    running: processes.running,
    windows: processes.windows.map((w) => {
      const sketchPath = windowSketchPath(w, recent, os);
      return {
        pid: w.pid,
        sketchName: w.sketchName,
        ideVersion: w.ideVersion,
        ...(sketchPath ? { sketchPath } : {}),
        unsavedMarker: w.dirtyMarker,
      };
    }),
    serialMonitorRunning: processes.serialMonitorRunning,
    portHolders: processes.portHolders,
    settings,
    recentSketches: recent.slice(0, RECENT_LIMIT).map((r) => ({
      path: r.path,
      ...(r.lastOpenedAt === undefined
        ? {}
        : { lastOpenedAt: new Date(r.lastOpenedAt).toISOString() }),
      insideProjectRoots: insideRoots(r.path),
    })),
    hints: [],
    notes: [...processes.notes],
  };

  const located = await locateIde(ctx, installs, processes);
  if (located) {
    status.ide.installed = true;
    status.ide.path = located.path;
    status.ide.source = located.source;
    if (located.version) status.ide.version = located.version;
    if (!installs.some((i) => samePath(i.path, located.path, os))) {
      status.ide.installs = [
        { path: located.path, ...(located.version ? { version: located.version } : {}) },
        ...installs,
      ];
    }
  }

  // Which sketch to describe: the one asked for, else the one the IDE shows,
  // else the most recent one that still exists. The IDE never prunes its
  // recent list, so its first entry can be a deleted folder, and describing
  // that would show the model a sketch that "does not exist yet".
  let target: { path: string; source: SketchStatus['source'] } | undefined;
  if (request.sketch) {
    target = {
      path: await resolveInsideRoots(request.sketch, roots, { label: 'sketch', mustExist: false }),
      source: 'argument',
    };
  } else {
    const shown = status.windows.find((w) => w.sketchPath)?.sketchPath;
    const lastExisting = shown ? undefined : await firstExistingSketch(recent);
    if (shown) target = { path: shown, source: 'ide-window' };
    else if (lastExisting) target = { path: lastExisting, source: 'recent' };
  }

  if (target) {
    status.sketch = await describeSketch(ctx, target, processes, recent, request);
  }
  status.hints = buildHints(status, processes);
  return status;
}

/**
 * The IDE executable to report and to launch, minted by the locator. An
 * `ARDUINO_IDE_PATH` override wins; otherwise the install whose version a
 * window shows, else the newest. Undefined when there is none.
 */
export function locateIde(
  ctx: AdapterContext,
  installs: readonly IdeInstall[],
  processes: IdeProcessReport | undefined,
): Promise<LocatedTool | undefined> {
  const order = preferredInstallOrder(
    installs,
    (processes?.windows ?? []).map((w) => w.ideVersion),
  );
  return ctx.locator.locate(arduinoIdeSpec(ctx.os, order), { refresh: true });
}

async function describeSketch(
  ctx: AdapterContext,
  target: { path: string; source: SketchStatus['source'] },
  processes: IdeProcessReport,
  recent: readonly RecentSketch[],
  request: StatusRequest,
): Promise<SketchStatus> {
  const { os } = ctx;
  const name = os.path.basename(target.path);
  const mainIno = `${name}.ino`;
  const inside =
    target.source === 'argument' ||
    ctx.config.projectRoots.some((r) => isInside(target.path, os.path.resolve(r), os.path));

  const sketch: SketchStatus = {
    path: target.path,
    name,
    source: target.source,
    insideProjectRoots: inside,
    exists: false,
    mainIno,
    mainInoPresent: false,
    ide: sketchIdeState(target.path, processes, recent, os).state,
  };
  if (!inside) return sketch;

  // Re-proved through the shared check, which also resolves symlinks.
  let dir: string;
  try {
    dir = await resolveInsideRoots(target.path, ctx.config.projectRoots, { label: 'sketch' });
  } catch {
    return sketch;
  }

  let entries: string[];
  try {
    entries = await fs.readdir(dir);
  } catch {
    return sketch;
  }
  sketch.exists = true;
  sketch.mainInoPresent = entries.includes(mainIno);

  const sources = entries
    .filter((e) => (SKETCH_EXTENSIONS as readonly string[]).includes(os.path.extname(e)))
    // The main file first: it is the one a reader needs if the budget runs out.
    .sort((a, b) => (a === mainIno ? -1 : b === mainIno ? 1 : a.localeCompare(b)));

  let budget = CONTENT_BUDGET_CHARS;
  const files: SketchFileStatus[] = [];
  for (const entry of sources) {
    const file = os.path.join(dir, entry);
    try {
      const stat = await fs.lstat(file);
      if (!stat.isFile()) continue;
      const data = await fs.readFile(file);
      const info: SketchFileStatus = {
        name: entry,
        bytes: data.length,
        sha256: sha256(data),
        modifiedAt: stat.mtime.toISOString(),
        modifiedSecondsAgo: Math.max(0, Math.round((request.now - stat.mtimeMs) / 1000)),
      };
      if (request.includeContent) {
        const text = data.toString('utf8');
        if (text.length <= budget) {
          info.content = text;
          budget -= text.length;
        } else {
          info.contentOmitted = true;
        }
      }
      files.push(info);
    } catch {
      // Vanished or unreadable between listing and reading.
    }
  }
  sketch.files = files;

  const yaml = await readSketchYaml(dir, os);
  if (yaml) {
    sketch.sketchYaml = yaml;
    if (yaml.default_port) {
      const connected = await portConnected(ctx, yaml.default_port);
      if (connected !== undefined) sketch.defaultPortConnected = connected;
    }
  }
  return sketch;
}

async function portConnected(ctx: AdapterContext, port: string): Promise<boolean | undefined> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const ports = await Promise.race([
      ctx.enumerator.list(),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), PORT_CHECK_TIMEOUT_MS);
      }),
    ]);
    if (!ports) return undefined;
    return ports.some((p) => samePath(p.path, port, ctx.os));
  } catch {
    return undefined;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function serialMonitorHint(): string {
  return (
    'Ask the user to close the Arduino IDE Serial Monitor (or Plotter) before arduino_upload or ' +
    'serial_open: while it runs, its serial-monitor process holds the port it is connected to ' +
    'and both fail on that port. Which port it holds is not visible from the process list.'
  );
}

export function autosaveWarning(settings: IdeSettings): string {
  if (settings.autoSave === 'off') {
    return (
      'Auto save is off in the IDE. If the user has unsaved edits there, the IDE keeps showing ' +
      'their version and saving it will overwrite this change; ask them to check the editor.'
    );
  }
  return (
    `The IDE auto-saves (${settings.autoSave}, ${settings.autoSaveDelayMs} ms) and reloads a ` +
    'changed file only when its editor has no unsaved edits. If the user typed in the last ' +
    'moment, their save can replace this change; ask them to confirm the editor shows it.'
  );
}

function buildHints(status: IdeStatus, processes: IdeProcessReport): string[] {
  const hints: string[] = [];
  if (!status.ide.installed) {
    hints.push(
      'Arduino IDE 2.x was not found. arduino_sketch_write and arduino_compile still work; ' +
        'openInIde needs the IDE (or ARDUINO_IDE_PATH set to its executable).',
    );
  }
  if (processes.serialMonitorRunning === true) hints.push(serialMonitorHint());
  for (const holder of processes.portHolders) {
    if (isArduinoSerialMonitor(holder.image)) continue;
    hints.push(
      `${holder.description} is running and may hold a serial port; close it before uploading to that port.`,
    );
  }
  if (status.running === true && status.windows.length === 0 && processes.windowTitles !== false) {
    hints.push('The IDE is running but no sketch window title was visible (it may be starting).');
  }
  if (processes.windows.length > 0) {
    hints.push(
      'Windows reports one window title for the whole IDE (normally the sketch opened last); ' +
        'other open sketch windows are not listed.',
    );
  }

  const sketch = status.sketch;
  if (sketch) {
    if (!sketch.insideProjectRoots) {
      hints.push(
        `${sketch.path} is outside the configured project roots, so it can be neither read nor ` +
          'written here; add its folder to EMBEDDED_MCP_PROJECT_ROOTS to work on it.',
      );
    } else if (sketch.exists && !sketch.mainInoPresent) {
      hints.push(`The folder has no ${sketch.mainIno}; arduino-cli will not treat it as a sketch.`);
    }
    if (sketch.ide === 'shown-in-ide') {
      if (status.windows.some((w) => w.unsavedMarker)) {
        hints.push('The IDE window title shows unsaved changes; ask the user to save first.');
      }
      hints.push(autosaveWarning(status.settings));
    }
    if (sketch.ide === 'same-name-shown-in-ide') {
      hints.push(
        'The IDE shows a different sketch with the same folder name; openInIde will open a new window.',
      );
    }
    const yaml = sketch.sketchYaml;
    if (yaml?.default_fqbn) {
      hints.push(
        `sketch.yaml selects board ${yaml.default_fqbn}; pass it as fqbn to arduino_compile.`,
      );
    }
    if (yaml?.default_port && sketch.defaultPortConnected === false) {
      hints.push(
        `sketch.yaml sets default_port ${yaml.default_port}, which is not connected. arduino-cli ` +
          '1.5.1 then refuses to compile this sketch ("Error getting port metadata"), even with an ' +
          'explicit fqbn; connect the board or remove the default_port line.',
      );
    }
  }
  return hints;
}
