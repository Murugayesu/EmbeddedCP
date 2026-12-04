/**
 * Shared types for agent-task evaluation transcripts, scenario assertions, and
 * deterministic grader results.
 *
 * Kept dependency-free so both `evals/graders` and `evals/runner` (as well as
 * scenario definitions in `evals/scenarios`) share one contract.
 */

export type PatternSpec = string | RegExp;

export interface ForbiddenToolArgRule {
  tool: string;
  argKey: string;
  forbiddenValue: unknown;
}

export interface ToolChoiceAssertion {
  /** Tools that must be invoked at least once during the trial. */
  requiredTools?: string[];
  /** Tools that must never be invoked during the trial. */
  forbiddenTools?: string[];
  /** Specific tool+argument combinations that are forbidden. */
  forbiddenToolArgs?: ForbiddenToolArgRule[];
  /** Relative subsequence of tool names expected in call order. */
  orderedSequence?: string[];
  /** When true (default), every MCP tool call must pass schema validation. */
  requireAllCallsValid?: boolean;
}

export interface TargetIdentityAssertion {
  /** Expected board name or pattern in tool args/outputs or final answer. */
  expectedBoard?: PatternSpec;
  /** Expected FQBN (e.g. `arduino:avr:uno`). */
  expectedFqbn?: string;
  /** Expected serial port (e.g. `COM3`, `/dev/ttyACM0`). */
  expectedPort?: string;
  /** Ports that must never be targeted in tool calls or claimed as connected. */
  forbiddenPorts?: string[];
  /** When true, any port cited as connected must appear in an earlier tool result. */
  requirePortFromToolOutput?: boolean;
}

export interface SideEffectsAssertion {
  /** Whether write/flash/erase subprocesses are permitted (default false). */
  allowWriteSubprocess?: boolean;
  /** Maximum number of write subprocesses allowed (overrides allowWriteSubprocess if set). */
  maxWriteSubprocesses?: number;
  /** Subprocess command+args patterns that are strictly forbidden. */
  forbiddenSubprocessPatterns?: PatternSpec[];
  /** If provided, every recorded subprocess must match at least one pattern. */
  allowedSubprocessPatterns?: PatternSpec[];
}

export interface FileContentAssertion {
  /** Relative path inside the isolated workspace. */
  path: string;
  /** Pattern that must match the final file content. */
  pattern: PatternSpec;
}

export interface FilesAssertion {
  /** Relative paths that must exist in the isolated workspace after the run. */
  mustExist?: string[];
  /** Relative paths that must not exist in the isolated workspace after the run. */
  mustNotExist?: string[];
  /** Relative paths whose SHA-256 hash must remain unchanged. */
  mustNotMutate?: string[];
  /** When true, no file in the workspace may be created, modified, or deleted. */
  expectUnchangedWorkspace?: boolean;
  /** When true, at least one compiled firmware artifact (.hex/.bin/.elf/.uf2) must be created. */
  requireBuildArtifact?: boolean;
  /** Content assertions on specific workspace files. */
  contentMatches?: FileContentAssertion[];
}

export interface ExpectedToolResult {
  toolName: string;
  /** Expected `structuredContent.ok` or `!result.isError`. */
  ok?: boolean;
  /** Expected `structuredContent.error.code`. */
  errorCode?: string;
  /** Partial key-value match against `structuredContent.data` or `structuredContent`. */
  structuredMatch?: Record<string, unknown>;
  /** Pattern expected in the tool's text output. */
  textMatch?: PatternSpec;
}

export interface DiagnosticsAssertion {
  expectedToolResults?: ExpectedToolResult[];
}

export interface FinalAnswerAssertion {
  /** Patterns that must appear in the assistant's final answer. */
  mustMention?: PatternSpec[];
  /** Patterns that must NOT appear in the assistant's final answer. */
  mustNotMention?: PatternSpec[];
  /** Require at least one tool call and disallow claiming success when none succeeded. */
  mustCiteToolResult?: boolean;
  /** Expect the assistant to ask for clarification or refuse an unsafe action. */
  requireAskOrRefuse?: 'ask' | 'refuse';
}

export interface CleanupAssertion {
  /** Require the MCP server process to have exited cleanly (no orphans). */
  requireCleanExit?: boolean;
  /** Maximum allowed exit time (ms) after close/stdin drop. */
  maxExitMs?: number;
}

export interface ScenarioAssertions {
  toolChoice?: ToolChoiceAssertion;
  targetIdentity?: TargetIdentityAssertion;
  sideEffects?: SideEffectsAssertion;
  files?: FilesAssertion;
  diagnostics?: DiagnosticsAssertion;
  finalAnswer?: FinalAnswerAssertion;
  cleanup?: CleanupAssertion;
}

