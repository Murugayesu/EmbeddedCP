/**
 * Copying a project onto a Raspberry Pi, and nothing more.
 *
 * It stops at the copy on purpose. There is no run step, because arbitrary remote
 * execution is never offered. There is no `systemctl restart` either: that would
 * make a remote command depend on a tool input, breaking the one property that
 * makes this adapter easy to audit (the only remote command is a constant), and
 * it would only work where `sudo` needs no password, which this server could not
 * answer anyway. Deploying and then restarting a unit is also running the copied
 * code. The result tells the user to restart it themselves.
 *
 * A source named with a leading dot is refused alongside dot-paths on the remote
 * side, or `~/` plus a local `.bashrc` would land exactly where the path rules
 * forbid. The same goes for anything inside a folder, at any depth: a tree holding
 * `.ssh/authorized_keys` plants a login key, and one holding `.env` carries a secret
 * off this machine. The lease is keyed by host, so two deploys cannot interleave. It
 * takes no serial session: nothing on this machine's ports is involved.
 */

import { z } from 'zod';
import { EmbeddedError, isEmbeddedError } from '../../../core/errors.js';
import type { RunResult } from '../../../core/process/runner.js';
import { displayCommand } from '../../../core/process/runner.js';
import type { ToolRegistrar } from '../../../mcp/registrar.js';
import { resolveInsideRoots } from '../../arduino/index.js';
import { scanLocalTree, snapshotLocalTree } from '../../micropython/local-tree.js';
import {
  assertDestination,
  assertLandingName,
  assertPlainNames,
  assertRemotePath,
  isDotPath,
  localArgument,
  scpArgv,
} from '../argv.js';
import { sshFailure } from '../errors.js';
import type { RpiRuntime } from '../runtime.js';
import { portField } from './common.js';

const LIMITS = { maxFiles: 20_000, maxBytes: 2 * 1024 * 1024 * 1024 };

const BASE_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 570_000;
/** A Zero 2 W over Wi-Fi, pessimistically. Only sizes the deadline. */
const BYTES_PER_MS = 256;
const WAIT_FOR_HOST_MS = 30_000;

interface DeployData {
  executed: boolean;
  source: string;
  kind: 'file' | 'directory';
  files: number;
  bytes: number;
  host: string;
  remotePath: string;
  sftpMode: boolean;
  args: string[];
  cwd: string;
  display: string;
  notes: string[];
  durationMs?: number;
}

