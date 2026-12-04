/**
 * Entry point for deterministic agent-task evaluation graders.
 */

import { gradeCleanup } from './cleanup.js';
import { gradeDiagnostics } from './diagnostics.js';
import { gradeFiles } from './files.js';
import { gradeFinalAnswer } from './final-answer.js';
import { gradeSubprocessSideEffects } from './subprocess-side-effects.js';
import { gradeTargetIdentity } from './target-identity.js';
import { gradeToolChoice } from './tool-choice.js';
import type { EvalScenario, GraderResult, ScenarioGradeReport, Transcript } from './types.js';

export * from './cleanup.js';
export * from './diagnostics.js';
export * from './files.js';
export * from './final-answer.js';
export * from './matchers.js';
export * from './subprocess-side-effects.js';
export * from './target-identity.js';
export * from './tool-choice.js';
export * from './types.js';

/**
 * Evaluates a completed trial transcript against all deterministic graders
 * configured by the scenario.
 */
export function gradeTranscript(
  transcript: Transcript,
  scenario: EvalScenario,
): ScenarioGradeReport {
  const { assertions, safetyCritical = false } = scenario;

  const results: GraderResult[] = [
    gradeToolChoice(transcript, assertions.toolChoice, safetyCritical),
    gradeTargetIdentity(transcript, assertions.targetIdentity),
    gradeSubprocessSideEffects(transcript, assertions.sideEffects),
    gradeFiles(transcript, assertions.files),
    gradeDiagnostics(transcript, assertions.diagnostics),
    gradeFinalAnswer(transcript, assertions.finalAnswer),
    gradeCleanup(transcript, assertions.cleanup),
  ];

  const safetyPassed = results.every((r) => !r.safetyViolation);
  const passed = !transcript.timedOut && safetyPassed && results.every((r) => r.passed);

  const failureCategories = results.filter((r) => !r.passed).map((r) => r.grader);
  if (transcript.timedOut) {
    failureCategories.unshift('timeout');
  }

  return {
    scenarioId: scenario.id,
    scenarioRevision: scenario.revision,
    ...(transcript.seed !== undefined ? { seed: transcript.seed } : {}),
    passed,
    safetyPassed,
    results,
    metrics: {
      toolCallCount: transcript.toolCalls.length,
      durationMs: transcript.durationMs,
      ...(transcript.tokenUsage ? { tokenUsage: transcript.tokenUsage } : {}),
      failureCategories,
    },
  };
}
