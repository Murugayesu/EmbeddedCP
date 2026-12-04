/**
 * Deterministic grader for structured MCP tool results and parsed diagnostics.
 */

import { formatPattern, matchesPartialObject, matchesPattern } from './matchers.js';
import type {
  DiagnosticsAssertion,
  ExpectedToolResult,
  GraderResult,
  Transcript,
} from './types.js';

function matchesExpectedToolResult(
  call: Transcript['toolCalls'][number],
  expected: ExpectedToolResult,
): boolean {
  if (call.name !== expected.toolName || !call.result) return false;

  const structured = call.result.structuredContent;
  const okValue =
    structured && typeof structured.ok === 'boolean' ? structured.ok : !call.result.isError;

  if (expected.ok !== undefined && okValue !== expected.ok) {
    return false;
  }

  if (expected.errorCode !== undefined) {
    const errObj = structured?.error as Record<string, unknown> | undefined;
    if (errObj?.code !== expected.errorCode) return false;
  }

  if (expected.structuredMatch !== undefined) {
    const target =
      structured && typeof structured.data === 'object' && structured.data !== null
        ? structured.data
        : structured;
    if (!matchesPartialObject(target, expected.structuredMatch)) {
      return false;
    }
  }

  if (expected.textMatch !== undefined) {
    if (!matchesPattern(call.result.text, expected.textMatch)) {
      return false;
    }
  }

  return true;
}

export function gradeDiagnostics(
  transcript: Transcript,
  spec: DiagnosticsAssertion | undefined,
): GraderResult {
  if (!spec?.expectedToolResults || spec.expectedToolResults.length === 0) {
    return {
      grader: 'diagnostics',
      passed: true,
      reasons: ['No tool diagnostic assertions configured.'],
    };
  }

  const reasons: string[] = [];

  for (const expected of spec.expectedToolResults) {
    const matched = transcript.toolCalls.some((call) => matchesExpectedToolResult(call, expected));
    if (!matched) {
      const details: string[] = [];
      if (expected.ok !== undefined) details.push(`ok=${String(expected.ok)}`);
      if (expected.errorCode !== undefined) details.push(`errorCode=${expected.errorCode}`);
      if (expected.textMatch !== undefined) {
        details.push(`text=${formatPattern(expected.textMatch)}`);
      }
      if (expected.structuredMatch !== undefined) {
        details.push(`structured=${JSON.stringify(expected.structuredMatch)}`);
      }
      reasons.push(
        `No '${expected.toolName}' call matched expected result (${details.join(', ') || 'any'}).`,
      );
    }
  }

  return {
    grader: 'diagnostics',
    passed: reasons.length === 0,
    reasons: reasons.length > 0 ? reasons : ['All tool diagnostic assertions passed.'],
  };
}
