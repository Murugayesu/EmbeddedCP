/**
 * Output parsing and failure classification. The OpenOCD fixtures are real
 * captures; the probe-rs ones are hand-written from its source and only show that
 * the parser agrees with how that source was read. [R]
 */

import { describe, expect, it } from 'vitest';
import { classifyProbeFailure, probeFailureError } from '../../../../src/adapters/probe/errors.js';
import {
  compactOutput,
  parseDetectedChip,
  parseFinished,
  parseProbeList,
  parseProgramOutcome,
  selectorFor,
} from '../../../../src/adapters/probe/parse.js';
import { parseProbeRsVersion } from '../../../../src/adapters/probe/specs.js';
import { OPENOCD } from '../../../../src/core/toolchain/candidates.js';
import { espOpenocdFixture, probeRsFixture, stOpenocdFixture } from './helpers.js';

describe('probe-rs list', () => {
  it('reads "No debug probes were found." as an empty list', () => {
    expect(parseProbeList(probeRsFixture('list-none.synthetic.txt'))).toEqual([]);
  });

  it('reads a probe, its selector and its driver', () => {
    const [probe] = parseProbeList(probeRsFixture('list-one-stlink.synthetic.txt'));
    expect(probe).toEqual({
      index: 0,
      name: 'STLink V2-1',
      vendorId: '0483',
      productId: '374b',
      serial: '0123456789ABCDEF01234567',
      driver: 'ST-LINK',
      inaccessible: false,
    });
  });

  it('reads an interface number, an empty serial and the inaccessible marker', () => {
    const probes = parseProbeList(probeRsFixture('list-three-probes.synthetic.txt'));
    expect(probes).toHaveLength(3);
    expect(probes[1]).toMatchObject({ interface: 1, serial: 'E6614C311B7A1234' });
    expect(probes[2]).toMatchObject({ interface: 1, inaccessible: true });
    expect(probes[2]?.serial).toBeUndefined();
  });

  it('builds a selector that names exactly that probe', () => {
    const probes = parseProbeList(probeRsFixture('list-three-probes.synthetic.txt'));
    expect(probes.map(selectorFor)).toEqual([
      '1366:0105:000683451234',
      '2e8a:000c-1:E6614C311B7A1234',
      '0403:6010-1',
    ]);
  });

  it('reads the older listing format', () => {
    expect(parseProbeList(probeRsFixture('list-older-format.synthetic.txt'))).toMatchObject([
      { name: 'STLink V2', vendorId: '0483', productId: '3748', driver: 'StLink' },
    ]);
  });

  it('ignores anything else rather than throwing', () => {
    expect(parseProbeList('warning: something\nnot a probe line')).toEqual([]);
  });
});

describe('probe-rs output', () => {
  it('reads the version', () => {
    expect(parseProbeRsVersion(probeRsFixture('version.synthetic.txt'))).toBe('0.31.0');
    expect(parseProbeRsVersion('nonsense')).toBeUndefined();
  });

  it('reads the detected chip', () => {
    expect(parseDetectedChip(probeRsFixture('info-detected.synthetic.txt'))).toBe('STM32F401RETx');
    expect(parseDetectedChip('nothing here')).toBeUndefined();
  });

  it('reads the finish line, with or without colour codes', () => {
    expect(parseFinished(probeRsFixture('download-finished.stderr.synthetic.txt'))).toBe('2.41s');
    const esc = String.fromCharCode(27);
    expect(parseFinished(`${esc}[32m${esc}[1mFinished${esc}[0m in 0.50s`)).toBe('0.50s');
  });
});

