/**
 * Diagnostic parsing, driven entirely by recorded arduino-cli 1.5.1 output.
 *
 * The three shapes that matter are all represented: a structured diagnostic, a
 * link failure that produces no structured diagnostic at all, and a size
 * overflow that also nulls out the section sizes.
 */

import { describe, expect, it } from 'vitest';
import type { CompileEnvelope } from '../../../../src/adapters/arduino/cli.js';
import {
  COMPILE_CODES,
  missingHeaders,
  parseCompileEnvelope,
} from '../../../../src/adapters/arduino/parse.js';
import type { RawCompileResult } from '../../../../src/adapters/arduino/wire.js';
import { fixture } from './helpers.js';

function envelopeFrom(name: string, exitCode: number): CompileEnvelope {
  const stdout = fixture(name);
  return {
    argv: ['compile'],
    raw: JSON.parse(stdout) as RawCompileResult,
    run: {
      code: exitCode,
      signal: null,
      stdout,
      stderr: '',
      truncated: false,
      durationMs: 1,
      timedOut: false,
      cancelled: false,
      command: 'arduino-cli',
      args: ['compile'],
      display: 'arduino-cli compile',
    },
  };
}

describe('a successful build', () => {
  const outcome = parseCompileEnvelope(envelopeFrom('compile-blink-ok.json', 0));

  it('reports success with no diagnostics', () => {
    expect(outcome.success).toBe(true);
    expect(outcome.diagnostics).toEqual([]);
    expect(outcome.remediation).toEqual([]);
  });

  it('reads the section sizes from the structured field', () => {
    expect(outcome.sections).toEqual([
      { name: 'text', size: 924, maxSize: 32256, percentUsed: 3 },
      { name: 'data', size: 9, maxSize: 2048, percentUsed: 0 },
    ]);
  });

  it('reports the build path so artefacts can be found', () => {
    expect(outcome.buildPath).toBe('<BUILD>/build/blink');
  });
});

describe('a syntax error', () => {
  const outcome = parseCompileEnvelope(envelopeFrom('compile-syntax-error.json', 1));

  it('maps the structured diagnostic to file, line and column', () => {
    expect(outcome.success).toBe(false);
    expect(outcome.diagnostics).toHaveLength(1);
    const [diagnostic] = outcome.diagnostics;
    expect(diagnostic?.severity).toBe('error');
    expect(diagnostic?.file).toBe(
      '<HOME>/Desktop/Projects/Embedded MCP/fixtures/sketches/CompileError/CompileError.ino',
    );
    expect(diagnostic?.line).toBe(7);
    expect(diagnostic?.column).toBe(3);
  });

  it('keeps only the message, not the echoed source line and caret', () => {
    expect(outcome.diagnostics[0]?.message).toBe("expected ';' before 'digitalWrite'");
  });

  it('carries the enclosing function as context', () => {
    expect(outcome.diagnostics[0]?.context).toEqual([
      {
        file: '<HOME>/Desktop/Projects/Embedded MCP/fixtures/sketches/CompileError/CompileError.ino',
        message: "In function 'void setup()':",
      },
    ]);
  });

  it('does not duplicate the diagnostic that compiler_err also contains', () => {
    expect(outcome.diagnostics.filter((d) => d.line === 7)).toHaveLength(1);
  });
});

describe('a missing header', () => {
  const outcome = parseCompileEnvelope(envelopeFrom('compile-missing-library.json', 1));

  it('recognises it as a missing library and points at the search tool', () => {
    const [diagnostic] = outcome.diagnostics;
    expect(diagnostic?.code).toBe(COMPILE_CODES.missingLibrary);
    expect(diagnostic?.line).toBe(5);
    expect(diagnostic?.column).toBe(10);
    expect(outcome.remediation.join('\n')).toContain('arduino_lib_search');
    expect(outcome.remediation.join('\n')).toContain('Servo.h');
  });

  it('treats gcc FATAL as an error, not a note', () => {
    expect(outcome.diagnostics[0]?.severity).toBe('error');
  });
});

