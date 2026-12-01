/**
 * Proves the built server actually speaks MCP over stdio.
 *
 * Unit tests exercise the modules; this exercises the artefact a user installs.
 * It spawns `dist/index.js` exactly as Claude Desktop would, completes the
 * handshake, and asserts the wire contract: the tools are advertised with the
 * right annotations, results carry structured content, and nothing but JSON-RPC
 * ever reaches stdout.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');
const entry = process.env.EMBEDDED_MCP_SERVER_ENTRY ?? path.join(repoRoot, 'dist', 'index.js');

let client: Client;
let transport: StdioClientTransport;
let stderrText = '';

beforeAll(async () => {
  transport = new StdioClientTransport({
    command: process.execPath,
    args: [entry],
    stderr: 'pipe',
    env: {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? '',
      EMBEDDED_MCP_LOG_LEVEL: 'debug',
      EMBEDDED_MCP_PROJECT_ROOTS: path.join(repoRoot, 'test', 'fixtures'),
    },
  });
  transport.stderr?.on('data', (chunk: Buffer) => {
    stderrText += chunk.toString('utf8');
  });

  client = new Client({ name: 'embedded-mcp-test', version: '0.0.0' });
  await client.connect(transport);
}, 60_000);

afterAll(async () => {
  await client?.close();
});

describe('MCP stdio surface', () => {
  it('completes the handshake and advertises its tools', async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    expect(names).toContain('embedded_doctor');
    expect(names).toContain('port_list');
  });

  it('marks read-only tools as read-only', async () => {
    const { tools } = await client.listTools();
    for (const name of ['embedded_doctor', 'port_list']) {
      const tool = tools.find((t) => t.name === name);
      expect(tool, `${name} should be advertised`).toBeDefined();
      expect(tool?.annotations?.readOnlyHint, `${name} is read-only`).toBe(true);
    }
  });

  it('publishes an input schema for every tool', async () => {
    const { tools } = await client.listTools();
    for (const tool of tools) {
      expect(tool.inputSchema, `${tool.name} needs an input schema`).toBeDefined();
      expect(tool.inputSchema.type).toBe('object');
      expect(tool.description?.length ?? 0).toBeGreaterThan(20);
    }
  });

  it('runs the doctor and returns structured content', async () => {
    const result = await client.callTool({ name: 'embedded_doctor', arguments: {} });
    expect(result.isError ?? false).toBe(false);

    const structured = result.structuredContent as
      | { ok: boolean; data: { server: { version: string }; reports: unknown[] } }
      | undefined;
    expect(structured?.ok).toBe(true);
    expect(structured?.data.server.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(Array.isArray(structured?.data.reports)).toBe(true);

    const text = (result.content as Array<{ type: string; text?: string }>)[0];
    expect(text?.type).toBe('text');
    expect(text?.text).toContain('embedded-mcp');
  });

  it('lists ports without failing when no board is attached', async () => {
    const result = await client.callTool({ name: 'port_list', arguments: {} });
    expect(result.isError ?? false).toBe(false);
    const structured = result.structuredContent as { ok: boolean; data: { ports: unknown[] } };
    expect(structured.ok).toBe(true);
    expect(Array.isArray(structured.data.ports)).toBe(true);
  });

  it('gates only the dashboard action that opens a socket', async () => {
    const status = await client.callTool({
      name: 'telemetry_dashboard',
      arguments: { action: 'status' },
    });
    const reported = status.structuredContent as { ok: boolean; data: { status: unknown } };
    expect(reported.ok).toBe(true);
    expect(reported.data.status).toMatchObject({ running: false, clients: 0 });

    const start = await client.callTool({
      name: 'telemetry_dashboard',
      arguments: { action: 'start', sessionId: 'session-1' },
    });
    const refused = start.structuredContent as { ok: boolean; error: { code: string } };
    expect(refused.ok).toBe(false);
    expect(refused.error.code).toBe('CONFIRMATION_REQUIRED');
  });

  it('refuses a misspelled dry-run flag instead of running for real', async () => {
    // A nonexistent port: before strict schemas, `dry_run` was stripped and the
    // server tried a real open, answering PORT_NOT_FOUND.
    for (const key of ['dry_run', 'dryrun', 'DryRun']) {
      const result = await client.callTool({
        name: 'serial_open',
        arguments: { port: 'COM250', [key]: true },
      });
      expect(result.isError).toBe(true);
      const text = (result.content as Array<{ text?: string }>)[0]?.text ?? '';
      expect(text).toMatch(/Input validation error/);
      expect(text).toContain(key);
      expect(result.structuredContent).toBeUndefined();
    }
    const { tools } = await client.listTools();
    const serialOpen = tools.find((t) => t.name === 'serial_open');
    expect(serialOpen?.inputSchema.additionalProperties).toBe(false);
  });

  it('rejects an unknown tool without crashing the server', async () => {
    await expect(client.callTool({ name: 'no_such_tool', arguments: {} })).rejects.toThrow();
    // The connection must survive a bad call.
    const { tools } = await client.listTools();
    expect(tools.length).toBeGreaterThan(0);
  });

  it('logs to stderr and keeps stdout clean for the protocol', () => {
    // If any log line had gone to stdout the handshake above would have failed,
    // so reaching here already proves the channel is clean. This asserts the
    // logs were not simply discarded.
    expect(stderrText).toContain('starting');
  });
});