export function registerDeployTool(reg: ToolRegistrar, runtime: RpiRuntime): void {
  reg.tool({
    name: 'rpi_deploy',
    title: 'Copy a project to a Raspberry Pi',
    description:
      'Copies a file or folder from a project directory to a Raspberry Pi with scp, overwriting ' +
      'files of the same name. It only copies: nothing is run or restarted on the Pi. A folder ' +
      'holding any hidden file or folder, such as .env or .git, is refused. The remote path must ' +
      'be ~/ or a folder under it, a folder below /home/<user>/, or under /opt, /srv, /tmp, /mnt, ' +
      '/media or /var/www, and its parent must exist. ~/bin, ~/sbin and ~/.local are refused as they ' +
      'are on the login PATH; /opt and /var/www may be executed by services. Key-based login is required. Call with ' +
      'dryRun: true first, then confirm: true to copy and potentially overwrite remote files.',
    input: z.object({
      source: z.string().min(1).describe('File or folder inside a project directory.'),
      host: z
        .string()
        .min(1)
        .describe('Host name or IPv4 address, optionally user@host, such as pi@raspberrypi.local.'),
      remotePath: z
        .string()
        .min(1)
        .describe('Where it goes, such as ~/app. An existing directory receives it inside.'),
      port: portField,
    }),
    output: z.object({
      executed: z.boolean(),
      source: z.string(),
      kind: z.enum(['file', 'directory']),
      files: z.number(),
      bytes: z.number(),
      host: z.string(),
      remotePath: z.string(),
      sftpMode: z.boolean(),
      args: z.array(z.string()),
      cwd: z.string(),
      display: z.string(),
      notes: z.array(z.string()),
      durationMs: z.number().optional(),
    }),
    destructive: 'high',
    confirmHint: 'The copy can overwrite files already present on the Pi.',
    annotations: { openWorldHint: true },
    summarize: (data: DeployData) => summarizeDeploy(data),
    handler: async (args, tool): Promise<DeployData> => {
      const { ctx } = runtime;
      const roots = ctx.config.projectRoots;
      const destination = assertDestination(args.host);
      const remotePath = assertRemotePath(args.remotePath);
      const source = await resolveInsideRoots(args.source, roots, { label: 'source' });
      const name = ctx.os.path.basename(source);
      if (name.startsWith('.')) {
        throw new EmbeddedError('NEVER_ALLOWED', `\`${name}\` is a dotfile.`, {
          hint: 'Copied into a home directory, a dotfile can run code or grant access on login.',
          remediation: ['Deploy the folder that holds the program, not a dotfile.'],
          details: { source },
        });
      }
      assertLandingName(remotePath, name);
      const tree = await scanLocalTree(source, roots, LIMITS);
      const everyName = [...tree.relativeFiles, ...(tree.relativeDirs ?? [])];
      assertPlainNames([name, ...everyName]);
      const hidden = everyName.filter(isDotPath);
      if (hidden.length > 0) throw hiddenFilesRefused(source, hidden);
      const scp = await runtime.requireScp();
      const sftp = await runtime.scpHasSftp(scp);
      const cwd = ctx.os.path.dirname(source);
      const argv = scpArgv({
        destination,
        local: localArgument(name),
        remotePath,
        recursive: tree.kind === 'directory',
        sftp,
        ...(args.port !== undefined ? { port: args.port } : {}),
      });

      const plan: DeployData = {
        executed: false,
        source,
        kind: tree.kind,
        files: tree.files,
        bytes: tree.bytes,
        host: destination.target,
        remotePath,
        sftpMode: sftp,
        args: argv,
        cwd,
        display: displayCommand(scp.path, argv),
        notes: [
          ...(sftp ? [] : ['This scp has no SFTP mode, so a remote shell will see the path.']),
          'Nothing is run or restarted on the Pi. Restart any service yourself.',
        ],
      };
      if ((args as { dryRun?: boolean }).dryRun === true) return plan;

      const lease = await ctx.ports.acquire(`rpi:${destination.host}`, 'flash', {
        timeoutMs: WAIT_FOR_HOST_MS,
        suspendSessions: false,
      });
      const started = Date.now();
      let result: RunResult;
      let copiedFrom = cwd;
      try {
        const snapshot = await snapshotLocalTree(source, roots, tree, LIMITS, tool.signal);
        try {
          const names = [...snapshot.tree.relativeFiles, ...(snapshot.tree.relativeDirs ?? [])];
          assertPlainNames([name, ...names]);
          const hidden = names.filter(isDotPath);
          if (hidden.length > 0) throw hiddenFilesRefused(source, hidden);
          copiedFrom = ctx.os.path.dirname(snapshot.source);
          const timeoutMs = Math.min(
            BASE_TIMEOUT_MS + snapshot.tree.bytes / BYTES_PER_MS,
            MAX_TIMEOUT_MS,
          );
          result = await ctx.runner.run(scp.path, argv, {
            cwd: copiedFrom,
            timeoutMs,
            signal: tool.signal,
          });
        } finally {
          await snapshot.cleanup();
        }
      } catch (err) {
        if (isEmbeddedError(err, 'TIMEOUT')) {
          throw new EmbeddedError('TIMEOUT', `The copy to ${destination.target} timed out.`, {
            remediation: [
              'Part of the project may have been copied. Run it again to finish the copy.',
              'Check the Pi is still reachable.',
            ],
            details: {
              timeoutMs: Math.min(BASE_TIMEOUT_MS + tree.bytes / BYTES_PER_MS, MAX_TIMEOUT_MS),
            },
            retryable: true,
            cause: err,
          });
        }
        throw err;
      } finally {
        await lease.release();
      }
      if (result.code !== 0) {
        throw sshFailure(result.stderr, {
          operation: 'deploy',
          target: destination.target,
          tool: 'scp',
          code: result.code,
        });
      }
      return { ...plan, cwd: copiedFrom, executed: true, durationMs: Date.now() - started };
    },
  });
}

function hiddenFilesRefused(source: string, hidden: string[]): EmbeddedError {
  return new EmbeddedError(
    'NEVER_ALLOWED',
    `\`${source}\` holds ${hidden.length} hidden file(s), such as \`${hidden[0]}\`.`,
    {
      hint: 'A hidden path can plant an SSH key or login script on the Pi, or copy a secret such as .env off this machine.',
      remediation: [
        'Deploy a folder that holds only the program, without .git, .venv, .env or other hidden items.',
      ],
      details: { source, count: hidden.length, hidden: hidden.slice(0, 20) },
    },
  );
}

function summarizeDeploy(data: DeployData): string {
  const what = `${data.source} (${data.files} file(s), ${data.bytes} bytes)`;
  const where = `${data.host}:${data.remotePath}`;
  if (!data.executed) {
    return [
      'Dry run. Nothing was copied.',
      `Would copy ${what} to ${where}.`,
      ...data.notes,
      `Command: ${data.display}`,
      `Run from: ${data.cwd}`,
      'Call again with confirm: true and without dryRun to copy it.',
    ].join('\n');
  }
  return [
    `Copied ${what} to ${where} in ${Math.round((data.durationMs ?? 0) / 1000)}s.`,
    'Nothing was run or restarted on the Pi. Restart any service yourself.',
  ].join('\n');
}
