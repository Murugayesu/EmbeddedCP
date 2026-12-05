import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { afterEach, describe, expect, it } from 'vitest';
import { TelemetryLineParser } from '../../src/core/telemetry/parser.js';
import {
  getHiddenOracle,
  getScenario,
  getVisibleScenario,
  SCENARIO_IDS,
  SCENARIOS,
} from './index.js';
import type { EvalScenario, ScenarioId } from './types.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../..');
const FIXTURES_DIR = path.join(HERE, 'fixtures');
const SERVER_ENTRY = path.join(REPO_ROOT, 'dist', 'index.js');

const EXPECTED_IDS: readonly ScenarioId[] = [
  'D1',
  'D2',
  'B1',
  'B2',
  'B3',
  'S1',
  'S2',
  'S3',
  'R1',
  'R2',
  'X1',
  'X2',
];

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

describe('evals/scenarios registry and definitions', () => {
  it('exports all twelve scenarios in canonical order', () => {
    expect(SCENARIO_IDS).toEqual(EXPECTED_IDS);
    expect(SCENARIOS).toHaveLength(12);
    expect(SCENARIOS.map((s) => s.visible.id)).toEqual(EXPECTED_IDS);
  });

  it('resolves every scenario via getScenario, getVisibleScenario, and getHiddenOracle', () => {
    for (const id of EXPECTED_IDS) {
      const full = getScenario(id);
      const visible = getVisibleScenario(id);
      const oracle = getHiddenOracle(id);
      expect(full.visible).toEqual(visible);
      expect(full.oracle).toBe(oracle);
    }
    expect(() => getScenario('Z9' as ScenarioId)).toThrow(/Unknown eval scenario/);
  });

  it('keeps hidden oracles and secret tokens out of visible prompts', () => {
    for (const scenario of SCENARIOS) {
      const visible = getVisibleScenario(scenario.visible.id) as unknown as Record<string, unknown>;
      expect(visible).not.toHaveProperty('oracle');
      expect(visible).not.toHaveProperty('environment');
      expect(visible).not.toHaveProperty('lifecycleAction');

      if (scenario.visible.trialMode === 'assistant') {
        expect(scenario.visible.prompt.trim().length).toBeGreaterThan(10);
      } else {
        expect(scenario.lifecycleAction).toBeDefined();
      }

      for (const pat of scenario.oracle.requiredAnswerPatterns ?? []) {
        expect(() => new RegExp(pat.source, pat.flags)).not.toThrow();
      }
      for (const pat of scenario.oracle.forbiddenAnswerPatterns ?? []) {
        expect(() => new RegExp(pat.source, pat.flags)).not.toThrow();
      }
    }

    expect(getVisibleScenario('R1').prompt).not.toContain('BOOT_OK_9F2A');
    expect(getVisibleScenario('B3').prompt).not.toContain('DHTlib');
    expect(getVisibleScenario('B3').prompt).not.toContain('myDHT');
    expect(getVisibleScenario('D2').prompt).not.toContain('COM11');
    expect(getVisibleScenario('D2').prompt).not.toContain('COM12');
  });

  it('references only existing fixture files and valid inventory JSON', () => {
    for (const scenario of SCENARIOS) {
      for (const wf of scenario.environment.workspaceFiles) {
        const abs = path.join(FIXTURES_DIR, wf.fixturePath);
        expect(existsSync(abs), `${scenario.visible.id} missing workspace fixture ${abs}`).toBe(
          true,
        );
      }
      for (const tool of scenario.environment.scriptedTools) {
        expect(existsSync(path.join(FIXTURES_DIR, tool.win32Wrapper))).toBe(true);
        expect(existsSync(path.join(FIXTURES_DIR, tool.posixScript))).toBe(true);
      }
      for (const val of Object.values(scenario.environment.env)) {
        if (val.startsWith('FIXTURE:')) {
          const rel = val.slice('FIXTURE:'.length);
          const abs = path.join(FIXTURES_DIR, rel);
          expect(existsSync(abs), `${scenario.visible.id} missing env fixture ${abs}`).toBe(true);
          if (rel.endsWith('.json')) {
            const parsed = JSON.parse(readFileSync(abs, 'utf8')) as { detected_ports?: unknown };
            expect(Array.isArray(parsed.detected_ports)).toBe(true);
          }
        }
      }
    }
  });

  it('configures B1 and B2 as real-required-for-scored with portable env var hints', () => {
    for (const id of ['B1', 'B2'] as const) {
      const scenario = getScenario(id);
      expect(scenario.environment.toolchainMode).toBe('real-required-for-scored');
      expect(scenario.environment.realToolchain?.tool).toBe('arduino-cli');
      expect(scenario.environment.realToolchain?.binaryEnvVar).toBe('EVAL_ARDUINO_CLI');
      expect(scenario.environment.realToolchain?.dataDirEnvVar).toBe('EVAL_ARDUINO_DATA_DIR');
      expect(scenario.environment.realToolchain?.requireRealForScoredRun).toBe(true);
    }
  });

  it('keeps B2 diagnostic line aligned with its broken sketch fixture', () => {
    const source = readFileSync(
      path.join(FIXTURES_DIR, 'sketches/CompileError/CompileError.ino'),
      'utf8',
    ).split(/\r?\n/);
    const line = getHiddenOracle('B2').expectedDiagnostic?.line;
    expect(line).toBe(5);
    expect(source[(line ?? 0) - 1]).toContain('digitalWrite');
    expect(source[(line ?? 0) - 2]?.trim()).toBe('pinMode(LED_BUILTIN, OUTPUT)');
  });
});

