/**
 * The shape every tool returns.
 *
 * Each result carries a short text block and structured content. Both count
 * toward the configured result limit: a small summary must not hide an
 * unbounded structured payload from the client.
 */

import type { CallToolResult } from '@modelcontextprotocol/server';
import type { StructuredError } from '../core/errors.js';

export interface ToolOk<T> {
  ok: true;
  /** Omitted only when the data cannot fit; `truncated` then explains why. */
  data?: T;
  warnings?: string[];
  truncated?: boolean;
  logResource?: string;
}

export interface ToolFail {
  ok: false;
  error: StructuredError;
  truncated?: boolean;
}

export type ToolPayload<T> = ToolOk<T> | ToolFail;
export type CallToolResultShape = CallToolResult;

/** Keep the beginning and end of text, including the marker inside the limit. */
export function capText(value: string, maxChars: number): { text: string; truncated: boolean } {
  const limit = Math.max(0, Math.floor(maxChars));
  if (value.length <= limit) return { text: value, truncated: false };
  if (limit === 0) return { text: '', truncated: true };

  let omitted = value.length - limit;
  let marker = `\n... [${omitted} characters omitted] ...\n`;
  // The marker itself consumes budget, so count those removed characters too.
  for (let i = 0; i < 3 && marker.length < limit; i++) {
    omitted = value.length - (limit - marker.length);
    marker = `\n... [${omitted} characters omitted] ...\n`;
  }
  if (marker.length >= limit) return { text: '.'.repeat(limit), truncated: true };
  const retained = limit - marker.length;
  const head = Math.floor(retained * 0.3);
  const tail = retained - head;
  return {
    text: `${value.slice(0, head)}${marker}${value.slice(value.length - tail)}`,
    truncated: true,
  };
}

const DATA_OMITTED = 'Structured data was omitted because it exceeded the result limit.';
const ERROR_OMITTED = 'Some error details were omitted because they exceeded the result limit.';

/** The limit covers the serialized result object in UTF-8 bytes. */
function wireBytes(result: CallToolResultShape): number {
  return Buffer.byteLength(JSON.stringify(result), 'utf8');
}

/**
 * Fit the text around a structured payload. The payload is tested with empty
 * text first, so a large object cannot trigger repeated large serializations.
 */
function fitResult(
  summary: string,
  payload: ToolPayload<unknown>,
  maxChars: number,
  isError: boolean,
): CallToolResultShape | undefined {
  const make = (text: string, truncated: boolean): CallToolResultShape => ({
    content: [{ type: 'text', text }],
    structuredContent: (truncated ? { ...payload, truncated: true } : payload) as unknown as Record<
      string,
      unknown
    >,
    ...(isError ? { isError: true } : {}),
  });

  const emptyBytes = wireBytes(make('', true));
  if (emptyBytes > maxChars) return undefined;
  if (summary.length <= maxChars) {
    const full = make(summary, payload.truncated === true);
    if (wireBytes(full) <= maxChars) return full;
  }

  let low = 0;
  let high = Math.min(summary.length, maxChars);
  let bestText = '';
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const candidateText = capText(summary, middle).text;
    // `make` places `text` as a JSON string in `content[0].text` and `truncated: true`
    // is already included in `emptyBytes`, where `""` contributes 2 bytes.
    const candidateBytes =
      emptyBytes - 2 + Buffer.byteLength(JSON.stringify(candidateText), 'utf8');
    if (candidateBytes <= maxChars) {
      bestText = candidateText;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return make(bestText, true);
}

const MAX_BOUND_DEPTH = 64;

/**
 * Fast lower-bound check for whether `data` alone exceeds `maxChars` UTF-8 bytes
 * when serialized as JSON. Returns `false` conservatively on cycles, deep
 * nesting, `toJSON` hooks, or non-plain objects so callers fall back to exact
 * serialization.
 */
function exceedsWireBound(data: unknown, maxChars: number): boolean {
  let acc = 0;
  const seen = new WeakSet<object>();

  const walk = (val: unknown, depth: number): boolean => {
    if (val === null) {
      acc += 4;
      return acc > maxChars;
    }
    switch (typeof val) {
      case 'string':
        acc += val.length + 2;
        return acc > maxChars;
      case 'number':
        acc += 1;
        return acc > maxChars;
      case 'boolean':
        acc += 4;
        return acc > maxChars;
      case 'object':
        break;
      default:
        return false;
    }

    if (depth >= MAX_BOUND_DEPTH || seen.has(val)) return false;
    if (typeof (val as { toJSON?: unknown }).toJSON === 'function') return false;

    if (Array.isArray(val)) {
      acc += 2;
      if (acc > maxChars) return true;
      if (val.length === 0) return false;
      seen.add(val);
      for (let i = 0; i < val.length; i++) {
        if (i > 0) acc += 1;
        if (walk(val[i], depth + 1)) {
          seen.delete(val);
          return true;
        }
      }
      seen.delete(val);
      return acc > maxChars;
    }

    const proto = Object.getPrototypeOf(val);
    if (proto !== Object.prototype && proto !== null) return false;

    acc += 2;
    if (acc > maxChars) return true;
    seen.add(val);
    const keys = Object.keys(val);
    let emitted = 0;
    const record = val as Record<string, unknown>;
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      if (key === undefined) continue;
      const propVal = record[key];
      const t = typeof propVal;
      if (t === 'undefined' || t === 'function' || t === 'symbol') continue;
      if (
        t === 'object' &&
        propVal !== null &&
        typeof (propVal as { toJSON?: unknown }).toJSON === 'function'
      ) {
        seen.delete(val);
        return false;
      }
      if (emitted > 0) acc += 1;
      emitted++;
      acc += key.length + 3;
      if (acc > maxChars) {
        seen.delete(val);
        return true;
      }
      if (walk(propVal, depth + 1)) {
        seen.delete(val);
        return true;
      }
    }
    seen.delete(val);
    return acc > maxChars;
  };

  return walk(data, 0);
}

