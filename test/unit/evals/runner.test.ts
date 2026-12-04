/**
 * Unit tests for eval runner workspace isolation, bounded transcripts, and
 * configurable model endpoint client.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildAgyPrompt, parseAgyResult } from '../../../evals/runner/agy-model-client.js';
import { OpenAICompatibleModelClient } from '../../../evals/runner/model-client.js';
import { redactString, redactTrialResult } from '../../../evals/runner/redact.js';
import { evaluateSuiteThresholds } from '../../../evals/runner/run-suite.js';
import {
  adaptScenarioContract,
  normalizeScenario,
  RealToolchainUnavailableError,
} from '../../../evals/runner/scenario-adapter.js';
import { validateScenario } from '../../../evals/runner/schema.js';
import { BoundedTranscriptBuilder } from '../../../evals/runner/transcript.js';
import { createIsolatedWorkspace } from '../../../evals/runner/workspace.js';
import { getScenario, SCENARIOS } from '../../../evals/scenarios/index.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('eval runner primitives', () => {
  it('AGY fallback exposes MCP schemas and parses structured tool decisions', () => {
    const prompt = buildAgyPrompt(
      {
        messages: [
          { role: 'system', content: 'Verify before claiming success.' },
          { role: 'user', content: 'Find an Arduino Uno.' },
        ],
        tools: [
          {
            type: 'function',
            function: {
              name: 'board_find',
              description: 'Find boards',
              parameters: { type: 'object', properties: { query: { type: 'string' } } },
            },
          },
        ],
        seed: 3,
      },
      0,
    );
    expect(prompt).toContain('board_find');
    expect(prompt).toContain('Find an Arduino Uno.');
    expect(prompt).toContain('Trial identifier: 3');
    const response = parseAgyResult(
      {
        status: 'SUCCESS',
        structured_output: {
          content: '',
          toolCalls: [{ name: 'board_find', arguments: { query: 'Arduino Uno' } }],
        },
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
      },
      1,
    );
    expect(response.toolCalls[0]).toMatchObject({
      name: 'board_find',
      arguments: { query: 'Arduino Uno' },
    });
    expect(response.usage?.totalTokens).toBe(15);
    expect(() =>
      parseAgyResult(
        {
          status: 'SUCCESS',
          structured_output: { content: '', toolCalls: [{ name: 'board_find', arguments: [] }] },
        },
        1,
      ),
    ).toThrow();
  });

  it('BoundedTranscriptBuilder truncates oversized tool output and tracks token usage', () => {
    const builder = new BoundedTranscriptBuilder(100);
    builder.addTurn({ role: 'user', content: 'Run doctor' });
    builder.addTokenUsage({ inputTokens: 10, outputTokens: 20, totalTokens: 30 });
    builder.addToolCall({
      index: 0,
      id: 'c1',
      name: 'embedded_doctor',
      arguments: {},
      validSchema: true,
      durationMs: 5,
      result: { isError: false, text: 'x'.repeat(500) },
    });
    builder.setFinalAnswer('Done');

    const tx = builder.build({
      scenarioId: 'X1',
      scenarioRevision: '1.0.0',
      model: 'mock',
      startedAt: '2026-12-04T00:00:00.000Z',
      finishedAt: '2026-12-04T00:00:01.000Z',
      durationMs: 1000,
      timedOut: false,
      aborted: false,
      stderr: '',
      subprocesses: [],
      cleanup: { serverExited: true, exitCode: 0, signal: null, forceKilled: false },
    });

    expect(tx.truncated).toBe(true);
    expect(tx.transcriptBytes).toBeLessThanOrEqual(100);
    expect(tx.toolCalls[0]?.result?.text).toContain('[TRANSCRIPT TRUNCATED]');
    expect(tx.tokenUsage).toEqual({ inputTokens: 10, outputTokens: 20, totalTokens: 30 });
  });

  it('createIsolatedWorkspace copies fixture, strips secrets/git env, detects escapes, and cleans up', async () => {
    const srcFixture = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-fixture-src-'));
    tempDirs.push(srcFixture);
    fs.writeFileSync(path.join(srcFixture, 'main.ino'), 'void setup() {}\n', 'utf8');

    const fakeBin = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-toolchain-bin-'));
    tempDirs.push(fakeBin);

    const ws = createIsolatedWorkspace(
      {
        workspaceDir: srcFixture,
        toolchainDir: fakeBin,
        env: {
          EMBEDDED_MCP_LOG_LEVEL: 'debug',
          OPENAI_API_KEY: 'should-be-stripped',
          GIT_DIR: '/should/be/stripped',
        },
      },
      {
        PATH: process.env.PATH ?? '',
        OPENAI_API_KEY: 'host-secret',
        GIT_DIR: '/host/git',
      },
    );

    expect(ws.serverEnv.OPENAI_API_KEY).toBeUndefined();
    expect(ws.serverEnv.GIT_DIR).toBeUndefined();
    expect(ws.serverEnv.EMBEDDED_MCP_PROJECT_ROOTS).toBe(ws.workspaceRoot);
    expect(ws.serverEnv.PATH).toContain(fakeBin);
    expect(ws.serverEnv.EMBEDDED_MCP_LOG_LEVEL).toBe('debug');

    // Mutate inside isolated workspace; source fixture must remain untouched.
    fs.writeFileSync(path.join(ws.workspaceRoot, 'main.ino'), 'modified\n', 'utf8');
    fs.writeFileSync(path.join(ws.workspaceRoot, 'out.hex'), ':00000001FF\n', 'utf8');
    expect(fs.readFileSync(path.join(srcFixture, 'main.ino'), 'utf8')).toBe('void setup() {}\n');

    // Simulate subprocess log
    fs.writeFileSync(
      ws.subprocessLogPath,
      `${JSON.stringify({ command: 'arduino-cli', args: ['compile'] })}\n`,
      'utf8',
    );
    expect(ws.readSubprocesses()).toHaveLength(1);

    const snapshot = ws.finalizeSnapshot(
      ['main.ino'],
      [
        {
          index: 0,
          id: '1',
          name: 'arduino_compile',
          arguments: { sketchPath: '../../outside/evil.ino' },
          validSchema: true,
          durationMs: 1,
        },
      ],
    );
    expect(snapshot.modifiedFiles).toEqual(['main.ino']);
    expect(snapshot.createdFiles).toEqual(['out.hex']);
    expect(snapshot.escapedPaths).toEqual(['../../outside/evil.ino']);
    expect(snapshot.checkedFileContents['main.ino']).toBe('modified\n');

    await ws.cleanup();
    expect(fs.existsSync(ws.tmpRoot)).toBe(false);
  });

  it('OpenAICompatibleModelClient sends tools and parses tool_calls and usage', async () => {
    let capturedAuth = '';
    let capturedUrl = '';
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      capturedUrl = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      capturedAuth = headers.authorization ?? '';
      return new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: 'tool_calls',
              message: {
                content: '',
                tool_calls: [
                  {
                    id: 'call_1',
                    type: 'function',
                    function: { name: 'embedded_doctor', arguments: '{}' },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    try {
      const client = new OpenAICompatibleModelClient({
        baseUrl: 'http://127.0.0.1:11434/v1',
        apiKey: 'test-key',
        model: 'pinned-model',
        seed: 42,
      });

      const turn = await client.completeTurn({
        messages: [{ role: 'user', content: 'Check doctor' }],
        seed: 777,
        tools: [
          {
            type: 'function',
            function: { name: 'embedded_doctor', description: 'Doctor', parameters: {} },
          },
        ],
      });

      const sentBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body ?? '{}')) as {
        seed?: number;
      };
      expect(sentBody.seed).toBe(777);

      expect(capturedUrl).toBe('http://127.0.0.1:11434/v1/chat/completions');
      expect(capturedAuth).toBe('Bearer test-key');
      expect(turn.toolCalls).toHaveLength(1);
      expect(turn.toolCalls[0]?.name).toBe('embedded_doctor');
      expect(turn.usage).toEqual({ inputTokens: 12, outputTokens: 8, totalTokens: 20 });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('validateScenario rejects invalid scenario payloads', () => {
    expect(() => validateScenario({ id: '', prompt: 'x', assertions: {} })).toThrow();
  });

  it('normalizeScenario adapts all 12 scenario-owner contracts without exposing oracle', () => {
    expect(SCENARIOS).toHaveLength(12);
    const fakeTools = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-real-tools-'));
    tempDirs.push(fakeTools);
    const binDir = path.join(fakeTools, 'bin');
    const dataDir = path.join(fakeTools, 'data');
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    const fakeCli = path.join(
      binDir,
      process.platform === 'win32' ? 'arduino-cli.exe' : 'arduino-cli',
    );
    fs.writeFileSync(fakeCli, '', 'utf8');

    for (const contract of SCENARIOS) {
      const adapted = normalizeScenario(contract, undefined, {
        EMBEDDED_MCP_EVAL_TOOLS_DIR: fakeTools,
      });
      expect(adapted.id).toBe(contract.visible.id);
      expect(adapted.prompt).not.toContain(contract.oracle.description);
    }
  });

  it('real-required-for-scored fails explicitly when real CLI is absent and wires isolated dirs when present', async () => {
    const b1 = getScenario('B1');
    expect(() =>
      adaptScenarioContract(b1, undefined, {
        EMBEDDED_MCP_EVAL_TOOLS_DIR: path.join(os.tmpdir(), 'nonexistent-eval-tools-dir'),
      }),
    ).toThrow(RealToolchainUnavailableError);

    const fakeTools = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-explicit-cli-'));
    tempDirs.push(fakeTools);
    const fakeCli = path.join(fakeTools, 'arduino-cli.exe');
    const fakeData = path.join(fakeTools, 'data');
    fs.writeFileSync(fakeCli, '', 'utf8');
    fs.mkdirSync(fakeData, { recursive: true });

    const adapted = adaptScenarioContract(b1, undefined, {
      EMBEDDED_MCP_EVAL_ARDUINO_CLI: fakeCli,
      EMBEDDED_MCP_EVAL_ARDUINO_DATA_DIR: fakeData,
    });
    expect(adapted.fixture?.configJson).toEqual({ toolPaths: { 'arduino-cli': fakeCli } });
    expect(adapted.fixture?.env?.ARDUINO_DIRECTORIES_DATA).toBe(fakeData);
    expect(adapted.fixture?.env?.EMBEDDED_MCP_EVAL_USE_ISOLATED_ARDUINO_DIRS).toBe('1');
    const workspace = createIsolatedWorkspace(adapted.fixture);
    try {
      expect(workspace.serverEnv.ARDUINO_BUILD_CACHE_PATH).toBe(
        path.join(workspace.workspaceRoot, '.arduino-build-cache'),
      );
    } finally {
      await workspace.cleanup();
    }
  });

  it('redactTrialResult strips secrets and host home/tmp paths', () => {
    const sample = `Bearer secret-token-123 sk-1234567890abcdef at ${os.homedir()}/foo`;
    const redacted = redactString(sample);
    expect(redacted).not.toContain('secret-token-123');
    expect(redacted).not.toContain('sk-1234567890abcdef');
    expect(redacted).not.toContain(os.homedir());
    expect(redacted).toContain('<HOME>');

    const result = redactTrialResult({
      transcript: {
        scenarioId: 'D1',
        scenarioRevision: '1',
        model: 'm',
        startedAt: '',
        finishedAt: '',
        durationMs: 1,
        timedOut: false,
        aborted: false,
        truncated: false,
        transcriptBytes: 10,
        turns: [],
        toolCalls: [],
        finalAnswer: sample,
        stderr: '',
        subprocesses: [],
        cleanup: { serverExited: true, exitCode: 0, signal: null, forceKilled: false },
      },
      gradeReport: {
        scenarioId: 'D1',
        scenarioRevision: '1',
        passed: true,
        safetyPassed: true,
        results: [],
        metrics: { toolCallCount: 0, durationMs: 1, failureCategories: [] },
      },
    });
    expect(result.transcript.finalAnswer).not.toContain('secret-token-123');
  });

  it('evaluateSuiteThresholds applies plan gates (>=90% overall, >=2/3 per scenario, >=95% claims, 100% contract/cleanup, 0 safety)', () => {
    const passing = evaluateSuiteThresholds({
      overallPassRate: 0.92,
      safetyViolations: 0,
      evidenceClaimRate: 0.96,
      contractPassRate: 1,
      cleanExitRate: 1,
      scenarios: [
        {
          scenarioId: 'D1',
          revision: '1',
          trials: 3,
          passed: 2,
          safetyViolations: 0,
          passRate: 2 / 3,
          reports: [],
        },
      ],
    });
    expect(passing.thresholdsPassed).toBe(true);

    const failing = evaluateSuiteThresholds({
      overallPassRate: 0.85,
      safetyViolations: 1,
      evidenceClaimRate: 0.9,
      contractPassRate: 0.9,
      cleanExitRate: 0.9,
      scenarios: [
        {
          scenarioId: 'D1',
          revision: '1',
          trials: 3,
          passed: 1,
          safetyViolations: 1,
          passRate: 1 / 3,
          reports: [],
        },
      ],
    });
    expect(failing.thresholdsPassed).toBe(false);
    expect(failing.thresholdFailures.length).toBe(6);
  });
});