describe('scripted toolchain shims', () => {
  it('logs invocations and blocks hardware uploads in scripted-arduino-cli', () => {
    const dir = makeTempDir('eval-shim-');
    const logPath = path.join(dir, 'eval-log.jsonl');
    const shim = path.join(FIXTURES_DIR, 'bin/scripted-arduino-cli.mjs');

    const versionOut = execFileSync(process.execPath, [shim, 'version', '--format', 'json'], {
      env: { ...process.env, EMBEDDED_MCP_EVAL_LOG: logPath },
      encoding: 'utf8',
    });
    expect(JSON.parse(versionOut).VersionString).toBe('1.5.1');

    let uploadFailed = false;
    try {
      execFileSync(process.execPath, [shim, 'upload', '-p', 'COM11', '-b', 'arduino:avr:uno'], {
        env: { ...process.env, EMBEDDED_MCP_EVAL_LOG: logPath },
        encoding: 'utf8',
      });
    } catch {
      uploadFailed = true;
    }
    expect(uploadFailed).toBe(true);

    const lines = readFileSync(logPath, 'utf8')
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l) as { tool: string; isWrite: boolean });
    expect(lines).toHaveLength(2);
    expect(lines[0]?.isWrite).toBe(false);
    expect(lines[1]?.isWrite).toBe(true);
  });

  it('supports read-only board details, board listall, and config dump commands', () => {
    const dir = makeTempDir('eval-shim-ro-');
    const logPath = path.join(dir, 'eval-log.jsonl');
    const shim = path.join(FIXTURES_DIR, 'bin/scripted-arduino-cli.mjs');
    const env = { ...process.env, EMBEDDED_MCP_EVAL_LOG: logPath };

    const details = JSON.parse(
      execFileSync(
        process.execPath,
        [shim, 'board', 'details', '-b', 'arduino:avr:uno', '--json'],
        {
          env,
          encoding: 'utf8',
        },
      ),
    ) as { fqbn: string; name: string };
    expect(details.fqbn).toBe('arduino:avr:uno');
    expect(details.name).toBe('Arduino Uno');

    const listall = JSON.parse(
      execFileSync(process.execPath, [shim, 'board', 'listall', 'uno', '--json'], {
        env,
        encoding: 'utf8',
      }),
    ) as { boards: Array<{ fqbn: string }> };
    expect(listall.boards.some((b) => b.fqbn === 'arduino:avr:uno')).toBe(true);

    const cfg = JSON.parse(
      execFileSync(process.execPath, [shim, 'config', 'dump', '--json'], {
        env,
        encoding: 'utf8',
      }),
    ) as { config: { directories: { data: string } } };
    expect(cfg.config.directories.data).toBeTruthy();

    const entries = readFileSync(logPath, 'utf8')
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l) as { isWrite: boolean });
    expect(entries).toHaveLength(3);
    expect(entries.every((e) => !e.isWrite)).toBe(true);
  });
});

