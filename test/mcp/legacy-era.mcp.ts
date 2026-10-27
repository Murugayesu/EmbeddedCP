/**
 * Compatibility with clients on the older protocol revision.
 *
 * MCP clients are spread across many editors and CLI agents that adopt protocol
 * revisions at different rates. This drives the server with raw JSON-RPC using
 * the 2025-era handshake, rather than the SDK client, so the test cannot be
 * satisfied by the SDK negotiating something newer on both ends.
 */

import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');
const entry = process.env.EMBEDDED_MCP_SERVER_ENTRY ?? path.join(repoRoot, 'dist', 'index.js');

const LEGACY_PROTOCOL = '2025-06-18';

let child: ChildProcessWithoutNullStreams;
let stdoutBuffer = '';
const pending = new Map<number, (msg: Record<string, unknown>) => void>();

function send(msg: Record<string, unknown>): void {
  child.stdin.write(`${JSON.stringify(msg)}\n`);
}

function request(id: number, method: string, params: Record<string, unknown> = {}) {
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out waiting for ${method}`)), 20_000);
    pending.set(id, (msg) => {
      clearTimeout(timer);
      resolve(msg);
    });
    send({ jsonrpc: '2.0', id, method, params });
  });
}

beforeAll(async () => {
  child = spawn(process.execPath, [entry], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? '',
      EMBEDDED_MCP_LOG_LEVEL: 'error',
    },
  }) as ChildProcessWithoutNullStreams;

  child.stdout.on('data', (chunk: Buffer) => {
    stdoutBuffer += chunk.toString('utf8');
    let idx = stdoutBuffer.indexOf('\n');
    while (idx !== -1) {
      const line = stdoutBuffer.slice(0, idx).trim();
      stdoutBuffer = stdoutBuffer.slice(idx + 1);
      if (line.length > 0) {
        const msg = JSON.parse(line) as Record<string, unknown>;
        const id = msg.id as number | undefined;
        if (id !== undefined && pending.has(id)) {
          pending.get(id)?.(msg);
          pending.delete(id);
        }
      }
      idx = stdoutBuffer.indexOf('\n');
    }
  });
}, 30_000);

afterAll(() => {
  child?.kill();
});

describe('older-protocol clients', () => {
  it('completes a 2025-era initialize handshake', async () => {
    const reply = await request(1, 'initialize', {
      protocolVersion: LEGACY_PROTOCOL,
      capabilities: {},
      clientInfo: { name: 'legacy-test-client', version: '1.0.0' },
    });

    expect(reply.error, JSON.stringify(reply.error)).toBeUndefined();
    const result = reply.result as { protocolVersion: string; serverInfo: { name: string } };
    expect(result.serverInfo.name).toBe('embedded-mcp');
    expect(typeof result.protocolVersion).toBe('string');

    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  });

  it('lists tools for an older-protocol client', async () => {
    const reply = await request(2, 'tools/list');
    expect(reply.error).toBeUndefined();
    const result = reply.result as { tools: Array<{ name: string; inputSchema: unknown }> };
    const names = result.tools.map((t) => t.name);
    expect(names).toContain('embedded_doctor');
    expect(names).toContain('port_list');
    for (const tool of result.tools) {
      expect(tool.inputSchema).toBeDefined();
    }
  });

  it('returns a usable text block even if the client ignores structured content', async () => {
    const reply = await request(3, 'tools/call', { name: 'port_list', arguments: {} });
    expect(reply.error).toBeUndefined();
    const result = reply.result as { content: Array<{ type: string; text: string }> };
    expect(result.content[0]?.type).toBe('text');
    // The text alone has to carry the answer for clients that read nothing else.
    expect(result.content[0]?.text.length ?? 0).toBeGreaterThan(0);
  });

  it('keeps tool names short enough for clients that prefix them with the server name', async () => {
    const reply = await request(4, 'tools/list');
    const result = reply.result as { tools: Array<{ name: string }> };
    for (const tool of result.tools) {
      // Some clients namespace as `server__tool` and cap the combined length
      // near 60 characters. Staying well inside that keeps names portable.
      expect(`embedded-mcp__${tool.name}`.length, tool.name).toBeLessThanOrEqual(60);
      expect(tool.name).toMatch(/^[a-z][a-z0-9_]*$/);
    }
  });
});