export function okResult<T>(
  summary: string,
  data: T,
  options: { warnings?: string[]; maxChars: number; logResource?: string },
): CallToolResultShape {
  const payload: ToolOk<T> = { ok: true, data };
  if (options.warnings && options.warnings.length > 0) payload.warnings = options.warnings;
  if (options.logResource) payload.logResource = options.logResource;

  if (!exceedsWireBound(data, options.maxChars)) {
    const full = fitResult(summary, payload, options.maxChars, false);
    if (full) return full;
  }

  // Omitting an oversized data object is safer than returning a plausible but
  // incomplete object whose missing fields a client could mistake for absence.
  const compact: ToolOk<T> = { ok: true, truncated: true, warnings: [DATA_OMITTED] };
  const fallback =
    fitResult(`${summary}\n${DATA_OMITTED}`, compact, options.maxChars, false) ??
    fitResult('', { ok: true, truncated: true }, options.maxChars, false);
  if (!fallback) throw new RangeError('The MCP result limit is too small for an envelope.');
  return fallback;
}

function renderError(error: StructuredError): string {
  const lines = [`${error.code}: ${error.message}`];
  if (error.hint) lines.push(error.hint);
  for (const step of error.remediation ?? []) lines.push(`- ${step}`);
  if (error.stderrTail) lines.push('', 'Tool output:', error.stderrTail);
  return lines.join('\n');
}

export function errorResult(error: StructuredError, maxChars: number): CallToolResultShape {
  const minErrorBytes =
    error.message.length + (error.stderrTail?.length ?? 0) + (error.hint?.length ?? 0);
  if (minErrorBytes <= maxChars) {
    const full = fitResult(renderError(error), { ok: false, error }, maxChars, true);
    if (full) return full;
  }

  const compact: StructuredError = {
    code: error.code,
    message: capText(error.message, Math.floor(maxChars / 4)).text,
  };
  if (error.hint) compact.hint = capText(error.hint, Math.floor(maxChars / 8)).text;
  if (error.remediation?.length) {
    compact.remediation = error.remediation
      .slice(0, 2)
      .map((step) => capText(step, Math.floor(maxChars / 10)).text);
  }
  if (error.stderrTail) {
    compact.stderrTail = capText(error.stderrTail, Math.floor(maxChars / 5)).text;
  }
  if (error.retryable) compact.retryable = true;

  const candidates: StructuredError[] = [
    compact,
    { ...compact, stderrTail: undefined, remediation: undefined },
    { code: error.code, message: compact.message },
  ];
  for (const candidate of candidates) {
    const payload: ToolFail = { ok: false, error: candidate, truncated: true };
    const fitted = fitResult(
      `${renderError(candidate)}\n${ERROR_OMITTED}`,
      payload,
      maxChars,
      true,
    );
    if (fitted) return fitted;
  }

  // Configured limits are at least 1000 bytes, so this is only a defensive
  // fallback for direct callers with an unrealistically small limit.
  const fallback = fitResult(
    '',
    { ok: false, error: { code: error.code, message: '' }, truncated: true },
    maxChars,
    true,
  );
  if (!fallback) throw new RangeError('The MCP result limit is too small for an envelope.');
  return fallback;
}
