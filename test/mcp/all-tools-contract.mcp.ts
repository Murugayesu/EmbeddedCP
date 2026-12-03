/** Exercises every advertised tool contract through the built stdio server. */

import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');
const entry = process.env.EMBEDDED_MCP_SERVER_ENTRY ?? path.join(repoRoot, 'dist', 'index.js');
const invalidKey = '__unexpected_contract_probe__';
const DOCTOR_TOOL_OVERRIDES = ['ARDUINO_CLI_PATH', 'ESPTOOL_PATH', 'OPENOCD_PATH'];
const WINDOWS_ESSENTIALS = ['SystemRoot', 'windir'];
/** Tools with `readOnlyHint: false` and `destructiveHint: false` that still use `destructive: 'local'`. */
const LOCAL_WITHOUT_DESTRUCTIVE_HINT = new Set(['telemetry_start', 'telemetry_dashboard']);

function hermeticEnv(home: string): Record<string, string> {
  const env: Record<string, string> = {
    HOME: home,
    USERPROFILE: home,
    APPDATA: home,
    LOCALAPPDATA: home,
    PATH: home,
    TEMP: process.env.TEMP ?? home,
    TMP: process.env.TMP ?? home,
    EMBEDDED_MCP_LOG_LEVEL: 'error',
    EMBEDDED_MCP_PROJECT_ROOTS: path.join(repoRoot, 'test', 'fixtures'),
    EMBEDDED_MCP_LOCK_DIR: path.join(home, 'locks'),
  };
  for (const name of WINDOWS_ESSENTIALS) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  for (const name of DOCTOR_TOOL_OVERRIDES) env[name] = 'embedded-mcp-no-such-tool';
  return env;
}

let client: Client;
let emptyHome: string;

beforeAll(async () => {
  emptyHome = await fs.mkdtemp(path.join(os.tmpdir(), 'embedded-mcp-contract-'));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entry],
    stderr: 'pipe',
    env: hermeticEnv(emptyHome),
  });
  client = new Client({ name: 'embedded-mcp-contract-test', version: '0.0.0' });
  await client.connect(transport);
}, 60_000);

afterAll(async () => {
  await client?.close();
  if (emptyHome) await fs.rm(emptyHome, { recursive: true, force: true });
});

