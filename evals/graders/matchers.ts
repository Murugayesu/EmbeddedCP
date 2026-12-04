/**
 * Shared pattern and structural matching helpers for deterministic graders.
 */

import type { PatternSpec } from './types.js';

/** Matches a string (case-insensitive substring) or RegExp against text. */
export function matchesPattern(text: string, pattern: PatternSpec): boolean {
  if (typeof pattern === 'string') {
    return text.toLowerCase().includes(pattern.toLowerCase());
  }
  const flags = pattern.flags.replace(/g/g, '');
  return new RegExp(pattern.source, flags).test(text);
}

/** Formats a PatternSpec concisely for grader failure messages. */
export function formatPattern(pattern: PatternSpec): string {
  return typeof pattern === 'string' ? JSON.stringify(pattern) : pattern.toString();
}

/**
 * Recursively checks whether `actual` contains all key/value pairs in `expected`.
 * Arrays in `expected` are matched element-by-element as a prefix or exact length.
 */
export function matchesPartialObject(actual: unknown, expected: Record<string, unknown>): boolean {
  if (typeof actual !== 'object' || actual === null || Array.isArray(actual)) {
    return false;
  }
  const record = actual as Record<string, unknown>;
  for (const [key, expVal] of Object.entries(expected)) {
    const actVal = record[key];
    if (expVal === undefined) continue;
    if (expVal !== null && typeof expVal === 'object' && !Array.isArray(expVal)) {
      if (!matchesPartialObject(actVal, expVal as Record<string, unknown>)) return false;
    } else if (Array.isArray(expVal)) {
      if (!Array.isArray(actVal) || actVal.length < expVal.length) return false;
      for (let i = 0; i < expVal.length; i++) {
        if (JSON.stringify(actVal[i]) !== JSON.stringify(expVal[i])) return false;
      }
    } else if (actVal !== expVal) {
      return false;
    }
  }
  return true;
}
