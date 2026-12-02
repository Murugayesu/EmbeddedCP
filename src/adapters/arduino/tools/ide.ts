/**
 * The Arduino IDE companion tools.
 *
 * The workflow they serve: the model writes Arduino code, the code appears in
 * the person's open Arduino IDE 2.x where they can read and edit it, and the
 * model then compiles, uploads and talks to the board with the existing
 * arduino_* and serial_* tools. Everything happens through files and the
 * process list, never by driving the IDE's user interface.
 *
 * Two tools, because the server sits close to client tool-count caps:
 *
 *   - `arduino_ide_status` (read-only) reports the install, what the IDE is
 *     showing, whether its Serial Monitor is holding a port, and a sketch's
 *     files with their SHA-256, optionally with content. That content is how a
 *     client with no file-reading tool of its own can see the current code
 *     before changing it.
 *   - `arduino_sketch_write` (`local`, needs `confirm: true`) creates or updates
 *     sketch files and can open the sketch in the IDE. Opening lives here, not
 *     in the status tool, so the status tool stays genuinely read-only and the
 *     one tool with a side effect on the desktop is the confirmed one. Opening
 *     an existing sketch without writing is the same tool with `files: []`.
 */

import { z } from 'zod';
import type { DetachedLauncher } from '../../../core/process/detached.js';
import type { ToolRegistrar } from '../../../mcp/registrar.js';
import type { AdapterContext } from '../../types.js';
import { SketchWriteLedger } from '../ide/sketch-files.js';
import type { IdeStatus } from '../ide/status.js';
import { collectIdeStatus } from '../ide/status.js';
import { registerSketchWriteTool } from './sketch-write.js';

export interface IdeToolDeps {
  ctx: AdapterContext;
  /** Defaults to the real launcher; tests inject a fake. */
  launcher?: DetachedLauncher;
  /** Shared between calls so this server's own writes are recognised. */
  ledger?: SketchWriteLedger;
  now?: () => number;
}

/** Registers `arduino_ide_status` and `arduino_sketch_write`. */
export function registerIdeTools(reg: ToolRegistrar, deps: IdeToolDeps): void {
  const resolved: Required<Pick<IdeToolDeps, 'ledger' | 'now'>> & IdeToolDeps = {
    ...deps,
    ledger: deps.ledger ?? new SketchWriteLedger(deps.ctx.os.platform !== 'linux'),
    now: deps.now ?? Date.now,
  };
  registerIdeStatusTool(reg, resolved);
  registerSketchWriteTool(reg, resolved);
}

export function registerIdeStatusTool(
  reg: ToolRegistrar,
  deps: IdeToolDeps & { now: () => number },
): void {
  reg.tool({
    name: 'arduino_ide_status',
    title: 'Arduino IDE status',
    output: z.object({
      ide: z.object({
        installed: z.boolean(),
        path: z.string().optional(),
        version: z.string().optional(),
        source: z.enum(['override', 'path', 'well-known', 'sibling']).optional(),
        installs: z.array(z.object({ path: z.string(), version: z.string().optional() })),
      }),
      running: z.union([z.boolean(), z.literal('unknown')]),
      windows: z.array(
        z.object({
          pid: z.number(),
          sketchName: z.string(),
          ideVersion: z.string(),
          sketchPath: z.string().optional(),
          unsavedMarker: z.boolean(),
        }),
      ),
      serialMonitorRunning: z.union([z.boolean(), z.literal('unknown')]),
      portHolders: z.array(
        z.object({
          image: z.string(),
          pid: z.number().optional(),
          description: z.string(),
          certain: z.boolean().optional(),
        }),
      ),
      settings: z.object({
        autoSave: z.string(),
        autoSaveDelayMs: z.number(),
        source: z.enum(['settings', 'default']),
      }),
      recentSketches: z.array(
        z.object({
          path: z.string(),
          lastOpenedAt: z.string().optional(),
          insideProjectRoots: z.boolean(),
        }),
      ),
      sketch: z
        .object({
          path: z.string(),
          name: z.string(),
          source: z.enum(['argument', 'ide-window', 'recent']),
          insideProjectRoots: z.boolean(),
          exists: z.boolean(),
          mainIno: z.string(),
          mainInoPresent: z.boolean(),
          ide: z.enum([
            'shown-in-ide',
            'same-name-shown-in-ide',
            'not-in-visible-ide-window',
            'ide-not-running',
            'unknown',
          ]),
          files: z
            .array(
              z.object({
                name: z.string(),
                bytes: z.number(),
                sha256: z.string(),
                modifiedAt: z.string(),
                modifiedSecondsAgo: z.number(),
                content: z.string().optional(),
                contentOmitted: z.boolean().optional(),
              }),
            )
            .optional(),
          sketchYaml: z
            .object({
              default_fqbn: z.string().optional(),
              default_port: z.string().optional(),
              default_protocol: z.string().optional(),
              default_programmer: z.string().optional(),
              default_profile: z.string().optional(),
            })
            .optional(),
          defaultPortConnected: z.boolean().optional(),
        })
        .optional(),
      hints: z.array(z.string()),
      notes: z.array(z.string()),
    }),
    description:
      'Reports the Arduino IDE 2.x on this computer: install path and version, whether it is ' +
      'running and which sketch its window shows, whether its Serial Monitor is running (it ' +
      'holds the board port and makes arduino_upload/serial_open fail until closed), the auto ' +
      'save setting, and recent sketches. For one sketch (the argument, else the one the IDE ' +
      'shows) it lists the source files with size, modification time and SHA-256, the board ' +
      'and port defaults from sketch.yaml, and with includeContent the file contents. Pass a ' +
      "file's sha256 to arduino_sketch_write as expectedSha256 when changing it. Read-only.",
    destructive: 'none',
    input: z.object({
      sketch: z
        .string()
        .optional()
        .describe(
          'Sketch folder to describe. Defaults to the sketch shown in the IDE, else the most recently opened one.',
        ),
      includeContent: z
        .boolean()
        .optional()
        .describe(
          'Also return the text of the sketch source files (about 16k characters in total; the main .ino first).',
        ),
    }),
    summarize: (data: IdeStatus) => summarizeStatus(data),
    handler: (args, tool) =>
      collectIdeStatus(deps.ctx, {
        sketch: args.sketch,
        includeContent: args.includeContent,
        signal: tool.signal,
        now: deps.now(),
      }),
  });
}

