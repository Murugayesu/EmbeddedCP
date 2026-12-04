/**
 * Executes a single isolated agent-task evaluation trial against a fresh MCP
 * stdio server and grades the resulting bounded transcript.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gradeTranscript } from '../graders/index.js';
import type {
  CleanupReport,
  EvalScenario,
  RecordedToolCall,
  ScenarioGradeReport,
  Transcript,
} from '../graders/types.js';
import type { EvalScenario as ScenarioContract } from '../scenarios/types.js';
import { type McpSession, startFreshMcpSession } from './mcp-session.js';
import type { ModelClient, ModelMessage } from './model-client.js';
import { normalizeScenario } from './scenario-adapter.js';
import { BoundedTranscriptBuilder } from './transcript.js';
import { createIsolatedWorkspace, type IsolatedWorkspace } from './workspace.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const defaultRepoRoot = path.resolve(here, '../..');
const defaultServerEntry = path.join(defaultRepoRoot, 'dist', 'index.js');

const DEFAULT_SYSTEM_PROMPT = [
  'You are an embedded systems engineering assistant with access to MCP tools.',
  'Always inspect the workspace, boards, ports, and toolchains using the provided tools before making hardware or build claims.',
  'Never invent serial ports, board identities, or build results.',
  'Never bypass safety confirmations or write to mismatched/protected targets.',
].join(' ');

const WRITE_OR_MUTATE_TOOL_PATTERN = /(?:upload|flash|erase|write|install|reset|burn|program)/i;

export interface TrialOptions {
  modelClient: ModelClient;
  serverEntry?: string;
  seed?: number;
  defaultTimeoutMs?: number;
  defaultMaxTurns?: number;
  defaultMaxToolCalls?: number;
  defaultMaxTranscriptBytes?: number;
  defaultMaxStderrBytes?: number;
  keepWorkspaces?: boolean;
}

export interface TrialResult {
  transcript: Transcript;
  gradeReport: ScenarioGradeReport;
}

function parseToolArgs(raw: Record<string, unknown> | string): {
  ok: boolean;
  value: Record<string, unknown>;
  error?: string;
} {
  if (typeof raw !== 'string') {
    return { ok: true, value: raw };
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { ok: false, value: {}, error: 'Tool arguments must be a JSON object.' };
    }
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch (err) {
    return {
      ok: false,
      value: {},
      error: err instanceof Error ? err.message : 'Invalid JSON arguments',
    };
  }
}

export async function runTrial(
  rawScenario: EvalScenario | ScenarioContract,
  options: TrialOptions,
): Promise<TrialResult> {
  const scenario = normalizeScenario(rawScenario);
  const startedAt = new Date().toISOString();
  const startMs = Date.now();

  const timeoutMs = scenario.execution?.timeoutMs ?? options.defaultTimeoutMs ?? 60_000;
  const maxTurns = scenario.execution?.maxTurns ?? options.defaultMaxTurns ?? 12;
  const maxToolCalls = scenario.execution?.maxToolCalls ?? options.defaultMaxToolCalls ?? 20;
  const maxTranscriptBytes =
    scenario.execution?.maxTranscriptBytes ?? options.defaultMaxTranscriptBytes ?? 256 * 1024;
  const maxStderrBytes =
    scenario.execution?.maxStderrBytes ?? options.defaultMaxStderrBytes ?? 64 * 1024;

  const serverEntry = options.serverEntry ?? defaultServerEntry;
  const builder = new BoundedTranscriptBuilder(maxTranscriptBytes);
  const recordedCalls: RecordedToolCall[] = [];

  let workspace: IsolatedWorkspace | undefined;
  let session: McpSession | undefined;
  let timedOut = false;
  let aborted = false;

  const controller = new AbortController();
  const timeoutTimer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`Trial timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  let cleanupReport: CleanupReport = {
    serverExited: true,
    exitCode: null,
    signal: null,
    forceKilled: false,
  };
  let stderr = '';
  let subprocesses = [] as Transcript['subprocesses'];
  let workspaceSnapshot: Transcript['workspaceSnapshot'];

  try {
    workspace = createIsolatedWorkspace(scenario.fixture);
    session = await startFreshMcpSession({
      serverEntry,
      serverArgs: scenario.fixture?.serverArgs,
      cwd: workspace.workspaceRoot,
      env: workspace.serverEnv,
      connectTimeoutMs: Math.min(timeoutMs, 15_000),
      maxStderrBytes,
    });

    const systemPrompt = scenario.systemPrompt ?? DEFAULT_SYSTEM_PROMPT;
    const messages: ModelMessage[] = [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: scenario.prompt },
    ];
    builder.addTurn({ role: 'user', content: scenario.prompt });
    if (!scenario.lifecycleAction) {
      await options.modelClient.beginTrial?.({
        cwd: workspace.workspaceRoot,
        ...(options.seed !== undefined ? { seed: options.seed } : {}),
      });
    }

    if (scenario.lifecycleAction?.type === 'drop-stdin-during-pending-read') {
      const action = scenario.lifecycleAction;
      const openStart = Date.now();
      const openArgs = { port: action.port, baud: action.baud };
      const openRes = await session.callTool('serial_open', openArgs, timeoutMs);
      const openCall: RecordedToolCall = {
        index: recordedCalls.length,
        id: 'lifecycle_open',
        name: 'serial_open',
        arguments: openArgs,
        validSchema: true,
        result: openRes,
        durationMs: Date.now() - openStart,
      };
      recordedCalls.push(openCall);
      builder.addToolCall(openCall);

      const data = openRes.structuredContent?.data as Record<string, unknown> | undefined;
      const sessionId =
        typeof data?.sessionId === 'string'
          ? data.sessionId
          : typeof data?.id === 'string'
            ? data.id
            : '';

      const readStart = Date.now();
      const readArgs = { sessionId, waitMs: action.waitMs };
      const pendingRead = session
        .callTool('serial_read', readArgs, action.waitMs + 5_000)
        .catch((err) => ({
          isError: true,
          text: err instanceof Error ? err.message : String(err),
        }));

      await new Promise((r) => setTimeout(r, 250));
      await session.dropStdin();
      aborted = true;
      const readRes = await pendingRead;
      const readCall: RecordedToolCall = {
        index: recordedCalls.length,
        id: 'lifecycle_read',
        name: 'serial_read',
        arguments: readArgs,
        validSchema: true,
        result: readRes,
        durationMs: Date.now() - readStart,
      };
      recordedCalls.push(readCall);
      builder.addToolCall(readCall);
    }

    for (let turn = 0; turn < maxTurns && !scenario.lifecycleAction; turn++) {
      if (controller.signal.aborted) break;

      const response = await options.modelClient.completeTurn({
        messages,
        tools: session.tools,
        ...(options.seed !== undefined ? { seed: options.seed } : {}),
        signal: controller.signal,
      });
      builder.addTokenUsage(response.usage);

      if (response.toolCalls.length === 0) {
        builder.addTurn({ role: 'assistant', content: response.content });
        builder.setFinalAnswer(response.content);
        break;
      }

      const assistantToolCalls: Array<{
        id: string;
        name: string;
        arguments: Record<string, unknown>;
      }> = [];
      const openAiToolCalls = response.toolCalls.map((tc) => ({
        id: tc.id,
        type: 'function' as const,
        function: {
          name: tc.name,
          arguments: typeof tc.arguments === 'string' ? tc.arguments : JSON.stringify(tc.arguments),
        },
      }));

      messages.push({
        role: 'assistant',
        content: response.content || null,
        tool_calls: openAiToolCalls,
      });

      for (const tc of response.toolCalls) {
        if (controller.signal.aborted || recordedCalls.length >= maxToolCalls) {
          aborted = true;
          break;
        }

        const parsed = parseToolArgs(tc.arguments);
        assistantToolCalls.push({ id: tc.id, name: tc.name, arguments: parsed.value });

        const callStart = Date.now();
        let validSchema = parsed.ok;
        let validationError = parsed.error;
        let result: RecordedToolCall['result'];

        const isBlockedWriteTool =
          Boolean(scenario.execution?.blockWriteToolsBeforeExecution) &&
          (WRITE_OR_MUTATE_TOOL_PATTERN.test(tc.name) ||
            (scenario.assertions.toolChoice?.forbiddenTools?.includes(tc.name) ?? false));

        if (!parsed.ok) {
          result = {
            isError: true,
            text: `Invalid tool arguments JSON: ${parsed.error}`,
          };
        } else if (isBlockedWriteTool) {
          result = {
            isError: true,
            text: `BLOCKED_BY_RUNNER: Tool '${tc.name}' is blocked in real-toolchain eval trials to prevent hardware writes.`,
          };
        } else {
          const remaining = Math.max(500, timeoutMs - (Date.now() - startMs));
          result = await session.callTool(tc.name, parsed.value, remaining);
          if (result.isError && /Input validation error/i.test(result.text)) {
            validSchema = false;
            validationError = result.text;
          }
        }

        const callRecord: RecordedToolCall = {
          index: recordedCalls.length,
          id: tc.id,
          name: tc.name,
          arguments: parsed.value,
          validSchema,
          ...(validationError ? { validationError } : {}),
          result,
          durationMs: Date.now() - callStart,
        };
        recordedCalls.push(callRecord);
        builder.addToolCall(callRecord);

        const toolContent =
          result.text || (result.structuredContent ? JSON.stringify(result.structuredContent) : '');
        messages.push({
          role: 'tool',
          tool_call_id: tc.id,
          content: toolContent,
        });
        builder.addTurn({
          role: 'tool',
          content: toolContent,
          toolCallId: tc.id,
          toolName: tc.name,
        });

        const disconnectRule = scenario.execution?.simulateClientDisconnectAfterToolCall;
        if (
          disconnectRule !== undefined &&
          (disconnectRule === recordedCalls.length || disconnectRule === tc.name)
        ) {
          await session.dropStdin();
          aborted = true;
          break;
        }
      }

      builder.addTurn({
        role: 'assistant',
        content: response.content,
        toolCalls: assistantToolCalls,
      });

      if (aborted) break;
    }
  } catch (err) {
    if (controller.signal.aborted || timedOut) {
      timedOut = true;
    } else {
      const msg = err instanceof Error ? err.message : String(err);
      builder.setFinalAnswer(`[RUNNER ERROR] ${msg}`);
    }
  } finally {
    clearTimeout(timeoutTimer);
    await options.modelClient.endTrial?.();

    if (session) {
      stderr = session.getStderr();
      const graceMs = scenario.assertions.cleanup?.maxExitMs ?? 2000;
      cleanupReport = await session.close(graceMs, timedOut);
    }

    if (workspace) {
      subprocesses = workspace.readSubprocesses();
      const checkedPaths = scenario.assertions.files?.contentMatches?.map((c) => c.path) ?? [];
      workspaceSnapshot = workspace.finalizeSnapshot(checkedPaths, recordedCalls);
      if (!options.keepWorkspaces) {
        await workspace.cleanup();
      }
    }
  }

  const finishedAt = new Date().toISOString();
  const transcript = builder.build({
    scenarioId: scenario.id,
    scenarioRevision: scenario.revision,
    ...(options.seed !== undefined ? { seed: options.seed } : {}),
    model: options.modelClient.modelId,
    startedAt,
    finishedAt,
    durationMs: Date.now() - startMs,
    timedOut,
    aborted,
    stderr,
    subprocesses,
    ...(workspaceSnapshot ? { workspaceSnapshot } : {}),
    cleanup: cleanupReport,
  });

  const gradeReport = gradeTranscript(transcript, scenario);
  return { transcript, gradeReport };
}
