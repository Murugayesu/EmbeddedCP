/**
 * CLI entrypoint for running MCP agent-task evaluation suites.
 *
 * Example:
 *   npm run eval -- --scenarios evals/scenarios --base-url http://localhost:11434/v1 --model qwen2.5-coder
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { EvalScenario } from '../graders/types.js';
import type { EvalScenario as ScenarioContract } from '../scenarios/types.js';
import { AgyModelClient } from './agy-model-client.js';
import { OpenAICompatibleModelClient } from './model-client.js';
import { redactTrialResult } from './redact.js';
import { runSuite } from './run-suite.js';
import { normalizeScenario } from './scenario-adapter.js';

interface CliArgs {
  provider: 'openai' | 'agy';
  scenariosPath: string;
  scenarioIds?: Set<string>;
  baseUrl: string;
  model: string;
  apiKey?: string;
  trials: number;
  timeoutMs?: number;
  serverEntry?: string;
  outPath?: string;
  transcriptsDir?: string;
}

function parseArgs(argv: string[]): CliArgs {
  let provider: 'openai' | 'agy' = 'openai';
  let scenariosPath = 'evals/scenarios';
  let baseUrl = process.env.EVAL_MODEL_BASE_URL ?? 'http://127.0.0.1:11434/v1';
  let model = process.env.EVAL_MODEL ?? '';
  const apiKey = process.env.EVAL_MODEL_API_KEY ?? process.env.OPENAI_API_KEY;
  let trials = 1;
  let timeoutMs: number | undefined;
  let serverEntry: string | undefined;
  let outPath: string | undefined;
  let transcriptsDir: string | undefined;
  const ids: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === '--scenarios' && next) {
      scenariosPath = next;
      i++;
    } else if (arg === '--provider' && next) {
      if (next !== 'openai' && next !== 'agy') throw new Error(`Unknown provider: ${next}`);
      provider = next;
      i++;
    } else if (arg === '--scenario' && next) {
      ids.push(next);
      i++;
    } else if (arg === '--base-url' && next) {
      baseUrl = next;
      i++;
    } else if (arg === '--model' && next) {
      model = next;
      i++;
    } else if (arg === '--trials' && next) {
      trials = Number.parseInt(next, 10) || 1;
      i++;
    } else if (arg === '--timeout-ms' && next) {
      timeoutMs = Number.parseInt(next, 10);
      i++;
    } else if (arg === '--server-entry' && next) {
      serverEntry = next;
      i++;
    } else if (arg === '--out' && next) {
      outPath = next;
      i++;
    } else if (arg === '--transcripts-dir' && next) {
      transcriptsDir = next;
      i++;
    }
  }

  if (!model && provider === 'openai') {
    throw new Error('Model is required. Pass --model <id> or set EVAL_MODEL.');
  }

  return {
    provider,
    scenariosPath,
    ...(ids.length > 0 ? { scenarioIds: new Set(ids) } : {}),
    baseUrl,
    model,
    ...(apiKey ? { apiKey } : {}),
    trials,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(serverEntry ? { serverEntry } : {}),
    ...(outPath ? { outPath } : {}),
    ...(transcriptsDir ? { transcriptsDir } : {}),
  };
}

async function loadScenarios(targetPath: string): Promise<EvalScenario[]> {
  const resolved = path.resolve(targetPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Scenarios path not found: ${resolved}`);
  }

  const stat = fs.statSync(resolved);
  const indexTs = path.join(resolved, 'index.ts');
  const files = stat.isDirectory()
    ? fs.existsSync(indexTs)
      ? [indexTs]
      : fs
          .readdirSync(resolved)
          .filter((f) => /\.(json|ts|mts|js|mjs)$/.test(f) && f !== 'types.ts')
          .sort()
          .map((f) => path.join(resolved, f))
    : [resolved];

  const loaded: EvalScenario[] = [];
  for (const file of files) {
    if (file.endsWith('.json')) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
      const items = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of items) {
        loaded.push(normalizeScenario(item as EvalScenario | ScenarioContract));
      }
    } else {
      const mod = (await import(pathToFileURL(file).href)) as {
        default?: unknown;
        scenarios?: unknown;
        SCENARIOS?: unknown;
      };
      const raw = mod.SCENARIOS ?? mod.scenarios ?? mod.default;
      const items = Array.isArray(raw) ? raw : [raw];
      for (const item of items) {
        loaded.push(normalizeScenario(item as EvalScenario | ScenarioContract));
      }
    }
  }
  return loaded;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  let scenarios = await loadScenarios(args.scenariosPath);
  if (args.scenarioIds) {
    scenarios = scenarios.filter((s) => args.scenarioIds?.has(s.id));
  }
  if (scenarios.length === 0) {
    throw new Error('No matching scenarios found to run.');
  }

  const modelClient =
    args.provider === 'agy'
      ? new AgyModelClient(args.model || 'gemini-4-hydrogen-medium')
      : new OpenAICompatibleModelClient({
          baseUrl: args.baseUrl,
          apiKey: args.apiKey,
          model: args.model,
          temperature: 0,
        });

  const output = await runSuite(scenarios, {
    modelClient,
    trialsPerScenario: args.trials,
    ...(args.timeoutMs !== undefined ? { defaultTimeoutMs: args.timeoutMs } : {}),
    ...(args.serverEntry ? { serverEntry: args.serverEntry } : {}),
  });

  const json = JSON.stringify(output.summary, null, 2);
  if (args.outPath) {
    fs.mkdirSync(path.dirname(path.resolve(args.outPath)), { recursive: true });
    fs.writeFileSync(args.outPath, `${json}\n`, 'utf8');
  }
  if (args.transcriptsDir) {
    const dir = path.resolve(args.transcriptsDir);
    fs.mkdirSync(dir, { recursive: true });
    for (const trial of output.trials) {
      const seedTag = trial.transcript.seed ?? 'noseed';
      const file = path.join(dir, `${trial.transcript.scenarioId}-seed-${seedTag}.json`);
      fs.writeFileSync(file, `${JSON.stringify(redactTrialResult(trial), null, 2)}\n`, 'utf8');
    }
  }
  process.stdout.write(`${json}\n`);

  if (!output.summary.thresholdsPassed) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