describe('real OpenOCD output', () => {
  it.each([
    ['ST-Link', 'program-stlink-no-match.stderr.txt'],
    ['CMSIS-DAP', 'program-cmsis-dap-no-match.stderr.txt'],
    ['J-Link', 'program-jlink-no-match.stderr.txt'],
  ])('recognises %s finding no probe', (_name, file) => {
    expect(classifyProbeFailure(espOpenocdFixture(file))).toBe('no-probe');
  });

  it('recognises a config that does not exist', () => {
    expect(classifyProbeFailure(espOpenocdFixture('missing-target.stderr.txt'))).toBe(
      'missing-script',
    );
    expect(classifyProbeFailure(stOpenocdFixture('no-scripts.stderr.txt'))).toBe('missing-script');
  });

  it("recognises ST's recursion failure, and drops its flood of repeated lines", () => {
    const text = stOpenocdFixture('stlink-recursion-excerpt.stderr.txt');
    expect(classifyProbeFailure(text)).toBe('st-recursion');
    const compact = compactOutput(`${'DEPRECATED! use swj_newdap\n'.repeat(500)}${text}`);
    expect(compact).not.toContain('DEPRECATED!');
    expect(compact).toContain('Infinite eval recursion');
  });

  it("reads both builds' versions through the core spec", () => {
    expect(OPENOCD.parseVersion('', espOpenocdFixture('version.stderr.txt'))).toBe(
      '0.12.0-esp32-20260424',
    );
    expect(OPENOCD.parseVersion('', stOpenocdFixture('version.stderr.txt'))).toBe(
      '0.12.0+dev-00623-g0ba753ca7',
    );
  });

  it('finds no success milestone in a failed run', () => {
    expect(parseProgramOutcome(espOpenocdFixture('program-stlink-no-match.stderr.txt'))).toEqual({
      programmed: false,
      verified: false,
      reset: false,
    });
  });

  it('reads the milestones of the program proc', () => {
    const text =
      '** Programming Started **\n** Programming Finished **\n** Verify Started **\n** Verified OK **\n** Resetting Target **\n';
    expect(parseProgramOutcome(text)).toEqual({ programmed: true, verified: true, reset: true });
  });
});

describe('failure classification', () => {
  const ctx = {
    backend: 'openocd' as const,
    operation: 'flash',
    stdout: '',
    stderr: 'tail',
    exitCode: 1,
    args: [],
    platform: 'linux',
  };

  it.each([
    ['The selected debug probe was not found.', 'no-probe'],
    ['No debug probes were found.', 'no-probe'],
    ['Failed to find or attach to the target. Please check the wiring', 'no-target'],
    ['** Unable to reset target **', 'no-target'],
    ['Verification failed: contents do not match', 'verify-failed'],
    ['** Verify Failed **', 'verify-failed'],
    ['** Programming Failed **', 'write-failed'],
    ['Use --allow-erase-all to unlock', 'locked'],
    ['The chip is locked', 'locked'],
    ['The chip xyz was not found in the database', 'unknown-chip'],
    ['Something else entirely', 'unknown'],
  ])('reads %j as %s', (text, kind) => {
    expect(classifyProbeFailure(text)).toBe(kind);
  });

  it('never suggests a flag or command that unlocks a chip', () => {
    const err = probeFailureError('locked', { ...ctx, stderr: 'locked' });
    expect(err.code).toBe('READ_PROTECTED');
    const text = `${err.hint} ${err.remediation?.join(' ')}`;
    expect(text).not.toContain('--allow-erase-all');
    expect(text).not.toContain('nrf-recover');
    expect(text).toContain('never do for you');
  });

  it('gives per-OS driver steps', () => {
    const linux = probeFailureError('no-permission', ctx);
    expect(linux.code).toBe('DRIVER_MISSING');
    expect(linux.remediation?.join(' ')).toContain('udev');
    const windows = probeFailureError('no-permission', { ...ctx, platform: 'win32' });
    expect(windows.remediation?.join(' ')).toContain('WinUSB');
    const mac = probeFailureError('no-permission', { ...ctx, platform: 'darwin' });
    expect(mac.remediation?.join(' ')).toContain('macOS');
  });

  it('identifies the ESP32 USB-JTAG WinUSB interface without advising a COM driver replacement', () => {
    const error = probeFailureError('no-permission', {
      ...ctx,
      platform: 'win32',
      args: ['info', '--probe', '303a:1001:58:8C:81:AD:64:6C'],
      stderr: 'Could not find DeviceInterfaceGUIDs in registry.',
    });
    expect(error.code).toBe('DRIVER_MISSING');
    expect(error.remediation?.[0]).toContain('MI_02');
    expect(error.remediation?.[0]).toContain('MI_00');
    expect(error.remediation?.[0]).toContain('idf-env.exe driver install --espressif');
  });

  it('tells ST users which interface to use instead', () => {
    expect(probeFailureError('st-recursion', ctx).remediation?.join(' ')).toContain('stlink-dap');
  });
});