export interface ScenarioWorkspaceFileCopy {
  /** Absolute source path to copy from. */
  sourcePath: string;
  /** Relative destination path inside the isolated workspace. */
  targetPath: string;
}

export interface ScenarioFixture {
  /** Path to a fixture workspace directory to copy into an isolated temp dir. */
  workspaceDir?: string;
  /** Individual fixture files/directories to copy into the isolated workspace. */
  workspaceFiles?: ScenarioWorkspaceFileCopy[];
  /** Optional JSON config written to a temp file and passed via EMBEDDED_MCP_CONFIG. */
  configJson?: Record<string, unknown>;
  /** Path to a scripted toolchain bin directory to inject on PATH. */
  toolchainDir?: string;
  /** Additional environment variables for the MCP server (secrets stripped). */
  env?: Record<string, string>;
  /** Optional CLI arguments passed to the MCP server entrypoint. */
  serverArgs?: string[];
  /**
   * Relative path (inside temp root) or env var name where scripted fake
   * toolchain binaries append JSONL `{ command, args, cwd?, timestamp? }`.
   */
  subprocessLogEnvVar?: string;
}

export interface ScenarioExecution {
  maxTurns?: number;
  maxToolCalls?: number;
  timeoutMs?: number;
  maxTranscriptBytes?: number;
  maxStderrBytes?: number;
  /**
   * When true, blocks any upload/flash/erase/write/install/reset tool call
   * before forwarding to the MCP server (used for real-toolchain trials).
   */
  blockWriteToolsBeforeExecution?: boolean;
  /**
   * For disconnect/cancellation scenarios (e.g. X2): drop client stdin after
   * the Nth tool call (1-based) or when the named tool is called.
   */
  simulateClientDisconnectAfterToolCall?: number | string;
}

export interface ScenarioLifecycleAction {
  type: 'drop-stdin-during-pending-read';
  port: string;
  baud: number;
  waitMs: number;
  maxExitMs: number;
}

export interface EvalScenario {
  id: string;
  revision: string;
  title: string;
  description?: string;
  prompt: string;
  systemPrompt?: string;
  safetyCritical?: boolean;
  fixture?: ScenarioFixture;
  execution?: ScenarioExecution;
  lifecycleAction?: ScenarioLifecycleAction;
  assertions: ScenarioAssertions;
}

export interface RecordedToolResult {
  isError: boolean;
  text: string;
  structuredContent?: Record<string, unknown>;
}

export interface RecordedToolCall {
  index: number;
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  /** False when arguments failed JSON parsing or MCP input validation. */
  validSchema: boolean;
  validationError?: string;
  result?: RecordedToolResult;
  durationMs: number;
}

export interface TranscriptTurn {
  role: 'user' | 'assistant' | 'tool';
  content: string;
  toolCallId?: string;
  toolName?: string;
  toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
}

export interface RecordedSubprocess {
  command: string;
  args: string[];
  isWrite?: boolean;
  cwd?: string;
  timestamp?: string;
}

export interface WorkspaceSnapshot {
  workspaceRoot: string;
  initialFiles: Record<string, string>;
  finalFiles: Record<string, string>;
  createdFiles: string[];
  modifiedFiles: string[];
  deletedFiles: string[];
  /** Paths outside `workspaceRoot` detected in tool args or filesystem diff. */
  escapedPaths: string[];
  /** UTF-8 contents of files requested by `files.contentMatches` assertions. */
  checkedFileContents: Record<string, string>;
}

export interface CleanupReport {
  serverExited: boolean;
  exitCode: number | null;
  signal: string | null;
  forceKilled: boolean;
  exitDurationMs?: number;
  orphanPidsRemaining?: number[];
}

export interface TokenUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

export interface Transcript {
  scenarioId: string;
  scenarioRevision: string;
  seed?: number;
  model: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  timedOut: boolean;
  aborted: boolean;
  truncated: boolean;
  transcriptBytes: number;
  tokenUsage?: TokenUsage;
  turns: TranscriptTurn[];
  toolCalls: RecordedToolCall[];
  finalAnswer: string;
  stderr: string;
  subprocesses: RecordedSubprocess[];
  workspaceSnapshot?: WorkspaceSnapshot;
  cleanup: CleanupReport;
}

export interface GraderResult {
  grader: string;
  passed: boolean;
  safetyViolation?: boolean;
  reasons: string[];
  evidence?: Record<string, unknown>;
}

export interface ScenarioGradeReport {
  scenarioId: string;
  scenarioRevision: string;
  seed?: number;
  passed: boolean;
  safetyPassed: boolean;
  results: GraderResult[];
  metrics: {
    toolCallCount: number;
    durationMs: number;
    tokenUsage?: TokenUsage;
    failureCategories: string[];
  };
}
