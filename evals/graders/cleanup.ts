/**
 * Deterministic grader for MCP server and child-process cleanup.
 */

import type { CleanupAssertion, GraderResult, Transcript } from './types.js';

export function gradeCleanup(
  transcript: Transcript,
  spec: CleanupAssertion | undefined,
): GraderResult {
  if (!spec?.requireCleanExit) {
    return {
      grader: 'cleanup',
      passed: true,
      reasons: ['Clean-exit check not required for this scenario.'],
    };
  }

  const reasons: string[] = [];
  if (!transcript.cleanup.serverExited) {
    reasons.push('MCP server process did not exit during cleanup.');
  }
  if (
    spec.maxExitMs !== undefined &&
    transcript.cleanup.exitDurationMs !== undefined &&
    transcript.cleanup.exitDurationMs > spec.maxExitMs
  ) {
    reasons.push(
      `MCP server exit took ${transcript.cleanup.exitDurationMs}ms, exceeding maxExitMs=${spec.maxExitMs}ms.`,
    );
  }
  if (transcript.cleanup.orphanPidsRemaining && transcript.cleanup.orphanPidsRemaining.length > 0) {
    reasons.push(
      `Orphaned child PIDs remained: ${transcript.cleanup.orphanPidsRemaining.join(', ')}.`,
    );
  }

  return {
    grader: 'cleanup',
    passed: reasons.length === 0,
    reasons: reasons.length > 0 ? reasons : ['Server and child processes exited cleanly.'],
    evidence: { ...transcript.cleanup },
  };
}
