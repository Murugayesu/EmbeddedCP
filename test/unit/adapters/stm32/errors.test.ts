import { describe, expect, it } from 'vitest';
import type { FailureContext } from '../../../../src/adapters/stm32/errors.js';
import { classifyFailure, failureError } from '../../../../src/adapters/stm32/errors.js';
import { cliFixture } from './helpers.js';

function ctx(stdout: string, extra: Partial<FailureContext> = {}): FailureContext {
  return {
    operation: 'flash',
    stdout,
    stderr: '',
    exitCode: 1,
    args: ['-c', 'port=SWD'],
    ...extra,
  };
}

describe('classifyFailure', () => {
  it('recognises the real 2.22.0 no-probe message', () => {
    expect(classifyFailure(cliFixture('connect-no-probe.stdout.txt'))).toEqual({
      kind: 'no-probe',
      line: 'Error: No debug probe detected.',
    });
  });

  it.each([
    ['connect-no-target.synthetic.txt', 'no-target'],
    ['connect-usb-comm-error.synthetic.txt', 'probe-busy'],
    ['connect-old-firmware.synthetic.txt', 'old-firmware'],
    ['flash-verify-failed.synthetic.txt', 'verify-failed'],
  ])('classifies %s as %s', (file, kind) => {
    expect(classifyFailure(cliFixture(file)).kind).toBe(kind);
  });

  it('falls back to the first Error line for an unknown failure', () => {
    expect(classifyFailure('Error: something new\nError: second')).toEqual({
      kind: 'unknown',
      line: 'Error: something new',
    });
  });
});

describe('failureError', () => {
  it('maps no probe to PROBE_NOT_FOUND with steps for both a Nucleo and a Blue Pill', () => {
    const err = failureError({ kind: 'no-probe' }, ctx(''));
    expect(err.code).toBe('PROBE_NOT_FOUND');
    const text = (err.remediation ?? []).join('\n');
    expect(text).toContain('Nucleo');
    expect(text).toContain('Blue Pill');
    expect(text).toContain('STSW-LINK009');
  });

  it('says the board is unpowered when the probe measured no target voltage', () => {
    const err = failureError({ kind: 'no-target' }, ctx('', { voltage: 0 }));
    expect(err.code).toBe('TARGET_NOT_FOUND');
    expect(err.hint).toContain('not powered');
    expect(err.remediation?.join('\n')).toContain('underReset');
    expect(err.remediation?.join('\n')).toContain('BOOT0');
  });

  it('does not suggest connect-under-reset again when that is what just failed', () => {
    const err = failureError({ kind: 'no-target' }, ctx('', { connectMode: 'underReset' }));
    expect(err.remediation?.join('\n')).not.toContain('retry with connectMode: "underReset"');
  });

  it('names the running programs that may hold the probe', () => {
    const err = failureError(
      { kind: 'probe-busy', line: 'Error: ST-LINK error (DEV_USB_COMM_ERR)' },
      ctx('', { holders: ['ST-LINK GDB server (an STM32CubeIDE debug session)'] }),
    );
    expect(err.code).toBe('PORT_BUSY_EXTERNAL');
    expect(err.hint).toContain('ST-LINK GDB server');
    expect(err.details?.holders).toEqual(['ST-LINK GDB server (an STM32CubeIDE debug session)']);
    expect(err.retryable).toBe(true);
  });

  it('points old firmware at the upgrade tool found beside the CLI', () => {
    const err = failureError(
      { kind: 'old-firmware' },
      ctx('', { upgradeTool: 'C:\\ST\\Drivers\\FirmwareUpgrade\\STLinkUpgrade.jar' }),
    );
    expect(err.code).toBe('VERSION_MISMATCH');
    expect(err.remediation?.[0]).toContain('STLinkUpgrade.jar');
  });

  it('explains that leaving RDP level 1 erases the chip, and offers no command that does it', () => {
    const err = failureError({ kind: 'read-protected' }, ctx(''));
    expect(err.code).toBe('READ_PROTECTED');
    expect(err.hint).toContain('mass erase');
    expect(err.remediation?.join('\n')).not.toMatch(/-rdu|-ob\s+RDP/);
  });

  it('keeps the CLI output as the stderr tail and the argv in details', () => {
    const err = failureError({ kind: 'unknown', line: 'Error: x' }, ctx('banner\nError: x'));
    expect(err.code).toBe('TOOL_FAILED');
    expect(err.stderrTail).toContain('Error: x');
    expect(err.details?.args).toEqual(['-c', 'port=SWD']);
  });
});
