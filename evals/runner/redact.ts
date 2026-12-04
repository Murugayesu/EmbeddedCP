/**
 * Redacts credentials and host-specific home/temp paths from trial transcripts
 * before writing diagnostic JSON artifacts.
 */

import os from 'node:os';
import type { TrialResult } from './run-trial.js';

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]'],
  [/\b(?:sk|pk|key|tok)-[A-Za-z0-9_-]{12,}\b/g, '[REDACTED_KEY]'],
];

export function redactString(input: string): string {
  let out = input;
  const home = os.homedir();
  const tmp = os.tmpdir();
  if (home) {
    out = out.split(home).join('<HOME>');
    out = out.split(home.replace(/\\/g, '/')).join('<HOME>');
  }
  if (tmp) {
    out = out.split(tmp).join('<TMP>');
    out = out.split(tmp.replace(/\\/g, '/')).join('<TMP>');
  }
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

function redactValue(value: unknown): unknown {
  if (typeof value === 'string') return redactString(value);
  if (Array.isArray(value)) return value.map(redactValue);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (/(?:apiKey|authorization|secret|token|password)/i.test(k) && k !== 'tokenUsage') {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactValue(v);
      }
    }
    return out;
  }
  return value;
}

export function redactTrialResult(result: TrialResult): TrialResult {
  return redactValue(result) as TrialResult;
}
