/**
 * Spawns the built server and calls its tools over stdio, for the suites that
 * drive a real toolchain or a real board.
 *
 * Those suites test the artefact a user installs, so they talk to
 * `dist/index.js` exactly as an MCP host would rather than importing modules.
 * The harness unwraps the result envelope every tool returns, and keeps the
 * spawned server's environment hermetic: a developer's own `EMBEDDED_MCP_*`
 * settings or config file would otherwise change what is being tested.
 *
 * Shared by `test/integration` and `test/hil`. It is not matched by either
 * project's include pattern, so it never runs as a test file itself.
 */

import { realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const here = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(here, '../..');
export const SERVER_ENTRY =
  process.env.EMBEDDED_MCP_SERVER_ENTRY ?? path.join(REPO_ROOT, 'dist', 'index.js');

/** The `error` field of a failed tool result, as `src/mcp/registrar.ts` declares it. */
export interface ToolError {
  code: string;
  message: string;
  hint?: string;
  remediation?: string[];
  details?: Record<string, unknown>;
  retryable?: boolean;
}

export interface ToolOutcome<T> {
  ok: boolean;
  data?: T;
  error?: ToolError;
  /** The human-facing text block, which every result must carry. */
  text: string;
}

export interface ServerHarness {
  call<T>(
    name: string,
    args?: Record<string, unknown>,
    options?: { timeoutMs?: number },
  ): Promise<ToolOutcome<T>>;
  /** Like `call`, but fails with the server's own error text when `ok` is false. */
  callOk<T>(
    name: string,
    args?: Record<string, unknown>,
    options?: { timeoutMs?: number },
  ): Promise<T>;
  stderr(): string;
  close(): Promise<void>;
}

/**
 * A temporary directory holding a copy of `test/fixtures/sketches`, used as the
 * server's only project root.
 *
 * Copied so a build never writes into the repository, and resolved with
 * `realpath.native` so the root is the long Windows path (with its space, on
 * a profile like `C:\Users\Jane Doe`) rather than the 8.3 short form
 * `os.tmpdir()` can return. That is the path shape users actually have.
 */
export async function copySketches(): Promise<{
  dir: string;
  sketches: string;
  cleanup(): Promise<void>;
}> {
  const dir = realpathSync.native(await fs.mkdtemp(path.join(os.tmpdir(), 'embedded-mcp itest-')));
  const sketches = path.join(dir, 'sketches');
  await fs.cp(path.join(REPO_ROOT, 'test', 'fixtures', 'sketches'), sketches, { recursive: true });
  return {
    dir,
    sketches,
    // Windows can hold a build directory open briefly after avr-gcc exits.
    cleanup: () => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }),
  };
}

/**
 * The parent environment minus anything that configures this server, plus the
 * overrides a suite asks for.
 *
 * Everything else is inherited on purpose: arduino-cli finds its cores through
 * `LOCALAPPDATA`/`HOME` or `ARDUINO_DIRECTORIES_*`, and stripping those would
 * make a correctly installed toolchain look absent.
 */
export function serverEnv(dir: string, overrides: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (key.toUpperCase().startsWith('EMBEDDED_MCP_')) continue;
    env[key] = value;
  }
  return {
    ...env,
    EMBEDDED_MCP_LOG_LEVEL: 'debug',
    // startServer writes an empty config here, isolating the developer's own file.
    EMBEDDED_MCP_CONFIG: path.join(dir, 'empty-config.json'),
    EMBEDDED_MCP_LOCK_DIR: path.join(dir, 'locks'),
    ...overrides,
  };
}

export async function startServer(env: Record<string, string>): Promise<ServerHarness> {
  if (env.EMBEDDED_MCP_CONFIG && path.basename(env.EMBEDDED_MCP_CONFIG) === 'empty-config.json') {
    await fs.writeFile(env.EMBEDDED_MCP_CONFIG, '{}\n');
  }
  try {
    await fs.access(SERVER_ENTRY);
  } catch {
    // Not a toolchain problem, so not a reason to skip: the suite was run
    // without building first, and silently passing would hide that.
    throw new Error(
      `${SERVER_ENTRY} does not exist. Run the suite through its npm script, which builds first.`,
    );
  }

  let stderrText = '';
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_ENTRY],
    stderr: 'pipe',
    env,
  });
  transport.stderr?.on('data', (chunk: Buffer) => {
    stderrText += chunk.toString('utf8');
  });

  const client = new Client({ name: 'embedded-mcp-integration', version: '0.0.0' });
  await client.connect(transport);

  const call = async <T>(
    name: string,
    args: Record<string, unknown> = {},
    options: { timeoutMs?: number } = {},
  ): Promise<ToolOutcome<T>> => {
    const result = await client.callTool(
      { name, arguments: args },
      { timeout: options.timeoutMs ?? 60_000 },
    );
    const envelope = (result.structuredContent ?? {}) as {
      ok?: boolean;
      data?: T;
      error?: ToolError;
    };
    const first = (result.content as Array<{ type: string; text?: string }>)[0];
    const outcome: ToolOutcome<T> = { ok: envelope.ok === true, text: first?.text ?? '' };
    if (envelope.data !== undefined) outcome.data = envelope.data;
    if (envelope.error !== undefined) outcome.error = envelope.error;
    return outcome;
  };

  return {
    call,
    callOk: async <T>(
      name: string,
      args: Record<string, unknown> = {},
      options: { timeoutMs?: number } = {},
    ): Promise<T> => {
      const outcome = await call<T>(name, args, options);
      if (!outcome.ok || outcome.data === undefined) {
        throw new Error(`${name} failed:\n${outcome.text}`);
      }
      return outcome.data;
    },
    stderr: () => stderrText,
    close: () => client.close(),
  };
}
