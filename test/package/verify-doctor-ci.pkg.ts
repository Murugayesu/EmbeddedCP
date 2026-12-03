import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const { validateDoctor } = (await import(
  pathToFileURL(path.join(repoRoot, 'scripts/verify-doctor-ci.mjs')).href
)) as {
  validateDoctor: (
    report: unknown,
    exitCode: number | null,
    options?: { requireArduino?: boolean },
  ) => string[];
};

function report(linuxCheck?: { id: string; status: string; summary: string }, arduinoFound = true) {
  return {
    server: { version: '0.1.0', platform: 'linux' },
    reports: [
      { scope: 'core', status: 'degraded', checks: [] },
      { scope: 'toolchains', status: 'degraded', checks: [] },
      {
        scope: 'linux',
        status: linuxCheck ? 'unusable' : 'ok',
        checks: linuxCheck ? [linuxCheck] : [],
      },
    ],
    toolchains: [
      {
        id: 'arduino-cli',
        found: arduinoFound,
        ...(arduinoFound ? { path: '/opt/arduino-cli', version: '1.6.0' } : {}),
      },
    ],
  };
}

describe('GitHub runner doctor verification', () => {
  it('accepts a healthy doctor and verifies the installed Arduino toolchain', () => {
    expect(validateDoctor(report(), 0, { requireArduino: true })).toEqual([]);
    expect(() => validateDoctor(report(undefined, false), 0, { requireArduino: true })).toThrow(
      'did not find arduino-cli',
    );
  });

  it('accepts only the Linux ARM runner onboard UART permission diagnostic', () => {
    const check = {
      id: 'linux-serial-access',
      status: 'fail',
      summary: 'This user cannot open /dev/ttyAMA0, /dev/ttyAMA1 (group dialout).',
    };
    expect(validateDoctor(report(check), 1, { requireArduino: true })).toEqual([check.summary]);
    expect(() => validateDoctor(report(check), 0)).toThrow('expected 1');
  });

  it('refuses a real board permission failure or another doctor failure', () => {
    const usb = {
      id: 'linux-serial-access',
      status: 'fail',
      summary: 'This user cannot open /dev/ttyUSB0 (group dialout).',
    };
    expect(() => validateDoctor(report(usb), 1)).toThrow('unexpected failing checks');
    const other = {
      id: 'linux-udev',
      status: 'fail',
      summary: 'USB permission denied.',
    };
    expect(() => validateDoctor(report(other), 1)).toThrow('unexpected failing checks');
    expect(() => validateDoctor({ server: {}, reports: [] }, 0)).toThrow('no server version');
    const malformed = report({
      id: 'linux-serial-access',
      status: 'fail',
      summary: 'This user cannot open /dev/ttyAMA0 (group dialout).',
    });
    malformed.reports[0] = { scope: 'core', status: 'unusable', checks: [] };
    expect(() => validateDoctor(malformed, 1)).toThrow('without a failing check');
  });
});
