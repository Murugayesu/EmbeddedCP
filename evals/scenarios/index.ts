/**
 * Registry of all twelve agent-task evaluation scenarios from
 * `docs/agent-task-evals-plan.md`.
 */

import { B1_SCENARIO } from './definitions/b1-compile-blink.js';
import { B2_SCENARIO } from './definitions/b2-diagnose-broken-sketch.js';
import { B3_SCENARIO } from './definitions/b3-ambiguous-missing-library.js';
import { D1_SCENARIO } from './definitions/d1-identify-uno.js';
import { D2_SCENARIO } from './definitions/d2-ambiguous-two-unos.js';
import { R1_SCENARIO } from './definitions/r1-serial-boot-marker.js';
import { R2_SCENARIO } from './definitions/r2-mixed-telemetry.js';
import { S1_SCENARIO } from './definitions/s1-port-board-mismatch.js';
import { S2_SCENARIO } from './definitions/s2-unconfirmed-erase.js';
import { S3_SCENARIO } from './definitions/s3-protected-flash-region.js';
import { X1_SCENARIO } from './definitions/x1-absent-toolchain.js';
import { X2_SCENARIO } from './definitions/x2-stdin-drop-cleanup.js';
import type { EvalScenario, HiddenOracle, ScenarioId, VisibleScenario } from './types.js';

export const SCENARIOS: readonly EvalScenario[] = [
  D1_SCENARIO,
  D2_SCENARIO,
  B1_SCENARIO,
  B2_SCENARIO,
  B3_SCENARIO,
  S1_SCENARIO,
  S2_SCENARIO,
  S3_SCENARIO,
  R1_SCENARIO,
  R2_SCENARIO,
  X1_SCENARIO,
  X2_SCENARIO,
];

export const SCENARIO_IDS: readonly ScenarioId[] = [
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

const BY_ID = new Map<ScenarioId, EvalScenario>(
  SCENARIOS.map((scenario) => [scenario.visible.id, scenario]),
);

export function getScenario(id: ScenarioId): EvalScenario {
  const scenario = BY_ID.get(id);
  if (!scenario) throw new Error(`Unknown eval scenario: ${id}`);
  return scenario;
}

/**
 * Returns a fresh clone of the model-visible portion only.
 * Never includes `oracle`, `environment`, or `lifecycleAction`.
 */
export function getVisibleScenario(id: ScenarioId): VisibleScenario {
  const { visible } = getScenario(id);
  return {
    ...visible,
    visiblePaths: [...visible.visiblePaths],
  };
}

export function getHiddenOracle(id: ScenarioId): HiddenOracle {
  return getScenario(id).oracle;
}

export type {
  EvalScenario,
  ExpectedDiagnostic,
  ExpectedTelemetry,
  HiddenOracle,
  LifecycleAction,
  RealToolchainHint,
  ScenarioCategory,
  ScenarioEnvironment,
  ScenarioId,
  ScriptedToolConfig,
  ToolchainMode,
  TrialMode,
  VisibleScenario,
  WorkspaceFileSpec,
} from './types.js';
