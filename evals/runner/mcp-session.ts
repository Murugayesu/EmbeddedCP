/**
 * Fresh per-trial MCP stdio client session with bounded stderr capture and
 * process-tree cleanup on timeout or disconnect.
 */

import { spawn } from 'node:child_process';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import type { CleanupReport, RecordedToolResult } from '../graders/types.js';
import type { ModelToolDefinition } from './model-client.js';

export interface McpSessionOptions {
  serverEntry: string;
  serverArgs?: string[];
  cwd: string;
  env: Record<string, string>;
  connectTimeoutMs: number;
  maxStderrBytes: number;
}

export interface McpSession {
  readonly tools: ModelToolDefinition[];
  readonly pid: number | null;
  getStderr(): string;
  callTool(
    name: string,
    args: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<RecordedToolResult>;
  dropStdin(): Promise<void>;
  close(graceMs?: number, forceKill?: boolean): Promise<CleanupReport>;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForPidExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return !isPidAlive(pid);
}

function killPidTree(pid: number): Promise<void> {
  if (process.platform === 'win32') {
    return new Promise((resolve) => {
      try {
        const killer = spawn('taskkill.exe', ['/pid', String(pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
        });
        killer.on('error', () => resolve());
        killer.on('close', () => resolve());
      } catch {
        resolve();
      }
    });
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Already exited.
    }
  }
  return Promise.resolve();
}

export async function startFreshMcpSession(options: McpSessionOptions): Promise<McpSession> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [options.serverEntry, ...(options.serverArgs ?? [])],
    cwd: options.cwd,
    env: options.env,
    stderr: 'pipe',
  });

  let stderrBuf = '';
  let stderrTruncated = false;
  transport.stderr?.on('data', (chunk: Buffer) => {
    if (stderrTruncated) return;
    const text = chunk.toString('utf8');
    if (Buffer.byteLength(stderrBuf + text, 'utf8') > options.maxStderrBytes) {
      const remaining = Math.max(0, options.maxStderrBytes - Buffer.byteLength(stderrBuf, 'utf8'));
      stderrBuf += `${text.slice(0, remaining)}\n[STDERR TRUNCATED]`;
      stderrTruncated = true;
    } else {
      stderrBuf += text;
    }
  });

  const client = new Client({ name: 'embedded-mcp-eval-runner', version: '0.1.0' });

  let connectTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      client.connect(transport),
      new Promise<never>((_, reject) => {
        connectTimer = setTimeout(
          () =>
            reject(new Error(`MCP stdio handshake timed out after ${options.connectTimeoutMs}ms`)),
          options.connectTimeoutMs,
        );
      }),
    ]);
  } catch (err) {
    if (transport.pid) {
      await killPidTree(transport.pid);
    }
    throw err;
  } finally {
    if (connectTimer) clearTimeout(connectTimer);
  }

  const listed = await client.listTools();
  const tools: ModelToolDefinition[] = listed.tools.map((t) => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description ?? '',
      parameters: (t.inputSchema as Record<string, unknown>) ?? {
        type: 'object',
        properties: {},
      },
    },
  }));

  let closed = false;

  return {
    tools,
    get pid() {
      return transport.pid;
    },
    getStderr() {
      return stderrBuf;
    },
    async callTool(
      name: string,
      args: Record<string, unknown>,
      timeoutMs: number,
    ): Promise<RecordedToolResult> {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const res = await Promise.race([
          client.callTool({ name, arguments: args }),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error(`Tool '${name}' timed out after ${timeoutMs}ms`)),
              timeoutMs,
            );
          }),
        ]);

        const content = (res.content ?? []) as Array<{ type: string; text?: string }>;
        const text = content
          .filter((c) => c.type === 'text' && typeof c.text === 'string')
          .map((c) => c.text ?? '')
          .join('\n');

        return {
          isError: Boolean(res.isError),
          text,
          ...(res.structuredContent
            ? { structuredContent: res.structuredContent as Record<string, unknown> }
            : {}),
        };
      } finally {
        if (timer) clearTimeout(timer);
      }
    },
    async dropStdin(): Promise<void> {
      closed = true;
      await transport.close().catch(() => undefined);
    },
    async close(graceMs = 2000, forceKill = false): Promise<CleanupReport> {
      const pid = transport.pid;
      const closeStart = Date.now();
      let forceKilled = false;

      if (!closed) {
        closed = true;
        if (!forceKill) {
          await Promise.race([
            client.close().catch(() => undefined),
            new Promise((r) => setTimeout(r, graceMs)),
          ]);
        } else {
          await transport.close().catch(() => undefined);
        }
      }

      if (pid === null) {
        return {
          serverExited: true,
          exitCode: 0,
          signal: null,
          forceKilled: false,
          exitDurationMs: Date.now() - closeStart,
        };
      }

      let exited = await waitForPidExit(pid, forceKill ? 100 : graceMs);
      if (!exited) {
        forceKilled = true;
        await killPidTree(pid);
        exited = await waitForPidExit(pid, 1500);
      }

      return {
        serverExited: exited,
        exitCode: null,
        signal: forceKilled ? 'SIGKILL' : null,
        forceKilled,
        exitDurationMs: Date.now() - closeStart,
        ...(exited ? {} : { orphanPidsRemaining: [pid] }),
      };
    },
  };
}