describe('a missing platform', () => {
  const outcome = parseCompileEnvelope(envelopeFrom('compile-missing-platform.json', 1));

  it('names the platform and suggests installing the core', () => {
    expect(outcome.diagnostics).toHaveLength(1);
    expect(outcome.diagnostics[0]?.code).toBe(COMPILE_CODES.missingPlatform);
    expect(outcome.diagnostics[0]?.message).toContain('esp8266:esp8266');
    expect(outcome.remediation.join('\n')).toContain('arduino_install_core');
    expect(outcome.remediation.join('\n')).toContain('esp8266:esp8266');
  });

  it('produces no sections, because nothing was compiled', () => {
    expect(outcome.sections).toEqual([]);
  });
});

describe('a link error', () => {
  const outcome = parseCompileEnvelope(envelopeFrom('compile-link-error.json', 1));

  it('falls back to compiler_err when there is no structured diagnostic', () => {
    const undefinedReference = outcome.diagnostics.find((d) =>
      d.message.includes('undefined reference'),
    );
    expect(undefinedReference?.file).toBe('<SKETCHDIR>/LinkError/LinkError.ino');
    expect(undefinedReference?.line).toBe(2);
    expect(undefinedReference?.column).toBeUndefined();
    expect(undefinedReference?.code).toBe(COMPILE_CODES.linkFailed);
  });

  it('also captures the fileless collect2 line', () => {
    const collect2 = outcome.diagnostics.find((d) => d.message.startsWith('collect2:'));
    expect(collect2?.code).toBe(COMPILE_CODES.linkFailed);
    expect(collect2?.file).toBeUndefined();
  });

  it('ignores the object-file "In function" banner', () => {
    expect(outcome.diagnostics.some((d) => d.message.includes('In function'))).toBe(false);
  });
});

describe('a sketch that does not fit', () => {
  const outcome = parseCompileEnvelope(envelopeFrom('compile-size-overflow.json', 1));

  it('reports the size against the maximum even though the structured field is null', () => {
    expect(outcome.sections).toEqual([
      { name: 'text', size: 35896, maxSize: 32256, percentUsed: 111 },
      { name: 'data', size: 9, maxSize: 2048, percentUsed: 0 },
    ]);
  });

  it('recognises the overflow and quotes both numbers', () => {
    const overflow = outcome.diagnostics.find((d) => d.code === COMPILE_CODES.sizeOverflow);
    expect(overflow?.message).toContain('35896');
    expect(overflow?.message).toContain('32256');
    expect(outcome.remediation.join('\n')).toContain('more flash');
  });

  it('does not mistake the help URL in compiler_err for a file and line', () => {
    expect(outcome.diagnostics.some((d) => d.file?.includes('http'))).toBe(false);
  });
});

describe('an envelope the CLI never produced', () => {
  it('reports the failure rather than an empty diagnostic list', () => {
    const outcome = parseCompileEnvelope({
      argv: ['compile'],
      raw: { success: false, error: 'Error during build: something unrecognised' },
      run: {
        code: 1,
        signal: null,
        stdout: '',
        stderr: '',
        truncated: false,
        durationMs: 1,
        timedOut: false,
        cancelled: false,
        command: 'arduino-cli',
        args: [],
        display: 'arduino-cli',
      },
    });
    expect(outcome.diagnostics).toEqual([{ severity: 'error', message: 'something unrecognised' }]);
  });
});

describe('missing headers', () => {
  const diagnostics = (severity: string, message: string) =>
    parseCompileEnvelope({
      raw: {
        success: false,
        compiler_err: '',
        builder_result: { diagnostics: [{ severity, message }] },
      },
      run: { code: 1, stderr: '' },
    } as unknown as Parameters<typeof parseCompileEnvelope>[0]).diagnostics;

  it('recognises one only when gcc gave up, which a sketch cannot fake', () => {
    const real = diagnostics('FATAL', 'Servo.h: No such file or directory');
    expect(missingHeaders(real)).toEqual(['Servo.h']);
    const forged = diagnostics('ERROR', 'Evil.h: No such file or directory');
    expect(missingHeaders(forged)).toEqual([]);
  });

  it('reads a header with letters outside ASCII', () => {
    const found = diagnostics('FATAL', 'Größe.h: No such file or directory');
    expect(missingHeaders(found)).toEqual(['Größe.h']);
  });

  it('reports each header once', () => {
    const twice = [
      ...diagnostics('FATAL', 'Servo.h: No such file or directory'),
      ...diagnostics('FATAL', 'Servo.h: No such file or directory'),
    ];
    expect(missingHeaders(twice)).toEqual(['Servo.h']);
  });
});
