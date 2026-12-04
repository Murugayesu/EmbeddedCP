/**
 * Configurable model endpoint client for driving agent-task evals.
 *
 * Uses an OpenAI-compatible `/chat/completions` HTTP interface via Node's
 * built-in `fetch`, and allows injecting a deterministic mock `ModelClient`
 * for unit/smoke tests.
 */

import type { TokenUsage } from '../graders/types.js';

export interface ModelToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export type ModelMessage =
  | { role: 'system' | 'user'; content: string }
  | {
      role: 'assistant';
      content: string | null;
      tool_calls?: Array<{
        id: string;
        type: 'function';
        function: { name: string; arguments: string };
      }>;
    }
  | {
      role: 'tool';
      tool_call_id: string;
      content: string;
    };

export interface ModelToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown> | string;
}

export interface ModelTurnRequest {
  messages: ModelMessage[];
  tools: ModelToolDefinition[];
  seed?: number;
  signal?: AbortSignal;
}

export interface ModelTurnResponse {
  content: string;
  toolCalls: ModelToolCall[];
  usage?: TokenUsage;
  finishReason?: string;
}

export interface ModelClient {
  readonly modelId: string;
  beginTrial?(context: { cwd: string; seed?: number }): Promise<void>;
  endTrial?(): Promise<void>;
  completeTurn(request: ModelTurnRequest): Promise<ModelTurnResponse>;
}

export interface ModelEndpointConfig {
  baseUrl: string;
  apiKey?: string;
  model: string;
  temperature?: number;
  seed?: number;
  maxTokens?: number;
  headers?: Record<string, string>;
}

interface OpenAIChatCompletionResponse {
  choices?: Array<{
    finish_reason?: string;
    message?: {
      content?: string | null;
      tool_calls?: Array<{
        id?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
}

export class OpenAICompatibleModelClient implements ModelClient {
  readonly modelId: string;
  private readonly config: ModelEndpointConfig;

  constructor(config: ModelEndpointConfig) {
    this.config = config;
    this.modelId = config.model;
  }

  async completeTurn(request: ModelTurnRequest): Promise<ModelTurnResponse> {
    const base = this.config.baseUrl.replace(/\/+$/, '');
    const url = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;

    const headers: Record<string, string> = {
      'content-type': 'application/json',
      ...(this.config.headers ?? {}),
    };
    if (this.config.apiKey) {
      headers.authorization = `Bearer ${this.config.apiKey}`;
    }

    const body: Record<string, unknown> = {
      model: this.config.model,
      messages: request.messages,
      temperature: this.config.temperature ?? 0,
    };
    if (request.tools.length > 0) {
      body.tools = request.tools;
    }
    const effectiveSeed = request.seed ?? this.config.seed;
    if (effectiveSeed !== undefined) {
      body.seed = effectiveSeed;
    }
    if (this.config.maxTokens !== undefined) {
      body.max_tokens = this.config.maxTokens;
    }

    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: request.signal,
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      throw new Error(`Model endpoint returned HTTP ${response.status}: ${errText.slice(0, 500)}`);
    }

    const data = (await response.json()) as OpenAIChatCompletionResponse;
    const choice = data.choices?.[0];
    const message = choice?.message;

    const toolCalls: ModelToolCall[] = (message?.tool_calls ?? []).map((tc, idx) => ({
      id: tc.id ?? `call_${idx}`,
      name: tc.function?.name ?? '',
      arguments: tc.function?.arguments ?? '{}',
    }));

    const usage: TokenUsage | undefined = data.usage
      ? {
          ...(data.usage.prompt_tokens !== undefined
            ? { inputTokens: data.usage.prompt_tokens }
            : {}),
          ...(data.usage.completion_tokens !== undefined
            ? { outputTokens: data.usage.completion_tokens }
            : {}),
          ...(data.usage.total_tokens !== undefined
            ? { totalTokens: data.usage.total_tokens }
            : {}),
        }
      : undefined;

    return {
      content: message?.content ?? '',
      toolCalls,
      ...(usage ? { usage } : {}),
      ...(choice?.finish_reason ? { finishReason: choice.finish_reason } : {}),
    };
  }
}
