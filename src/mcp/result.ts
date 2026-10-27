/**
 * The shape every tool returns.
 *
 * Each result carries two renderings of the same facts: `structuredContent` for
 * the model to compute over, and a short text block for it to quote to a human.
 * They are never the same JSON twice, because a duplicated payload doubles the
 * token cost of every call for no added information.
 */

import type { CallToolResult } from '@modelcontextprotocol/server';
import type { StructuredError } from '../core/errors.js';

export interface ToolOk<T> {
  ok: true;
  data: T;
  warnings?: string[];
  truncated?: boolean;
  /** Points at a full log when the inline output was capped. */
  logResource?: string;
}

export interface ToolFail {
  ok: false;
  error: StructuredError;
}

export type ToolPayload<T> = ToolOk<T> | ToolFail;

/**
 * Alias for the SDK's result type.
 *
 * Aliased rather than restated so a protocol revision that adds a field cannot
 * silently diverge from what this server actually emits.
 */
export type CallToolResultShape = CallToolResult;

/**
 * Caps a text block, keeping the start and the end.
 *
 * The end of a build log holds the error; the start holds the command that
 * produced it. Dropping either makes the result much less useful, so the middle
 * goes instead.
 */
export function capText(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  const head = Math.floor(maxChars * 0.3);
  const tail = maxChars - head;
  const omitted = text.length - maxChars;
  return {
    text: `${text.slice(0, head)}\n... [${omitted} characters omitted] ...\n${text.slice(text.length - tail)}`,
    truncated: true,
  };
}

export function okResult<T>(
  summary: string,
  data: T,
  options: { warnings?: string[]; maxChars: number; logResource?: string },
): CallToolResultShape {
  const payload: ToolOk<T> = { ok: true, data };
  if (options.warnings && options.warnings.length > 0) payload.warnings = options.warnings;
  if (options.logResource) payload.logResource = options.logResource;

  const capped = capText(summary, options.maxChars);
  if (capped.truncated) payload.truncated = true;

  return {
    content: [{ type: 'text', text: capped.text }],
    structuredContent: payload as unknown as Record<string, unknown>,
  };
}

export function errorResult(error: StructuredError, maxChars: number): CallToolResultShape {
  const lines = [`${error.code}: ${error.message}`];
  if (error.hint) lines.push(error.hint);
  for (const step of error.remediation ?? []) lines.push(`- ${step}`);
  if (error.stderrTail) lines.push('', 'Tool output:', error.stderrTail);

  const capped = capText(lines.join('\n'), maxChars);
  const payload: ToolFail = { ok: false, error };
  return {
    content: [{ type: 'text', text: capped.text }],
    structuredContent: payload as unknown as Record<string, unknown>,
    isError: true,
  };
}
