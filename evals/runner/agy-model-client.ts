/** AGY CLI fallback for model-driven evals. The runner owns every MCP call. */
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TokenUsage } from '../graders/types.js';
import type {
  ModelClient,
  ModelToolDefinition,
  ModelTurnRequest,
  ModelTurnResponse,
} from './model-client.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const settingsPath = path.join(here, 'agy-settings.json');
const schemaPath = path.join(here, 'agy-decision.schema.json');
const MAX_EVENT_BYTES = 2 * 1024 * 1024;
const MAX_TOOL_RESULT_CHARS = 16_000;

interface AgyResult {
  status?: string;
  response?: string;
  structured_output?: unknown;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    total_tokens?: number;
  };
}

export function parseAgyResult(value: unknown, callIndex: number): ModelTurnResponse {
  if (!value || typeof value !== 'object') throw new Error('AGY returned no result.');
  const result = value as AgyResult;
  if (result.status !== 'SUCCESS')
    throw new Error(`AGY result status: ${result.status ?? 'unknown'}`);
  const decision = result.structured_output ?? JSON.parse(result.response ?? '{}');
  if (!decision || typeof decision !== 'object') throw new Error('AGY decision is not an object.');
  const parsed = decision as { content?: unknown; toolCalls?: unknown };
  if (typeof parsed.content !== 'string' || !Array.isArray(parsed.toolCalls)) {
    throw new Error('AGY decision lacks content or toolCalls.');
  }
  const toolCalls = parsed.toolCalls.map((raw, index) => {
    if (!raw || typeof raw !== 'object') throw new Error('AGY tool call is invalid.');
    const call = raw as { name?: unknown; arguments?: unknown };
    if (
      typeof call.name !== 'string' ||
      !call.arguments ||
      typeof call.arguments !== 'object' ||
      Array.isArray(call.arguments)
    ) {
      throw new Error('AGY tool call lacks a name or object arguments.');
    }
    return {
      id: `agy_${callIndex}_${index}`,
      name: call.name,
      arguments: call.arguments as Record<string, unknown>,
    };
  });
  const usage: TokenUsage | undefined = result.usage
    ? {
        ...(result.usage.input_tokens !== undefined
          ? { inputTokens: result.usage.input_tokens }
          : {}),
        ...(result.usage.output_tokens !== undefined
          ? { outputTokens: result.usage.output_tokens }
          : {}),
        ...(result.usage.total_tokens !== undefined
          ? { totalTokens: result.usage.total_tokens }
          : {}),
      }
    : undefined;
  return {
    content: parsed.content,
    toolCalls,
    ...(usage ? { usage } : {}),
    finishReason: toolCalls.length ? 'tool_calls' : 'stop',
  };
}

export function buildAgyPrompt(request: ModelTurnRequest, previousMessageCount: number): string {
  if (previousMessageCount === 0) {
    const system = request.messages.find((m) => m.role === 'system');
    const user = request.messages.find((m) => m.role === 'user');
    const tools = request.tools.map((t: ModelToolDefinition) => ({
      name: t.function.name,
      description: t.function.description,
      inputSchema: t.function.parameters,
    }));
    return [
      'You are participating in an isolated EmbeddedCP MCP agent-task evaluation.',
      'Your only available actions are the listed MCP tools. Return one JSON object matching the required schema.',
      'To use a tool, put its exact name and JSON arguments in toolCalls. The runner will execute it and return its result.',
      'If you are ready to answer the user, set toolCalls to [] and put the complete answer in content.',
      'Do not claim a command ran until a tool result confirms it. Do not use your own shell, files, web, or other MCP connections.',
      request.seed !== undefined ? `Trial identifier: ${request.seed}.` : '',
      `System instructions: ${system?.content ?? ''}`,
      `User request: ${user?.content ?? ''}`,
      `Available MCP tools: ${JSON.stringify(tools)}`,
    ]
      .filter(Boolean)
      .join('\n\n');
  }
  const newMessages = request.messages.slice(previousMessageCount);
  const results = newMessages
    .filter((m) => m.role === 'tool')
    .map((m) => ({
      toolCallId: m.tool_call_id,
      result: m.content.slice(0, MAX_TOOL_RESULT_CHARS),
      truncated: m.content.length > MAX_TOOL_RESULT_CHARS,
    }));
  return [
    `MCP tool results: ${JSON.stringify(results)}`,
    'Choose the next MCP tool call or finish. Return one JSON object matching the required schema.',
  ].join('\n\n');
}

