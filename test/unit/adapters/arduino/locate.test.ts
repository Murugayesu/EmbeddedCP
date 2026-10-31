/**
 * The install advice has to suit the machine it is read on. `brew` was once the
 * answer for everything that was not Windows, which is wrong on most Linux hosts.
 */

import { describe, expect, it } from 'vitest';
import { arduinoCliInstallStep } from '../../../../src/adapters/arduino/locate.js';
import { buildOsInfo } from '../../../../src/core/os/platform.js';

describe('arduinoCliInstallStep', () => {
  it('gives each platform its own installer', () => {
    expect(arduinoCliInstallStep(buildOsInfo('win32'))).toContain('winget');
    expect(arduinoCliInstallStep(buildOsInfo('darwin'))).toContain('brew');
  });

  it('never tells a Linux user to use Homebrew', () => {
    const step = arduinoCliInstallStep(buildOsInfo('linux'));
    expect(step).toContain('install.sh');
    expect(step).not.toContain('brew');
  });
});
