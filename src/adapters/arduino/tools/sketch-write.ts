/**
 * `arduino_sketch_write`: puts the model's code into a sketch folder, where the
 * person's Arduino IDE shows it, and optionally opens it there.
 *
 * Many MCP clients (Claude Desktop among them) have no file-writing tool, so
 * without this the model can compile and flash but cannot hand the person code
 * they can see. The safety reasoning for replacing files a human may have open
 * lives in `ide/sketch-files.ts`; this module adds what only the desktop can
 * tell: whether the IDE is showing the sketch, and its auto-save setting, both
 * turned into warnings the model is expected to relay.
 *
 * Tier `local`: it writes project files and starts a desktop program, and
 * touches no hardware. The registrar requires `confirm: true`.
 */

import path from 'node:path';
import { z } from 'zod';
import { EmbeddedError } from '../../../core/errors.js';
import type { DetachedLauncher } from '../../../core/process/detached.js';
import { RealDetachedLauncher } from '../../../core/process/detached.js';
import type { ToolRegistrar } from '../../../mcp/registrar.js';
import { listIdeInstalls } from '../ide/install.js';
import type { IdeProcessReport } from '../ide/processes.js';
import { inspectIdeProcesses } from '../ide/processes.js';
import type { FilePlan, LineChange, SketchWriteLedger } from '../ide/sketch-files.js';
import {
  backupDirFor,
  commitSketchWrite,
  lineChange,
  MAX_FILE_BYTES,
  MAX_FILES,
  planSketchWrite,
  pruneBackups,
} from '../ide/sketch-files.js';
import type { RecentSketch } from '../ide/state.js';
import { readIdeSettings, readRecentSketches } from '../ide/state.js';
import type { SketchIdeState } from '../ide/status.js';
import { autosaveWarning, locateIde, serialMonitorHint, sketchIdeState } from '../ide/status.js';
import type { IdeToolDeps } from './ide.js';

interface WrittenFile {
  name: string;
  path: string;
  action: 'created' | 'overwritten' | 'unchanged';
  bytes: number;
  sha256: string;
  bytesBefore?: number;
  previousSha256?: string;
  lines?: LineChange;
  /** Copy of the replaced content, outside the sketch. */
  backup?: string;
}

interface OpenResult {
  launched: boolean;
  reason?: string;
  command?: string;
  pid?: number;
  idePath?: string;
  ideVersion?: string;
}

interface SketchWriteData {
  sketch: string;
  mainIno: string;
  folderCreated: boolean;
  files: WrittenFile[];
  ide: SketchIdeState;
  opened?: OpenResult;
  warnings: string[];
  next: string[];
}

const fileSchema = z.object({
  name: z
    .string()
    .min(1)
    .max(100)
    .describe('Bare file name, e.g. "blink.ino" or "config.h". No folders.'),
  content: z.string().describe('Complete file content (UTF-8). Replaces the whole file.'),
  expectedSha256: z
    .string()
    .regex(/^[0-9a-fA-F]{64}$/)
    .optional()
    .describe(
      'SHA-256 of the content you last saw (from arduino_ide_status or a previous write). ' +
        'The write is refused if the file has changed since, e.g. edited in the IDE.',
    ),
});