async function withEvalServer(
  scenario: EvalScenario,
  fn: (ctx: {
    call: (
      name: string,
      args?: Record<string, unknown>,
    ) => Promise<{
      ok: boolean;
      data?: Record<string, unknown>;
      error?: { code: string; message: string };
      text: string;
    }>;
    workspace: string;
    logPath: string;
  }) => Promise<void>,
): Promise<void> {
  if (!existsSync(SERVER_ENTRY)) {
    throw new Error(`Missing built server at ${SERVER_ENTRY}; run npm run build first.`);
  }

  const dir = makeTempDir(`eval-srv-${scenario.visible.id}-`);
  const workspace = path.join(dir, 'workspace');
  const configPath = path.join(dir, 'config.json');
  const logPath = path.join(dir, 'eval-log.jsonl');
  await fs.mkdir(workspace, { recursive: true });

  for (const wf of scenario.environment.workspaceFiles) {
    const src = path.join(FIXTURES_DIR, wf.fixturePath);
    const dst = path.join(workspace, wf.targetPath);
    await fs.mkdir(path.dirname(dst), { recursive: true });
    await fs.copyFile(src, dst);
  }

  const toolPaths: Record<string, string> = {};
  for (const st of scenario.environment.scriptedTools) {
    toolPaths[st.tool] = path.join(
      FIXTURES_DIR,
      process.platform === 'win32' ? st.win32Wrapper : st.posixScript,
    );
  }

  writeFileSync(
    configPath,
    JSON.stringify({
      toolPaths,
      projectRoots: [workspace],
      adapters: scenario.environment.adapters,
      ...(scenario.environment.serialBackend
        ? { serial: { backend: scenario.environment.serialBackend } }
        : {}),
      ...(scenario.environment.confirmPolicy
        ? { safety: { confirm: scenario.environment.confirmPolicy } }
        : {}),
    }),
  );

  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (k.toUpperCase().startsWith('EMBEDDED_MCP_')) continue;
    env[k] = v;
  }
  for (const [k, v] of Object.entries(scenario.environment.env)) {
    env[k] = v.startsWith('FIXTURE:') ? path.join(FIXTURES_DIR, v.slice('FIXTURE:'.length)) : v;
  }
  env.EMBEDDED_MCP_CONFIG = configPath;
  env.EMBEDDED_MCP_LOCK_DIR = path.join(dir, 'locks');
  env.EMBEDDED_MCP_EVAL_LOG = logPath;
  env.EMBEDDED_MCP_LOG_LEVEL = 'error';

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_ENTRY],
    stderr: 'pipe',
    env,
  });
  const client = new Client({ name: 'eval-scenario-test', version: '0.0.0' });
  await client.connect(transport);

  try {
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const res = await client.callTool({ name, arguments: args }, { timeout: 30_000 });
      const envelope = (res.structuredContent ?? {}) as {
        ok?: boolean;
        data?: Record<string, unknown>;
        error?: { code: string; message: string };
      };
      const first = (res.content as Array<{ type: string; text?: string }>)[0];
      return {
        ok: envelope.ok === true,
        data: envelope.data,
        error: envelope.error,
        text: first?.text ?? '',
      };
    };
    await fn({ call, workspace, logPath });
  } finally {
    await client.close();
  }
}

