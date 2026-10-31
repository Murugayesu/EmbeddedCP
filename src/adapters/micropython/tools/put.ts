/**
 * Copying a program onto a board.
 *
 * The local path is proven to sit inside a project root and its whole tree is
 * walked, so a link cannot carry an outside file along. The destination then
 * follows `cp`, which is worth stating in the result because it surprises people:
 * a directory that already exists receives the folder inside it, so copying
 * `app` to `/lib` twice is safe but copying it to a new name makes that name the
 * folder. With no destination the folder lands under its own name, which stays
 * the same on every run.
 *
 * This tool can overwrite, never remove. Code given to `mpy_run`, or copied here
 * as a `main.py`, is a different matter: see that tool.
 */

import { z } from 'zod';
import { EmbeddedError } from '../../../core/errors.js';
import type { ToolRegistrar } from '../../../mcp/registrar.js';
import { resolveInsideRoots } from '../../arduino/index.js';
import { assertCopiedNames, assertRemotePath, putArgv } from '../argv.js';
import { copyToVolume } from '../drive.js';
import { scanLocalTree } from '../local-tree.js';
import { parseUpToDate } from '../parse.js';
import type { MpyToolDeps, SuspendedSession } from './common.js';
import {
  driveField,
  formatBytes,
  holdDrive,
  holdPort,
  isDryRun,
  portField,
  resolvePort,
  stateAfterRelease,
  summarizeSessions,
  UNRESOLVED_PORT,
  writeVolume,
} from './common.js';

/** Far beyond any board's flash, so only a mistaken folder ever reaches it. */
const LIMITS = { maxFiles: 2_000, maxBytes: 32 * 1024 * 1024 };

/** The raw REPL moves about 2 KB/s once the hex encoding and flash writes are counted [R]. */
const SERIAL_BYTES_PER_MS = 2;
const BASE_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 570_000;

const AUTORUN: Record<'mpremote' | 'drive', string[]> = {
  mpremote: ['main.py', 'boot.py'],
  drive: ['code.py', 'code.txt', 'main.py', 'main.txt', 'boot.py'],
};

/** Everything either runtime starts by itself, so CircuitPython's code.py is gated too. */
const BOOT_FILES = new Set([...AUTORUN.mpremote, ...AUTORUN.drive]);

interface PutData {
  executed: boolean;
  via: 'mpremote' | 'drive';
  source: string;
  kind: 'file' | 'directory';
  files: number;
  bytes: number;
  destination: string;
  port?: string;
  drive?: string;
  reset: boolean;
  args?: string[];
  display?: string;
  notes: string[];
  durationMs?: number;
  written?: string[];
  upToDate?: string[];
  suspendedSessions?: SuspendedSession[];
}

function lastSegment(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? '';
}

/** Either the file being copied or the name it is given is a boot-time program. */
function runsOnBoot(args: { source: string; destination?: string | undefined }): boolean {
  return (
    BOOT_FILES.has(lastSegment(args.source).toLowerCase()) ||
    BOOT_FILES.has(lastSegment(args.destination ?? '').toLowerCase())
  );
}

