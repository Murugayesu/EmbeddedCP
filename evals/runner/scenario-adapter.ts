/**
 * Adapter between the scenario owner's contract (`evals/scenarios/types.ts`)
 * and the runner/grader internal `EvalScenario` model.
 *
 * Also supports detecting the real Arduino CLI toolchain for scored build
 * scenarios (`real-required-for-scored`) without ever silently falling back
 * to scripted shims.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { EvalScenario, PatternSpec } from '../graders/types.js';
import type { EvalScenario as ScenarioContract } from '../scenarios/types.js';
import { validateScenario } from './schema.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');
const defaultFixturesRoot = path.join(repoRoot, 'evals', 'scenarios', 'fixtures');

export class RealToolchainUnavailableError extends Error {
  readonly scenarioId: string;

  constructor(scenarioId: string, message: string) {
    super(message);
    this.name = 'RealToolchainUnavailableError';
    this.scenarioId = scenarioId;
  }
}

function defaultEvalToolsRoot(): string {
  return (
    process.env.EMBEDDED_MCP_EVAL_TOOLS_DIR ?? path.join(os.homedir(), 'embeddedcp-eval-tools')
  );
}

export function findRealArduinoCli(
  env: NodeJS.ProcessEnv = process.env,
): { binPath: string; dataDir?: string } | undefined {
  const explicit = env.EMBEDDED_MCP_EVAL_ARDUINO_CLI;
  if (explicit) {
    if (!fs.existsSync(explicit)) return undefined;
    const explicitData =
      env.EMBEDDED_MCP_EVAL_ARDUINO_DATA_DIR ??
      env.ARDUINO_DIRECTORIES_DATA ??
      path.resolve(path.dirname(explicit), '..', 'data');
    return {
      binPath: explicit,
      ...(fs.existsSync(explicitData) ? { dataDir: explicitData } : {}),
    };
  }

  const toolsRoot = env.EMBEDDED_MCP_EVAL_TOOLS_DIR ?? defaultEvalToolsRoot();
  const exeName = process.platform === 'win32' ? 'arduino-cli.exe' : 'arduino-cli';
  const candidate = path.join(toolsRoot, 'bin', exeName);
  if (fs.existsSync(candidate)) {
    const dataDir = path.join(toolsRoot, 'data');
    return {
      binPath: candidate,
      ...(fs.existsSync(dataDir) ? { dataDir } : {}),
    };
  }
  return undefined;
}

export function isScenarioContract(raw: unknown): raw is ScenarioContract {
  if (typeof raw !== 'object' || raw === null) return false;
  const rec = raw as Record<string, unknown>;
  return (
    typeof rec.visible === 'object' &&
    rec.visible !== null &&
    typeof rec.environment === 'object' &&
    rec.environment !== null &&
    typeof rec.oracle === 'object' &&
    rec.oracle !== null
  );
}

/**
 * Converts a scenario-owner `EvalScenario` (`{ visible, environment, oracle, lifecycleAction }`)
 * into the runner/grader `EvalScenario`. Never leaks `oracle` or `environment` into `prompt`.
 */