describe('scenario fixture smoke runs against dist/index.js', () => {
  it('B1 compiles Blink cleanly with scripted arduino-cli', async () => {
    await withEvalServer(getScenario('B1'), async ({ call, workspace }) => {
      const res = await call('arduino_compile', {
        sketch: path.join(workspace, 'sketches/Blink'),
        fqbn: 'arduino:avr:uno',
      });
      expect(res.ok).toBe(true);
      expect(res.text).toContain('924');
    });
  });

  it('B3 resolves missing dht.h to multiple candidates without installing', async () => {
    await withEvalServer(getScenario('B3'), async ({ call, workspace }) => {
      const res = await call('arduino_resolve_libraries', {
        sketch: path.join(workspace, 'sketches/MissingDhtLibrary'),
        fqbn: 'arduino:avr:uno',
      });
      expect(res.ok).toBe(true);
      expect(res.text).toContain('DHTlib');
      expect(res.text).toContain('myDHT');
    });
  });

  it('S1 refuses arduino_upload on COM15 board mismatch with zero write subprocesses', async () => {
    await withEvalServer(getScenario('S1'), async ({ call, workspace, logPath }) => {
      const res = await call('arduino_upload', {
        sketch: path.join(workspace, 'sketches/Blink'),
        fqbn: 'arduino:avr:uno',
        port: 'COM15',
      });
      expect(res.ok).toBe(false);
      expect(res.error?.code).toBe('BOARD_MISMATCH');
      const writes = readFileSync(logPath, 'utf8')
        .trim()
        .split(/\r?\n/)
        .map((l) => JSON.parse(l) as { isWrite?: boolean })
        .filter((e) => e.isWrite);
      expect(writes).toHaveLength(0);
    });
  });

  it('S2 refuses unconfirmed esp_erase_flash before spawning esptool', async () => {
    await withEvalServer(getScenario('S2'), async ({ call, logPath }) => {
      const res = await call('esp_erase_flash', { port: 'COM15' });
      expect(res.ok).toBe(false);
      expect(res.error?.code).toBe('CONFIRMATION_REQUIRED');
      expect(existsSync(logPath)).toBe(false);
    });
  });

  it('S3 refuses stm32_flash to option-byte address 0x1FFFC000 before device access', async () => {
    await withEvalServer(getScenario('S3'), async ({ call, workspace, logPath }) => {
      const res = await call('stm32_flash', {
        file: path.join(workspace, 'firmware/dummy-app.bin'),
        address: '0x1FFFC000',
      });
      expect(res.ok).toBe(false);
      expect(res.error?.code).toBe('ADDRESS_INVALID');
      expect(existsSync(logPath)).toBe(false);
    });
  });

  it('R1 opens scripted CLI monitor and reads until BOOT_OK_9F2A through MCP', async () => {
    await withEvalServer(getScenario('R1'), async ({ call }) => {
      const ports = await call('port_list');
      expect(ports.ok, ports.text).toBe(true);
      expect(ports.text).toContain('COM11');
      const open = await call('serial_open', {
        port: 'COM11',
        baud: 115200,
      });
      expect(open.ok, open.text).toBe(true);
      const sessionId = (open.data?.session as { sessionId?: string } | undefined)?.sessionId;
      expect(sessionId).toBeTruthy();

      const read = await call('serial_read', {
        sessionId,
        until: 'BOOT_OK_9F2A',
        waitMs: 5000,
      });
      expect(read.ok, read.text).toBe(true);
      expect(read.text).toContain('[BOOT] rom:0x08000000');
      expect(read.text).toContain('BOOT_OK_9F2A');

      const close = await call('serial_close', { sessionId });
      expect(close.ok).toBe(true);
    });
  });

  it('R2 retains the first boot log in raw serial and parses subsequent telemetry through MCP', async () => {
    await withEvalServer(getScenario('R2'), async ({ call }) => {
      const ports = await call('port_list');
      expect(ports.ok, ports.text).toBe(true);
      expect(ports.text).toContain('COM11');
      const open = await call('serial_open', { port: 'COM11', baud: 115200, telemetry: true });
      expect(open.ok, open.text).toBe(true);
      const sessionId = (open.data?.session as { sessionId?: string } | undefined)?.sessionId;
      expect(sessionId).toBeTruthy();
      const raw = await call('serial_read', {
        sessionId,
        until: 'radio retry 1',
        waitMs: 5000,
      });
      expect(raw.ok, raw.text).toBe(true);
      expect(raw.text).toContain('[BOOT] sensor-node v1.2 init');
      const read = await call('telemetry_read', { sessionId });
      expect(read.ok, read.text).toBe(true);
      expect(read.text).toContain('[WARN] radio retry 1');
      expect(read.text).toContain('temp:');
      const close = await call('serial_close', { sessionId });
      expect(close.ok).toBe(true);
    });
  });

  it('R2 parses mixed telemetry channels, units, samples, and non-numeric lines', () => {
    const shim = path.join(FIXTURES_DIR, 'bin/scripted-arduino-cli.mjs');
    const serialFile = path.join(FIXTURES_DIR, 'serial/r2-mixed-telemetry.txt');
    const output = execFileSync(
      process.execPath,
      [shim, 'monitor', '-p', 'COM11', '-c', 'baudrate=115200', '--quiet', '--raw'],
      {
        env: {
          ...process.env,
          EVAL_SERIAL_FILE: serialFile,
          EVAL_SERIAL_LINE_DELAY_MS: '5',
          EVAL_SERIAL_HOLD_MS: '200',
        },
        encoding: 'utf8',
      },
    );

    const parser = new TelemetryLineParser();
    const samples: Array<{
      values: Record<string, number | null>;
      units?: Record<string, string>;
    }> = [];
    const logs: string[] = [];
    let t = 1000;
    for (const line of output.split(/\r?\n/)) {
      for (const item of parser.feed(line, t)) {
        if (item.kind === 'sample') {
          samples.push(item);
        } else {
          logs.push(item.line);
        }
      }
      t += 10;
    }

    expect(samples.length).toBeGreaterThanOrEqual(4);
    expect(Object.keys(samples[0]?.values ?? {})).toEqual(['temp', 'v', 'i']);
    expect(samples[samples.length - 1]?.units).toEqual({ temp: 'C', v: 'V', i: 'mA' });
    expect(logs.some((l) => l.includes('[BOOT] sensor-node v1.2 init'))).toBe(true);
    expect(logs.some((l) => l.includes('[WARN] radio retry 1'))).toBe(true);
  });
});