export function registerPutTool(reg: ToolRegistrar, deps: MpyToolDeps): void {
  reg.tool({
    name: 'mpy_put',
    title: 'Copy files to a MicroPython or CircuitPython board',
    description:
      'Copies a file or folder from a project directory to the board, overwriting anything of ' +
      'the same name. A main.py in the root runs automatically on every boot, and on ' +
      'CircuitPython writing code.py restarts the board straight away. A MicroPython board is ' +
      'reached through mpremote on `port`; a CircuitPython board through its CIRCUITPY `drive`. ' +
      'One of the two is required, because a board is never guessed. A boot.py or main.py runs ' +
      'Python on every boot, so copying one needs confirm: true. Call with dryRun: true first.',
    input: z.object({
      source: z.string().min(1).describe('File or folder inside a project directory.'),
      destination: z
        .string()
        .optional()
        .describe(
          'Path on the board, e.g. /lib. An existing directory receives the item inside it. ' +
            "Default: the board's current directory, under the same name.",
        ),
      port: portField,
      drive: driveField,
      reset: z
        .boolean()
        .optional()
        .describe('Hard reset the board afterwards, so main.py starts. MicroPython only.'),
    }),
    destructive: 'normal',
    // boot.py and main.py run unfiltered Python on every boot, which is the `code` form
    // of mpy_run made permanent, so they get the same gate.
    tierForCall: (args) => (runsOnBoot(args) ? 'high' : 'normal'),
    confirmHint:
      'A boot.py or main.py runs unfiltered Python on every boot, with the same reach as mpy_run code.',
    summarize: (data: PutData) => summarizePut(data),
    handler: async (args, tool): Promise<PutData> => {
      const roots = deps.ctx.config.projectRoots;
      const source = await resolveInsideRoots(args.source, roots, { label: 'source' });
      const tree = await scanLocalTree(source, roots, LIMITS);
      const remotePath = assertRemotePath(args.destination ?? '', 'destination');
      const name = deps.ctx.os.path.basename(source);
      const dryRun = isDryRun(args);

      const volume = await writeVolume(deps, args);
      const shared = {
        source,
        kind: tree.kind,
        files: tree.files,
        bytes: tree.bytes,
        destination: remotePath === '' ? `./${name}` : remotePath,
      };
      const landed = remotePath === '' ? name : remotePath.split('/').pop() || name;

      if (volume) {
        if (args.reset) {
          throw new EmbeddedError('INVALID_ARGUMENT', '`reset` does not apply to a drive copy.', {
            remediation: ['Leave it out: CircuitPython reloads by itself after a write.'],
          });
        }
        const plan: PutData = {
          ...shared,
          executed: false,
          via: 'drive',
          drive: volume.path,
          reset: false,
          notes: autorunNotes('drive', tree.kind, landed),
        };
        if (dryRun) return plan;
        const lease = await holdDrive(deps, volume.path);
        const started = Date.now();
        try {
          const written = await copyToVolume(
            deps.ctx.os,
            { local: source, tree, volume: volume.path, remotePath, name },
            deps.drive,
          );
          return { ...plan, executed: true, durationMs: Date.now() - started, written };
        } finally {
          await lease.release();
        }
      }

      // After the drive branch: a drive copy is a file write and never reaches Python.
      assertCopiedNames([name, ...tree.relativeFiles, ...(tree.relativeDirs ?? [])]);
      const reset = args.reset ?? false;
      const cli = await deps.runtime.require();
      const target = await resolvePort(deps, cli, args.port, { dryRun, signal: tool.signal });
      const argv = putArgv({
        port: target.port ?? UNRESOLVED_PORT,
        local: source,
        remotePath,
        recursive: tree.kind === 'directory',
        reset,
      });
      const plan: PutData = {
        ...shared,
        executed: false,
        via: 'mpremote',
        reset,
        args: argv,
        display: deps.runtime.display(cli, argv),
        notes: [
          ...target.notes,
          ...autorunNotes('mpremote', tree.kind, landed),
          'Any program running on the board is stopped first.',
          ...(tree.kind === 'directory'
            ? ['If the destination already exists as a directory, the folder lands inside it.']
            : []),
        ],
      };
      if (target.port !== undefined) plan.port = target.port;
      if (dryRun || target.port === undefined) return plan;

      const lease = await holdPort(deps, target.port, 'flash');
      const started = Date.now();
      let stdout: string;
      try {
        ({ stdout } = await deps.runtime.run(cli, argv, {
          timeoutMs: Math.min(BASE_TIMEOUT_MS + tree.bytes / SERIAL_BYTES_PER_MS, MAX_TIMEOUT_MS),
          signal: tool.signal,
          operation: 'file copy',
          port: target.port,
        }));
      } finally {
        await lease.release();
      }

      const data: PutData = {
        ...plan,
        executed: true,
        durationMs: Date.now() - started,
        upToDate: parseUpToDate(stdout),
      };
      if (lease.suspendedSessions.length > 0) {
        data.suspendedSessions = stateAfterRelease(deps, lease.suspendedSessions);
      }
      return data;
    },
  });
}

function autorunNotes(
  via: 'mpremote' | 'drive',
  kind: 'file' | 'directory',
  landed: string,
): string[] {
  if (kind !== 'file' || !AUTORUN[via].includes(landed)) return [];
  return via === 'drive'
    ? [`${landed} is run by CircuitPython, which reloads as soon as the write finishes.`]
    : [
        `${landed} in the root runs automatically on every boot. A main.py that never returns ` +
          'keeps running until something interrupts it.',
      ];
}

function summarizePut(data: PutData): string {
  const target = data.drive ?? data.port ?? 'the port named on the real run';
  const size = `${data.files} file(s), ${formatBytes(data.bytes)}`;
  if (!data.executed) {
    return [
      'Dry run. Nothing was written to the board.',
      `Would copy ${data.source} (${size}) to ${data.destination} on ${target}` +
        `${data.reset ? ', then hard reset it' : ''}.`,
      ...data.notes,
      ...(data.display ? [`Command: ${data.display}`] : []),
      'Call again without dryRun to run it.',
    ].join('\n');
  }
  const skipped = data.upToDate?.length ?? 0;
  return [
    `Copied ${data.source} (${size}) to ${data.destination} on ${target} in ${Math.round((data.durationMs ?? 0) / 1000)}s.`,
    skipped > 0 ? `${skipped} file(s) were already identical and were skipped.` : '',
    data.reset ? 'The board was told to hard reset.' : '',
    ...data.notes,
    ...summarizeSessions(data.suspendedSessions),
  ]
    .filter((line) => line.length > 0)
    .join('\n');
}