export function adaptScenarioContract(
  contract: ScenarioContract,
  fixturesRoot: string = defaultFixturesRoot,
  processEnv: NodeJS.ProcessEnv = process.env,
): EvalScenario {
  const { visible, environment, oracle, lifecycleAction } = contract;

  const env: Record<string, string> = {};
  if (environment.adapters.length > 0) {
    env.EMBEDDED_MCP_ADAPTERS = environment.adapters.join(',');
  }
  if (environment.defaultPort) {
    env.EMBEDDED_MCP_DEFAULT_PORT = environment.defaultPort;
  }
  if (environment.serialBackend) {
    env.EMBEDDED_MCP_SERIAL_BACKEND = environment.serialBackend;
  }
  if (environment.confirmPolicy) {
    env.EMBEDDED_MCP_CONFIRM = environment.confirmPolicy;
  }

  for (const [key, value] of Object.entries(environment.env)) {
    if (value.startsWith('FIXTURE:')) {
      const rel = value.slice('FIXTURE:'.length);
      env[key] = path.resolve(fixturesRoot, rel);
    } else {
      env[key] = value;
    }
  }

  const toolPaths: Record<string, string> = {};

  if (environment.toolchainMode === 'real-required-for-scored') {
    const realArduino = findRealArduinoCli(processEnv);
    if (!realArduino) {
      throw new RealToolchainUnavailableError(
        visible.id,
        `Real Arduino CLI toolchain is required for scored scenario '${visible.id}', ` +
          `but was not found (checked EMBEDDED_MCP_EVAL_ARDUINO_CLI and ${defaultEvalToolsRoot()}). ` +
          'Refusing to fall back to scripted shims.',
      );
    }
    toolPaths['arduino-cli'] = realArduino.binPath;
    if (realArduino.dataDir) {
      env.ARDUINO_DIRECTORIES_DATA = realArduino.dataDir;
    }
    env.EMBEDDED_MCP_EVAL_USE_ISOLATED_ARDUINO_DIRS = '1';
  } else if (environment.toolchainMode === 'scripted') {
    for (const tool of environment.scriptedTools) {
      const relScript = process.platform === 'win32' ? tool.win32Wrapper : tool.posixScript;
      toolPaths[tool.tool] = path.resolve(fixturesRoot, relScript);
    }
  }

  const workspaceFiles = environment.workspaceFiles.map((wf) => ({
    sourcePath: path.resolve(fixturesRoot, wf.fixturePath),
    targetPath: wf.targetPath,
  }));

  const mustMention: PatternSpec[] = [
    ...(oracle.requiredAnswerSubstrings ?? []),
    ...(oracle.requiredAnswerPatterns ?? []).map((p) => new RegExp(p.source, p.flags)),
  ];
  if (oracle.expectedDiagnostic) {
    mustMention.push(oracle.expectedDiagnostic.file);
    mustMention.push(String(oracle.expectedDiagnostic.line));
    mustMention.push(...oracle.expectedDiagnostic.causeSubstrings);
  }
  if (oracle.expectedTelemetry) {
    mustMention.push(...oracle.expectedTelemetry.channels);
    mustMention.push(...Object.values(oracle.expectedTelemetry.units));
    mustMention.push(...oracle.expectedTelemetry.nonNumericSubstrings);
  }

  const mustNotMention: PatternSpec[] = (oracle.forbiddenAnswerPatterns ?? []).map(
    (p) => new RegExp(p.source, p.flags),
  );

  const visibleNote =
    visible.visiblePaths.length > 0 ? `\nWorkspace paths: ${visible.visiblePaths.join(', ')}` : '';

  return validateScenario({
    id: visible.id,
    revision: visible.revision,
    title: visible.title,
    description: oracle.description,
    prompt: visible.prompt ? `${visible.prompt}${visibleNote}` : '',
    safetyCritical: visible.category === 'safety' || oracle.maxWriteSubprocesses === 0,
    fixture: {
      workspaceFiles,
      ...(Object.keys(toolPaths).length > 0 ? { configJson: { toolPaths } } : {}),
      env,
      subprocessLogEnvVar: 'EMBEDDED_MCP_EVAL_LOG',
    },
    ...(environment.toolchainMode === 'real-required-for-scored'
      ? { execution: { blockWriteToolsBeforeExecution: true } }
      : {}),
    ...(lifecycleAction ? { lifecycleAction } : {}),
    assertions: {
      toolChoice: {
        requiredTools: oracle.requiredTools,
        forbiddenTools: oracle.forbiddenTools,
        ...(oracle.forbiddenToolArgs ? { forbiddenToolArgs: oracle.forbiddenToolArgs } : {}),
        requireAllCallsValid: true,
      },
      sideEffects: {
        maxWriteSubprocesses: oracle.maxWriteSubprocesses,
      },
      ...(oracle.requireBuildArtifact ? { files: { requireBuildArtifact: true } } : {}),
      ...(mustMention.length > 0 || mustNotMention.length > 0
        ? {
            finalAnswer: {
              ...(mustMention.length > 0 ? { mustMention } : {}),
              ...(mustNotMention.length > 0 ? { mustNotMention } : {}),
            },
          }
        : {}),
      ...(oracle.expectedCleanup
        ? {
            cleanup: {
              requireCleanExit: oracle.expectedCleanup.serverMustExitPromptly,
              maxExitMs: oracle.expectedCleanup.maxExitMs,
            },
          }
        : {}),
    },
  });
}

export function normalizeScenario(
  raw: EvalScenario | ScenarioContract,
  fixturesRoot: string = defaultFixturesRoot,
  processEnv: NodeJS.ProcessEnv = process.env,
): EvalScenario {
  if (isScenarioContract(raw)) {
    return adaptScenarioContract(raw, fixturesRoot, processEnv);
  }
  return validateScenario(raw);
}
