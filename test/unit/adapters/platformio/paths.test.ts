/**
 * Which folder names a PlatformIO build may carry into SCons' shell commands.
 *
 * SCons quotes a word only when it holds a space, so on macOS and Linux a path with
 * no space reaches `sh -c` bare, and on Windows `cmd /C` reads it. The host is
 * injected, so every rule is checked from any machine.
 */

import { describe, expect, it } from 'vitest';
import { assertPioSafePath } from '../../../../src/adapters/platformio/paths.js';
import type { EmbeddedError } from '../../../../src/core/errors.js';
import { buildOsInfo } from '../../../../src/core/os/platform.js';

const linux = buildOsInfo('linux');
const darwin = buildOsInfo('darwin');
const win32 = buildOsInfo('win32');

function refusal(value: string, host: typeof linux): EmbeddedError | undefined {
  try {
    assertPioSafePath(value, 'project', host);
  } catch (err) {
    return err as EmbeddedError;
  }
  return undefined;
}

describe('assertPioSafePath', () => {
  it.each([';', '&', '|', '<', '>', '(', ')', '*', '?', '[', ']', '{', '}', '\\'])(
    'refuses %s on macOS and Linux, where sh reads an unquoted word',
    (char) => {
      for (const host of [linux, darwin]) {
        const error = refusal(`/home/user/p${char}touch-x/proj`, host);
        expect(error?.code).toBe('INVALID_ARGUMENT');
        expect(error?.hint).toContain('SCons');
      }
    },
  );

  it.each(['"', "'", '$', '`'])(
    'still refuses %s on macOS and Linux, as Arduino paths do',
    (char) => {
      expect(refusal(`/home/user/p${char}x/proj`, linux)?.code).toBe('INVALID_ARGUMENT');
    },
  );

  it('refuses cmd.exe syntax and best-fit lookalikes on Windows, with the PlatformIO reason', () => {
    for (const value of ['C:\\Projects\\p&calc&\\proj', 'C:\\Projects\\x\uff02 y\\proj']) {
      const error = refusal(value, win32);
      expect(error?.code).toBe('INVALID_ARGUMENT');
      expect(error?.hint).toContain('SCons');
      expect(error?.hint).not.toContain('arduino-cli');
    }
  });

  it('keeps ordinary paths usable, with spaces, hyphens, dots and accents', () => {
    expect(assertPioSafePath('/home/jos\u00e9/My Projects/blink-1.0', 'project', linux)).toBe(
      '/home/jos\u00e9/My Projects/blink-1.0',
    );
    expect(
      assertPioSafePath('C:\\Users\\Jos\u00e9\\My Projects\\blink-1.0', 'project', win32),
    ).toBe('C:\\Users\\Jos\u00e9\\My Projects\\blink-1.0');
  });

  it('allows the Windows separator, which sh never sees', () => {
    expect(assertPioSafePath('C:\\Users\\user\\proj', 'project', win32)).toBe(
      'C:\\Users\\user\\proj',
    );
  });
});
