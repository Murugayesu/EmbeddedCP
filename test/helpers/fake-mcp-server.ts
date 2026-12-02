/**
 * A stand-in for McpServer that captures registrations.
 *
 * Lets the registrar's behaviour (the confirmation gate, error mapping, result
 * capping) be tested directly, without a transport or a child process in the
 * way.
 */

import type { McpServer } from '@modelcontextprotocol/server';

export interface CapturedTool {
  name: string;
  config: {
    title?: string;
    description?: string;
    inputSchema?: unknown;
    outputSchema?: unknown;
    annotations?: Record<string, unknown>;
    _meta?: Record<string, unknown>;
  };
  call: (args: unknown, opts?: FakeCallOptions) => Promise<CapturedResult>;
}

export interface FakeCallOptions {
  progressToken?: string | number;
  signal?: AbortSignal;
  /** Makes every notification reject, as the SDK does once the transport has closed. */
  disconnected?: boolean;
}

export interface CapturedResult {
  content: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export interface FakeServer {
  server: McpServer;
  tools: Map<string, CapturedTool>;
  notifications: Array<{ method: string; params?: Record<string, unknown> }>;
}

export function createFakeServer(): FakeServer {
  const tools = new Map<string, CapturedTool>();
  const notifications: FakeServer['notifications'] = [];

  const server = {
    registerTool(
      name: string,
      config: CapturedTool['config'],
      handler: (args: unknown, ctx: unknown) => Promise<CapturedResult>,
    ) {
      tools.set(name, {
        name,
        config,
        call: async (args, opts = {}) => {
          const ctx = {
            mcpReq: {
              id: 1,
              method: 'tools/call',
              signal: opts.signal ?? new AbortController().signal,
              _meta:
                opts.progressToken === undefined
                  ? undefined
                  : { progressToken: opts.progressToken },
              notify: async (n: { method: string; params?: Record<string, unknown> }) => {
                if (opts.disconnected) throw new Error('Not connected');
                notifications.push(n);
              },
            },
          };
          const result = await handler(args, ctx);
          const output = config.outputSchema as
            | { safeParse(value: unknown): { success: boolean; error?: unknown } }
            | undefined;
          if (output && result.structuredContent) {
            const checked = output.safeParse(result.structuredContent);
            if (!checked.success) {
              throw new Error(
                `${name} returned data outside its output schema: ${String(checked.error)}`,
              );
            }
          }
          return result;
        },
      });
      return {};
    },
  } as unknown as McpServer;

  return { server, tools, notifications };
}