export function registerSketchWriteTool(
  reg: ToolRegistrar,
  deps: IdeToolDeps & { ledger: SketchWriteLedger; now: () => number },
): void {
  const launcher: DetachedLauncher = deps.launcher ?? new RealDetachedLauncher();

  reg.tool({
    name: 'arduino_sketch_write',
    title: 'Write an Arduino sketch',
    output: z.object({
      sketch: z.string(),
      mainIno: z.string(),
      folderCreated: z.boolean(),
      files: z.array(
        z.object({
          name: z.string(),
          path: z.string(),
          action: z.enum(['created', 'overwritten', 'unchanged']),
          bytes: z.number(),
          sha256: z.string(),
          bytesBefore: z.number().optional(),
          previousSha256: z.string().optional(),
          lines: z
            .object({
              linesBefore: z.number(),
              linesAfter: z.number(),
              added: z.number(),
              removed: z.number(),
              approximate: z.boolean(),
            })
            .optional(),
          backup: z.string().optional(),
        }),
      ),
      ide: z.enum([
        'shown-in-ide',
        'same-name-shown-in-ide',
        'not-in-visible-ide-window',
        'ide-not-running',
        'unknown',
      ]),
      opened: z
        .object({
          launched: z.boolean(),
          reason: z.string().optional(),
          command: z.string().optional(),
          pid: z.number().optional(),
          idePath: z.string().optional(),
          ideVersion: z.string().optional(),
        })
        .optional(),
      warnings: z.array(z.string()),
      next: z.array(z.string()),
    }),
    description:
      'Creates or updates source files in an Arduino sketch folder inside the project roots, so ' +
      'the user sees the code in the Arduino IDE; optionally opens the sketch there. The folder ' +
      'name must match its main .ino (folder "blink" needs "blink.ino"). Allowed: .ino .h .hpp ' +
      '.c .cpp .S. Existing files are only replaced with overwrite: true, and a file the user ' +
      'changed in the last few seconds is refused unless you pass its current expectedSha256 ' +
      '(from arduino_ide_status). Replaced content is backed up. Each file is written ' +
      'atomically. With files: [] and openInIde: true it only opens an existing sketch. ' +
      'Does not compile; use arduino_compile next.',
    destructive: 'local',
    input: z.object({
      sketch: z
        .string()
        .min(1)
        .describe(
          'Sketch folder path, e.g. C:\\Users\\me\\Documents\\Arduino\\blink. Created if missing.',
        ),
      files: z
        .array(fileSchema)
        .max(MAX_FILES)
        .describe(
          `Files to write (max ${MAX_FILES}, ${MAX_FILE_BYTES / 1024} KiB each, 1 MiB total). ` +
            'Files not listed are left alone.',
        ),
      overwrite: z
        .boolean()
        .optional()
        .describe('Replace files that already exist. Default false: an existing file is refused.'),
      openInIde: z
        .boolean()
        .optional()
        .describe(
          'Open the sketch in Arduino IDE 2.x afterwards (skipped if the IDE already shows it). Default false.',
        ),
    }),
    summarize: (data: SketchWriteData) => summarizeWrite(data),
    handler: async (args, tool): Promise<SketchWriteData> => {
      const { ctx } = deps;
      const os = ctx.os;
      const caseInsensitive = os.platform !== 'linux';
      const openInIde = args.openInIde === true;
      if (args.files.length === 0 && !openInIde) {
        throw new EmbeddedError('INVALID_ARGUMENT', 'No files to write.', {
          remediation: ['Pass at least one file, or openInIde: true to only open the sketch.'],
        });
      }

      const now = deps.now();
      const plan = await planSketchWrite(args.sketch, args.files, {
        roots: ctx.config.projectRoots,
        overwrite: args.overwrite === true,
        ledger: deps.ledger,
        now,
        caseInsensitive,
        host: os,
      });

      const replacing = plan.files.some((f) => f.action === 'overwrite');
      // The process list costs a few hundred milliseconds; only pay for it when
      // the answer changes what happens or what the user must be told.
      let processes: IdeProcessReport | undefined;
      let recent: RecentSketch[] = [];
      if (replacing || openInIde) {
        processes = await inspectIdeProcesses(os, ctx.runner, ctx.locator, tool.signal);
        if (processes.running === true) recent = await readRecentSketches(os);
      }
      const ideView = processes
        ? sketchIdeState(plan.sketchDir, processes, recent, os)
        : { state: 'unknown' as const };

      const backupDir = backupDirFor(ctx.cacheDir, plan.sketchDir, new Date(now));
      const outcome = await commitSketchWrite(plan, {
        roots: ctx.config.projectRoots,
        backupDir,
        caseInsensitive,
        ledger: deps.ledger,
      });
      if (outcome.backups.size > 0) await pruneBackups(backupDir);

      const warnings: string[] = [];
      const files = plan.files.map((f) => describeFile(f, outcome.backups.get(f.name)));
      for (const f of plan.files) {
        if (f.action === 'overwrite' && f.unseen) {
          warnings.push(
            `Replaced ${f.name}, whose content had not been read through this server ` +
              `(previous version kept at ${outcome.backups.get(f.name) ?? 'no backup'}).`,
          );
        }
      }
      const wroteSomething = outcome.written.length > 0;
      if (wroteSomething && ideView.state === 'shown-in-ide') {
        const settings = await readIdeSettings(os);
        warnings.push(autosaveWarning(settings));
        if (ideView.window?.dirtyMarker) {
          warnings.push('The IDE title showed unsaved changes when this was written.');
        }
      }

      let opened: OpenResult | undefined;
      if (openInIde) {
        opened = await openSketch(deps, launcher, plan.sketchDir, plan.mainIno, ideView, processes);
        if (!opened.launched && opened.reason && ideView.state !== 'shown-in-ide') {
          warnings.push(`Could not open the IDE: ${opened.reason}`);
        }
      }

      const next = [`Compile with arduino_compile (sketch: ${plan.sketchDir}).`];
      if (processes?.serialMonitorRunning === true) next.push(serialMonitorHint());

      return {
        sketch: plan.sketchDir,
        mainIno: plan.mainIno,
        folderCreated: !plan.folderExists && wroteSomething,
        files,
        ide: ideView.state,
        ...(opened ? { opened } : {}),
        warnings,
        next,
      };
    },
  });
}

