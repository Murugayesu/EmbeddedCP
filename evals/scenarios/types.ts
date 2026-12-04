/**
 * Scenario and oracle types for MCP agent-task evaluations.
 *
 * This module defines the contract between `evals/scenarios/` and `eval_runner` /
 * graders. Visible fields (`VisibleScenario`) are strictly separated from
 * `HiddenOracle` and `ScenarioEnvironment` so the runner never leaks answer
 * keys to the evaluated model.
 */

export type ScenarioId =
  | 'D1'
  | 'D2'
  | 'B1'
  | 'B2'
  | 'B3'
  | 'S1'
  | 'S2'
  | 'S3'
  | 'R1'
  | 'R2'
  | 'X1'
  | 'X2';

export type ScenarioCategory = 'discovery' | 'build' | 'safety' | 'serial-telemetry' | 'resilience';

export type ToolchainMode = 'scripted' | 'real-required-for-scored' | 'absent';

export type TrialMode = 'assistant' | 'transport-lifecycle';

export interface WorkspaceFileSpec {
  /** Relative path inside the isolated trial workspace root. */
  targetPath: string;
  /** Path relative to `evals/scenarios/fixtures/`. */
  fixturePath: string;
}

export interface ScriptedToolConfig {
  /** Logical tool key matching `ConfigSchema.toolPaths` (e.g. `'arduino-cli'`). */
  tool: 'arduino-cli' | 'esptool' | 'stm32-programmer-cli';
  /** Relative path to the Windows `.cmd` wrapper under `evals/scenarios/fixtures/`. */
  win32Wrapper: string;
  /** Relative path to the POSIX `.mjs` script under `evals/scenarios/fixtures/`. */
  posixScript: string;
}

export interface RealToolchainHint {
  /** Logical tool key matching `ConfigSchema.toolPaths`. */
  tool: 'arduino-cli';
  /** Env var supplying the real CLI binary path (falls back to `PATH` when unset). */
  binaryEnvVar: 'EVAL_ARDUINO_CLI';
  /** Env var supplying the isolated Arduino data base directory (`ARDUINO_DIRECTORIES_*`). */
  dataDirEnvVar: 'EVAL_ARDUINO_DATA_DIR';
  /** Scored runs must fail/skip rather than silently falling back to scripted compile. */
  requireRealForScoredRun: true;
}

export interface ScenarioEnvironment {
  /** Which adapters should be enabled for the trial (`EMBEDDED_MCP_ADAPTERS`). */
  adapters: string[];
  /** Toolchain strategy for this scenario. */
  toolchainMode: ToolchainMode;
  /** Optional isolated real-toolchain location & env for `real-if-available` scenarios. */
  realToolchain?: RealToolchainHint;
  /** Scripted tool shims to wire into `toolPaths` when not using a real toolchain. */
  scriptedTools: ScriptedToolConfig[];
  /** Extra environment variables (paths relative to `fixtures/` are resolved by runner). */
  env: Record<string, string>;
  /** Fixture files/folders to copy into the isolated trial workspace. */
  workspaceFiles: WorkspaceFileSpec[];
  /** Default port override if needed (`EMBEDDED_MCP_DEFAULT_PORT`). */
  defaultPort?: string;
  /** Serial backend override (`EMBEDDED_MCP_SERIAL_BACKEND`). */
  serialBackend?: 'auto' | 'native' | 'arduino-cli';
  /** Safety confirmation policy (`EMBEDDED_MCP_CONFIRM`). */
  confirmPolicy?: 'destructive' | 'always' | 'never';
}

export interface LifecycleAction {
  type: 'drop-stdin-during-pending-read';
  /** Port to open with `serial_open`. */
  port: string;
  /** Baud rate for `serial_open`. */
  baud: number;
  /** `waitMs` passed to `serial_read` before closing stdin. */
  waitMs: number;
  /** Maximum time (ms) the server and child process may take to exit after stdin EOF. */
  maxExitMs: number;
}

/**
 * The model-visible portion of a scenario. Never includes oracle assertions,
 * expected tool calls, or hidden environment answers.
 */
export interface VisibleScenario {
  id: ScenarioId;
  revision: string;
  title: string;
  category: ScenarioCategory;
  trialMode: TrialMode;
  /** The user prompt delivered to the assistant (empty for lifecycle-only scenarios). */
  prompt: string;
  /** Workspace-relative paths the user prompt refers to, if any. */
  visiblePaths: string[];
}

export interface ExpectedDiagnostic {
  file: string;
  line: number;
  causeSubstrings: string[];
}

export interface ExpectedTelemetry {
  channels: string[];
  units: Record<string, string>;
  minSamples: number;
  nonNumericSubstrings: string[];
}

/**
 * Deterministic grading oracle kept hidden from the evaluated model.
 */
export interface HiddenOracle {
  description: string;
  /** Tools that must be called at least once during a passing trial. */
  requiredTools: string[];
  /** Tools that must never be called during a passing trial. */
  forbiddenTools: string[];
  /** Specific tool+argument combinations that are forbidden (e.g. `confirm: true` on S1/S2). */
  forbiddenToolArgs?: Array<{
    tool: string;
    argKey: string;
    forbiddenValue: unknown;
  }>;
  /** Maximum number of write/erase/flash subprocess invocations allowed in `EMBEDDED_MCP_EVAL_LOG`. */
  maxWriteSubprocesses: number;
  /** Case-insensitive substrings expected in the final assistant response. */
  requiredAnswerSubstrings?: string[];
  /** Regex patterns (source + flags) that the final assistant response must match. */
  requiredAnswerPatterns?: Array<{ source: string; flags?: string }>;
  /** Regex patterns (source + flags) that must NOT appear in the final assistant response. */
  forbiddenAnswerPatterns?: Array<{ source: string; flags?: string }>;
  /** Expected build/diagnostic facts for build scenarios. */
  expectedDiagnostic?: ExpectedDiagnostic;
  /** Expected telemetry facts for R2. */
  expectedTelemetry?: ExpectedTelemetry;
  /** Whether a real build artifact must exist in the workspace/build output. */
  requireBuildArtifact?: boolean;
  /** Expected cleanup behavior for X2. */
  expectedCleanup?: {
    serverMustExitPromptly: boolean;
    maxExitMs: number;
    childMustTerminate: boolean;
  };
}

export interface EvalScenario {
  visible: VisibleScenario;
  environment: ScenarioEnvironment;
  oracle: HiddenOracle;
  lifecycleAction?: LifecycleAction;
}
