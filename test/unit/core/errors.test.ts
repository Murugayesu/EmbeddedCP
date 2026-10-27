import { describe, expect, it } from 'vitest';
import { asEmbeddedError, EmbeddedError, isEmbeddedError } from '../../../src/core/errors.js';

describe('EmbeddedError', () => {
  it('carries remediation into the structured form', () => {
    const err = new EmbeddedError('PORT_BUSY', 'The port is in use.', {
      hint: 'Another program has it open.',
      remediation: ['Close the serial monitor.', 'Unplug and replug the board.'],
    });
    const s = err.toStructured();
    expect(s.code).toBe('PORT_BUSY');
    expect(s.remediation).toHaveLength(2);
    expect(s.hint).toBe('Another program has it open.');
  });

  it('omits empty fields rather than emitting nulls', () => {
    const s = new EmbeddedError('INTERNAL', 'boom').toStructured();
    expect(Object.keys(s).sort()).toEqual(['code', 'message']);
  });

  it('truncates a long stderr tail, keeping the end where the error is', () => {
    const err = new EmbeddedError('TOOL_FAILED', 'failed', { stderrTail: 'x'.repeat(10_000) });
    expect(err.stderrTail?.length).toBeLessThan(2200);
    expect(err.stderrTail?.startsWith('...')).toBe(true);
  });

  it('drops a stderr tail that is only whitespace', () => {
    expect(
      new EmbeddedError('TOOL_FAILED', 'f', { stderrTail: '  \n ' }).stderrTail,
    ).toBeUndefined();
  });

  it('renders a display string a person can act on', () => {
    const text = new EmbeddedError('TOOLCHAIN_NOT_FOUND', 'arduino-cli was not found.', {
      remediation: ['Install it with: brew install arduino-cli'],
    }).toDisplayString();
    expect(text).toContain('TOOLCHAIN_NOT_FOUND');
    expect(text).toContain('- Install it with: brew install arduino-cli');
  });
});

describe('asEmbeddedError', () => {
  it('passes an EmbeddedError through unchanged', () => {
    const original = new EmbeddedError('TIMEOUT', 'too slow');
    expect(asEmbeddedError(original)).toBe(original);
  });

  it('wraps an unknown throw as INTERNAL and keeps the cause', () => {
    const cause = new TypeError('undefined is not a function');
    const wrapped = asEmbeddedError(cause);
    expect(wrapped.code).toBe('INTERNAL');
    expect(wrapped.cause).toBe(cause);
  });

  it('handles a thrown non-Error', () => {
    expect(asEmbeddedError('just a string').code).toBe('INTERNAL');
  });
});

describe('isEmbeddedError', () => {
  it('narrows on the code when one is given', () => {
    const err = new EmbeddedError('PORT_BUSY', 'busy');
    expect(isEmbeddedError(err, 'PORT_BUSY')).toBe(true);
    expect(isEmbeddedError(err, 'TIMEOUT')).toBe(false);
    expect(isEmbeddedError(new Error('plain'))).toBe(false);
  });
});