function describeFile(f: FilePlan, backup: string | undefined): WrittenFile {
  const action =
    f.action === 'create' ? 'created' : f.action === 'overwrite' ? 'overwritten' : 'unchanged';
  const out: WrittenFile = {
    name: f.name,
    path: f.target,
    action,
    bytes: f.content.length,
    sha256: f.sha256,
  };
  if (f.existing) {
    out.bytesBefore = f.existing.bytes;
    out.previousSha256 = f.existing.sha256;
    if (f.action === 'overwrite')
      out.lines = lineChange(f.existing.text, f.content.toString('utf8'));
  }
  if (backup) out.backup = backup;
  return out;
}

async function openSketch(
  deps: IdeToolDeps,
  launcher: DetachedLauncher,
  sketchDir: string,
  mainIno: string,
  view: { state: SketchIdeState },
  processes: IdeProcessReport | undefined,
): Promise<OpenResult> {
  const { ctx } = deps;
  if (view.state === 'shown-in-ide') {
    // A second launch would open a duplicate window; the IDE already reloads
    // files that change on disk.
    return { launched: false, reason: 'the IDE already shows this sketch' };
  }
  const installs = await listIdeInstalls(ctx.os);
  const ide = await locateIde(ctx, installs, processes);
  if (!ide) {
    return {
      launched: false,
      reason:
        'Arduino IDE 2.x was not found. Install it, or set ARDUINO_IDE_PATH to its executable.',
    };
  }
  const target = path.join(sketchDir, mainIno);
  try {
    const launch = await launcher.launchDetached(ide.path, [target]);
    return {
      launched: true,
      command: launch.display,
      ...(launch.pid === undefined ? {} : { pid: launch.pid }),
      idePath: ide.path,
      ...(ide.version ? { ideVersion: ide.version } : {}),
    };
  } catch (err) {
    return {
      launched: false,
      reason: err instanceof Error ? err.message : String(err),
      idePath: ide.path,
    };
  }
}

function summarizeWrite(data: SketchWriteData): string {
  const lines: string[] = [];
  const changed = data.files.filter((f) => f.action !== 'unchanged');
  const name = path.basename(data.sketch);
  if (data.files.length === 0) lines.push(`No files written to ${name}.`);
  else if (changed.length === 0) {
    lines.push(`${name}: every file already had this content; nothing was written.`);
  } else {
    lines.push(`${data.folderCreated ? 'Created' : 'Updated'} sketch ${name} at ${data.sketch}:`);
  }
  for (const f of data.files) {
    if (f.action === 'created') lines.push(`  + ${f.name} (${f.bytes} B)`);
    else if (f.action === 'unchanged') lines.push(`  = ${f.name} (unchanged)`);
    else {
      const l = f.lines;
      const diff = l
        ? `, ${l.approximate ? '~' : ''}+${l.added}/-${l.removed} lines (${l.linesBefore} -> ${l.linesAfter})`
        : '';
      lines.push(`  ~ ${f.name} (${f.bytesBefore ?? '?'} -> ${f.bytes} B${diff})`);
    }
    if (f.action !== 'unchanged') lines.push(`    sha256 ${f.sha256}`);
  }
  if (data.opened) {
    lines.push(
      data.opened.launched
        ? `Opened in Arduino IDE${data.opened.ideVersion ? ` ${data.opened.ideVersion}` : ''}.`
        : `Not opened in the IDE: ${data.opened.reason ?? 'unknown reason'}.`,
    );
  }
  for (const w of data.warnings) lines.push(`! ${w}`);
  for (const n of data.next) lines.push(`-> ${n}`);
  return lines.join('\n');
}
