import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildOsInfo,
  cacheDir,
  configDir,
  isBatchScript,
  lockDir,
  parsePathExt,
} from '../../../../src/core/os/platform.js';

describe('parsePathExt', () => {
  it('always tries the exact name before appending an extension', () => {
    expect(parsePathExt('.COM;.EXE')[0]).toBe('');
  });

  it('falls back to the standard set when PATHEXT is absent', () => {
    expect(parsePathExt(undefined)).toContain('.EXE');
    expect(parsePathExt(undefined)).toContain('.CMD');
  });

  it('normalises entries that lack a leading dot', () => {
    expect(parsePathExt('EXE;BAT')).toEqual(['', '.EXE', '.BAT']);
  });
});

describe('isBatchScript', () => {
  it('recognises the scripts Node refuses to spawn directly', () => {
    expect(isBatchScript('C:\\Espressif\\export.bat')).toBe(true);
    expect(isBatchScript('C:\\tools\\shim.CMD')).toBe(true);
    expect(isBatchScript('C:\\tools\\arduino-cli.exe')).toBe(false);
  });
});

describe('platform directories', () => {
  it('uses Windows conventions on Windows', () => {
    const os = buildOsInfo('win32', {
      homeDir: 'C:\\Users\\dev',
      env: {
        APPDATA: 'C:\\Users\\dev\\AppData\\Roaming',
        LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local',
      },
    });
    expect(configDir(os)).toBe(path.win32.join('C:\\Users\\dev\\AppData\\Roaming', 'embedded-mcp'));
    expect(cacheDir(os)).toContain('AppData\\Local');
  });

  it('uses the macOS Library layout on macOS', () => {
    const os = buildOsInfo('darwin', { homeDir: '/Users/dev', env: {} });
    expect(configDir(os)).toBe('/Users/dev/.config/embedded-mcp');
    expect(cacheDir(os)).toBe('/Users/dev/Library/Caches/embedded-mcp');
  });

  it('lets the lock directory be overridden so two hosts can share it', () => {
    const os = buildOsInfo('darwin', { env: { EMBEDDED_MCP_LOCK_DIR: '/shared/locks' } });
    expect(lockDir(os)).toBe('/shared/locks');
  });
});