function summarizeStatus(data: IdeStatus): string {
  const lines: string[] = [];
  if (data.ide.installed) {
    const others = data.ide.installs.filter((i) => i.path !== data.ide.path);
    lines.push(
      `Arduino IDE ${data.ide.version ?? '(version unknown)'} at ${data.ide.path}` +
        (others.length > 0
          ? ` (also installed: ${others.map((i) => `${i.version ?? '?'} at ${i.path}`).join(', ')})`
          : '') +
        '.',
    );
  } else {
    lines.push('Arduino IDE 2.x is not installed at any known location.');
  }

  if (data.running === 'unknown') lines.push('Whether it is running: unknown on this platform.');
  else if (!data.running) lines.push('The IDE is not running.');
  else {
    const shown = data.windows.map(
      (w) => `${w.sketchName}${w.sketchPath ? ` (${w.sketchPath})` : ''}`,
    );
    lines.push(`The IDE is running${shown.length > 0 ? `, showing ${shown.join(', ')}` : ''}.`);
  }
  if (data.serialMonitorRunning === true) lines.push('Its Serial Monitor is RUNNING.');
  else if (data.serialMonitorRunning === false) lines.push('No Serial Monitor is running.');
  lines.push(
    `Auto save: ${data.settings.autoSave}${data.settings.source === 'default' ? ' (IDE default)' : ''}.`,
  );

  const s = data.sketch;
  if (s) {
    lines.push(`Sketch ${s.name} at ${s.path} [${s.source}; ${s.ide}]:`);
    if (!s.insideProjectRoots) lines.push('  outside the project roots; not read.');
    else if (!s.exists) lines.push('  does not exist yet.');
    else {
      for (const f of s.files ?? []) {
        lines.push(
          `  ${f.name}  ${f.bytes} B  modified ${f.modifiedSecondsAgo}s ago  sha256 ${f.sha256}` +
            (f.contentOmitted ? '  (content omitted: over budget)' : ''),
        );
      }
      if (s.sketchYaml) {
        const y = s.sketchYaml;
        const parts = Object.entries(y).map(([k, v]) => `${k}=${v}`);
        lines.push(`  sketch.yaml: ${parts.join(', ') || '(no defaults)'}`);
      }
    }
  }
  for (const hint of data.hints) lines.push(`-> ${hint}`);
  for (const note of data.notes) lines.push(`note: ${note}`);

  // Contents go last and in full: a client that reads only the text block
  // must still be able to see the code it is about to change.
  for (const f of s?.files ?? []) {
    if (f.content === undefined) continue;
    const fence = f.content.includes('```') ? '~~~~' : '```';
    lines.push(
      '',
      `${f.name} (sha256 ${f.sha256}):`,
      `${fence}cpp`,
      f.content.replace(/\n$/, ''),
      fence,
    );
  }
  return lines.join('\n');
}