describe('all MCP tool contracts', () => {
  it('advertises all 59 unique tools with strict input and concrete output schemas', async () => {
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(59);
    expect(new Set(tools.map((tool) => tool.name)).size).toBe(59);

    for (const tool of tools) {
      expect(tool.name, 'portable tool name').toMatch(/^[a-z][a-z0-9]*(_[a-z0-9]+)+$/);
      expect(tool.name.length, tool.name).toBeLessThanOrEqual(40);
      expect(tool.title?.trim().length ?? 0, tool.name).toBeGreaterThan(0);
      expect(tool.description?.trim().length ?? 0, tool.name).toBeGreaterThan(20);
      expect(tool.inputSchema.type, tool.name).toBe('object');
      expect(tool.inputSchema.additionalProperties, tool.name).toBe(false);
      expect(tool.outputSchema?.type, tool.name).toBe('object');
      const output = tool.outputSchema as { properties?: Record<string, unknown> };
      expect(output.properties?.ok, tool.name).toBeDefined();
      expect(output.properties?.data, tool.name).toBeDefined();
      expect(output.properties?.error, tool.name).toBeDefined();
      expect(tool.annotations?.readOnlyHint, tool.name).toBeTypeOf('boolean');
      expect(tool.annotations?.destructiveHint, tool.name).toBeTypeOf('boolean');
      expect(tool.annotations?.openWorldHint, tool.name).toBeTypeOf('boolean');
      const inputProps = (tool.inputSchema as { properties?: Record<string, unknown> }).properties;
      if (tool.annotations?.readOnlyHint) {
        expect(tool.annotations.destructiveHint, tool.name).toBe(false);
        expect(
          inputProps?.confirm,
          `${tool.name} read-only should not take confirm`,
        ).toBeUndefined();
        expect(inputProps?.dryRun, `${tool.name} read-only should not take dryRun`).toBeUndefined();
      } else if (tool.annotations?.destructiveHint) {
        expect(
          inputProps?.confirm,
          `${tool.name} destructive tool must accept confirm`,
        ).toBeDefined();
      } else if (LOCAL_WITHOUT_DESTRUCTIVE_HINT.has(tool.name)) {
        expect(
          inputProps?.confirm,
          `${tool.name} local-tier tool must accept confirm`,
        ).toBeDefined();
      }
    }
  });

  it('rejects unexpected arguments on every tool before any handler can run', async () => {
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(59);

    for (const tool of tools) {
      const result = await client.callTool({
        name: tool.name,
        arguments: { [invalidKey]: true },
      });
      expect(result.isError, tool.name).toBe(true);
      expect(result.structuredContent, tool.name).toBeUndefined();
      const content = result.content as Array<{ type?: string; text?: string }>;
      expect(content[0]?.type, tool.name).toBe('text');
      expect(content[0]?.text, tool.name).toContain('Input validation error');
      expect(content[0]?.text, tool.name).toContain(invalidKey);
    }

    // A malformed call must not poison the connection for the next client action.
    expect((await client.listTools()).tools).toHaveLength(59);
  }, 60_000);

  it('refuses high-tier and local-tier operations without confirmation before touching toolchains or devices', async () => {
    for (const sample of [
      { name: 'esp_erase_flash', arguments: { port: 'COM250' } },
      { name: 'stm32_erase', arguments: { sectors: [0] } },
      { name: 'serial_write', arguments: { sessionId: 'session-1', data: 'AT' } },
      { name: 'mpy_run', arguments: { code: 'print(1)' } },
      { name: 'mpy_put', arguments: { source: 'main.py', destination: 'main.py' } },
      {
        name: 'rpi_deploy',
        arguments: { source: 'Blink', host: 'pi@raspberrypi.local', remotePath: '~/app' },
      },
      { name: 'arduino_install_core', arguments: { core: 'arduino:avr' } },
      { name: 'arduino_lib_install', arguments: { library: 'Servo' } },
      { name: 'arduino_sketch_write', arguments: { sketch: 'Blink', files: [] } },
      { name: 'esp_set_target', arguments: { project: 'Blink', target: 'esp32' } },
      { name: 'pio_init', arguments: { board: 'uno', dir: 'Blink' } },
      { name: 'serial_open', arguments: { port: 'COM250', recordTo: 'out' } },
      { name: 'telemetry_start', arguments: { sessionId: 'session-1', recordTo: 'out' } },
      { name: 'telemetry_export', arguments: { sessionId: 'session-1', path: 'out.csv' } },
      { name: 'telemetry_dashboard', arguments: { action: 'start', sessionId: 'session-1' } },
    ]) {
      const result = await client.callTool(sample);
      expect(result.isError, sample.name).toBe(true);
      const structured = result.structuredContent as {
        ok?: boolean;
        error?: { code?: string; details?: { tool?: string } };
      };
      expect(structured?.ok, sample.name).toBe(false);
      expect(structured?.error?.code, sample.name).toBe('CONFIRMATION_REQUIRED');
      expect(structured?.error?.details?.tool, sample.name).toBe(sample.name);
    }
  });

  it('keeps successful read-only and dashboard stop results inside the declared envelope', async () => {
    const samples = [
      { name: 'embedded_doctor', arguments: {} },
      { name: 'port_list', arguments: {} },
      { name: 'serial_list', arguments: {} },
      { name: 'board_find', arguments: { query: 'Arduino Uno' } },
      { name: 'telemetry_dashboard', arguments: { action: 'status' } },
      { name: 'telemetry_dashboard', arguments: { action: 'stop' } },
    ];

    for (const sample of samples) {
      const result = await client.callTool(sample);
      expect(result.isError ?? false, sample.name).toBe(false);
      const structured = result.structuredContent as { ok?: boolean; data?: unknown };
      expect(structured?.ok, sample.name).toBe(true);
      expect(structured?.data, sample.name).toBeDefined();
      const content = result.content as Array<{ type?: string; text?: string }>;
      expect(content[0]?.type, sample.name).toBe('text');
      expect(content[0]?.text?.length, sample.name).toBeGreaterThan(0);
    }
  });

  it('reports structured errors when confirmed dashboard start lacks a valid open session', async () => {
    for (const sample of [
      {
        args: { action: 'start', sessionId: '', confirm: true },
        expectedCode: 'INVALID_ARGUMENT',
      },
      {
        args: { action: 'start', sessionId: 'session-1', confirm: true },
        expectedCode: 'SESSION_NOT_FOUND',
      },
    ]) {
      const result = await client.callTool({ name: 'telemetry_dashboard', arguments: sample.args });
      expect(result.isError, sample.expectedCode).toBe(true);
      const structured = result.structuredContent as {
        ok?: boolean;
        error?: { code?: string; message?: string };
      };
      expect(structured?.ok, sample.expectedCode).toBe(false);
      expect(structured?.error?.code, sample.expectedCode).toBe(sample.expectedCode);
      expect(structured?.error?.message?.length ?? 0, sample.expectedCode).toBeGreaterThan(0);
    }

    const stopResult = await client.callTool({
      name: 'telemetry_dashboard',
      arguments: { action: 'stop' },
    });
    expect(stopResult.isError ?? false).toBe(false);
    const stopStructured = stopResult.structuredContent as {
      ok?: boolean;
      data?: { action?: string; status?: { running?: boolean } };
    };
    expect(stopStructured?.ok).toBe(true);
    expect(stopStructured?.data?.action).toBe('stop');
    expect(stopStructured?.data?.status?.running).toBe(false);
  });
});

it('exits cleanly when the host closes stdin', async () => {
  const eofHome = await fs.mkdtemp(path.join(os.tmpdir(), 'embedded-mcp-eof-'));
  const child = spawn(process.execPath, [entry], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: hermeticEnv(eofHome),
  });
  let stdout = '';
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString('utf8');
  });

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const exited = new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code) => resolve(code));
    });
    child.stdin.end();
    const code = await Promise.race([
      exited,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error('server did not exit after stdin closed')),
          5_000,
        );
      }),
    ]);
    expect(code).toBe(0);
    expect(stdout).toBe('');
  } finally {
    if (timer) clearTimeout(timer);
    if (child.exitCode === null) child.kill();
    await fs.rm(eofHome, { recursive: true, force: true });
  }
}, 10_000);
