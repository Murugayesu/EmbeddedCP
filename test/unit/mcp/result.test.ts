import { describe, expect, it } from 'vitest';
import { capText, errorResult, okResult } from '../../../src/mcp/result.js';

const LIMIT = 1000;
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8');

describe('MCP result budget', () => {
  it('keeps the omission marker inside the text limit', () => {
    const capped = capText(`START${'x'.repeat(5000)}END`, 100);
    expect(capped.truncated).toBe(true);
    expect(capped.text.length).toBeLessThanOrEqual(100);
    expect(capped.text).toContain('START');
    expect(capped.text).toContain('END');
    expect(capped.text).toContain('characters omitted');
  });

  it('keeps small structured data intact', () => {
    const result = okResult('ready', { port: 'COM5' }, { maxChars: LIMIT });
    expect(result.structuredContent).toEqual({ ok: true, data: { port: 'COM5' } });
    expect(bytes(result)).toBeLessThanOrEqual(LIMIT);
  });

  it('caps the complete UTF-8 wire result when structured data is large', () => {
    const result = okResult(
      'START and END',
      { samples: ['🌡️'.repeat(20_000)] },
      { maxChars: LIMIT },
    );
    expect(bytes(result)).toBeLessThanOrEqual(LIMIT);
    expect(result.structuredContent).toMatchObject({ ok: true, truncated: true });
    expect(result.structuredContent).not.toHaveProperty('data');
    expect(result.structuredContent).toHaveProperty('warnings', [
      'Structured data was omitted because it exceeded the result limit.',
    ]);
    expect(result.content[0]).toMatchObject({
      type: 'text',
      text: expect.stringContaining('START and END'),
    });
  });

  it('keeps structured data when only the summary needs truncation', () => {
    const result = okResult(`START${'x'.repeat(10_000)}END`, { value: 7 }, { maxChars: LIMIT });
    expect(bytes(result)).toBeLessThanOrEqual(LIMIT);
    expect(result.structuredContent).toMatchObject({
      ok: true,
      data: { value: 7 },
      truncated: true,
    });
    expect(result.content[0]).toMatchObject({
      type: 'text',
      text: expect.stringContaining('START'),
    });
    expect(result.content[0]).toMatchObject({
      type: 'text',
      text: expect.stringContaining('END'),
    });
  });

  it('counts UTF-8 and JSON escaping in the complete result', () => {
    const result = okResult('🌡️\\"'.repeat(1000), { value: 7 }, { maxChars: LIMIT });
    expect(bytes(result)).toBeLessThanOrEqual(LIMIT);
    expect(result.structuredContent).toMatchObject({
      ok: true,
      data: { value: 7 },
      truncated: true,
    });
  });

  it('caps large error messages, details and stderr while retaining the code', () => {
    const result = errorResult(
      {
        code: 'TOOL_FAILED',
        message: `failed ${'x'.repeat(10_000)}`,
        hint: 'check the connection',
        remediation: ['try again'],
        stderrTail: 'error '.repeat(10_000),
        details: { output: 'z'.repeat(50_000) },
        retryable: true,
      },
      LIMIT,
    );
    expect(bytes(result)).toBeLessThanOrEqual(LIMIT);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      ok: false,
      truncated: true,
      error: { code: 'TOOL_FAILED' },
    });
    expect(result.structuredContent).not.toHaveProperty('error.details');
  });

  it('matches exact UTF-8 wire bytes when summary.length > maxChars with escaping and emoji', () => {
    const summary = `HEAD-${'🌡️\\"\n\t'.repeat(400)}-TAIL`;
    expect(summary.length).toBeGreaterThan(LIMIT);
    const result = okResult(summary, { value: 42 }, { maxChars: LIMIT });
    const actualBytes = bytes(result);
    expect(actualBytes).toBeLessThanOrEqual(LIMIT);
    expect(result.structuredContent).toEqual({
      ok: true,
      data: { value: 42 },
      truncated: true,
    });
    expect(result.content[0]).toMatchObject({
      type: 'text',
      text: expect.stringContaining('HEAD-'),
    });
    expect(result.content[0]).toMatchObject({
      type: 'text',
      text: expect.stringContaining('-TAIL'),
    });
    // Verify binary search did not leave large unused budget when more text could fit.
    expect(actualBytes).toBeGreaterThan(LIMIT - 40);
  });

  it('caps 1 MiB okResult data payloads within the wire limit', () => {
    const oneMib = 1024 * 1024;
    const result = okResult(
      'START and END',
      { blob: 'a'.repeat(oneMib), items: Array.from({ length: 1000 }, (_, i) => `item-${i}`) },
      { maxChars: LIMIT },
    );
    expect(bytes(result)).toBeLessThanOrEqual(LIMIT);
    expect(result.structuredContent).toMatchObject({
      ok: true,
      truncated: true,
      warnings: ['Structured data was omitted because it exceeded the result limit.'],
    });
    expect(result.structuredContent).not.toHaveProperty('data');
  });

  it('falls back conservatively when data has a toJSON hook', () => {
    const data = {
      big: 'x'.repeat(2000),
      toJSON: () => ({ small: true }),
    };
    const result = okResult('ok', data, { maxChars: LIMIT });
    expect(bytes(result)).toBeLessThanOrEqual(LIMIT);
    expect(result.structuredContent).toEqual({
      ok: true,
      data,
    });
  });

  it('caps 1 MiB errorResult payloads within the wire limit', () => {
    const oneMib = 1024 * 1024;
    const result = errorResult(
      {
        code: 'TIMEOUT',
        message: `timeout ${'m'.repeat(oneMib / 2)}`,
        hint: `hint ${'h'.repeat(1024)}`,
        remediation: ['check cable', 'reset board'],
        stderrTail: 'stderr '.repeat(Math.ceil(oneMib / 14)),
        retryable: true,
      },
      LIMIT,
    );
    expect(bytes(result)).toBeLessThanOrEqual(LIMIT);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      ok: false,
      truncated: true,
      error: { code: 'TIMEOUT' },
    });
  });
});