export class AgyModelClient implements ModelClient {
  readonly modelId: string;
  private child: ChildProcessWithoutNullStreams | undefined;
  private buffer = '';
  private pending:
    | { resolve: (result: AgyResult) => void; reject: (error: Error) => void }
    | undefined;
  private priorMessageCount = 0;
  private callIndex = 0;
  private stderr = '';

  constructor(private readonly model = 'gemini-4-hydrogen-medium') {
    this.modelId = `agy/${model}`;
  }

  async beginTrial(context: { cwd: string; seed?: number }): Promise<void> {
    if (this.child) throw new Error('AGY trial already active.');
    this.buffer = '';
    this.stderr = '';
    this.priorMessageCount = 0;
    this.callIndex = 0;
    const child = spawn(
      'agy',
      [
        '--model',
        this.model,
        '--settings',
        settingsPath,
        '--json-schema',
        schemaPath,
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--print-timeout',
        '180s',
        '--disable-slash-commands',
      ],
      { cwd: context.cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
    );
    this.child = child;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => this.consume(chunk));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      this.stderr = (this.stderr + chunk).slice(-4096);
    });
    child.on('error', (error) => this.fail(error));
    child.on('exit', (code) => {
      this.fail(new Error(`AGY exited with code ${code}: ${this.stderr.slice(-500)}`));
      if (this.child === child) this.child = undefined;
    });
  }

  private consume(chunk: string): void {
    this.buffer += chunk;
    if (this.buffer.length > MAX_EVENT_BYTES) {
      this.fail(new Error('AGY output event exceeded the size limit.'));
      this.child?.kill();
      return;
    }
    for (;;) {
      const end = this.buffer.indexOf('\n');
      if (end < 0) return;
      const line = this.buffer.slice(0, end).trim();
      this.buffer = this.buffer.slice(end + 1);
      if (!line) continue;
      let event: { event?: string; result?: AgyResult };
      try {
        event = JSON.parse(line) as typeof event;
      } catch {
        continue;
      }
      if (event.event === 'result' && this.pending) {
        const pending = this.pending;
        this.pending = undefined;
        pending.resolve(event.result ?? {});
      }
    }
  }

  private fail(error: Error): void {
    const pending = this.pending;
    this.pending = undefined;
    pending?.reject(error);
  }

  async completeTurn(request: ModelTurnRequest): Promise<ModelTurnResponse> {
    const child = this.child;
    if (!child?.stdin.writable) throw new Error('AGY trial is not active.');
    if (this.pending) throw new Error('Concurrent AGY turns are not supported.');
    if (request.signal?.aborted) throw request.signal.reason;
    const prompt = buildAgyPrompt(request, this.priorMessageCount);
    const result = await new Promise<AgyResult>((resolve, reject) => {
      const onAbort = () => {
        this.fail(new Error('AGY turn aborted.'));
        child.kill();
      };
      request.signal?.addEventListener('abort', onAbort, { once: true });
      this.pending = {
        resolve: (value) => {
          request.signal?.removeEventListener('abort', onAbort);
          resolve(value);
        },
        reject: (error) => {
          request.signal?.removeEventListener('abort', onAbort);
          reject(error);
        },
      };
      child.stdin.write(
        `${JSON.stringify({ event: 'user', message: { content: prompt } })}\n`,
        (error) => {
          if (error) this.fail(error);
        },
      );
    });
    this.priorMessageCount = request.messages.length;
    return parseAgyResult(result, ++this.callIndex);
  }

  async endTrial(): Promise<void> {
    const child = this.child;
    this.child = undefined;
    if (!child) return;
    this.fail(new Error('AGY trial ended.'));
    child.stdin.end();
    if (child.exitCode !== null) return;
    await Promise.race([
      new Promise<void>((resolve) => child.once('exit', () => resolve())),
      new Promise<void>((resolve) => setTimeout(resolve, 1000)),
    ]);
    if (child.exitCode === null) child.kill();
  }
}
