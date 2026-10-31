import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildOsInfo,
  cacheDir,
  configDir,
  currentOsInfo,
  isBatchScript,
  lockDir,
  lockDirOverride,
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

  it('ignores a relative lock directory, which would differ between processes', () => {
    const os = buildOsInfo('linux', { uid: 1000, env: { EMBEDDED_MCP_LOCK_DIR: 'locks' } });
    expect(lockDirOverride(os)).toBeUndefined();
    expect(lockDir(os)).toBe('/tmp/embedded-mcp-1000/locks');
  });

  it('lets the lock directory be overridden so two hosts can share it', () => {
    const os = buildOsInfo('darwin', { env: { EMBEDDED_MCP_LOCK_DIR: '/shared/locks' } });
    expect(lockDir(os)).toBe('/shared/locks');
  });

  it('puts locks in a per-uid directory on Linux whatever TMPDIR and XDG_RUNTIME_DIR say', () => {
    const a = buildOsInfo('linux', {
      uid: 1000,
      tmpDir: '/run/user/1000/tmp',
      env: { XDG_RUNTIME_DIR: '/run/user/1000' },
    });
    const b = buildOsInfo('linux', { uid: 1000, tmpDir: '/tmp' });
    expect(lockDir(a)).toBe('/tmp/embedded-mcp-1000/locks');
    expect(lockDir(a)).toBe(lockDir(b));
  });

  it('puts locks in a per-uid directory on macOS whether or not the host passed TMPDIR on', () => {
    // The MCP client's stdio transport drops TMPDIR, so two hosts of one user can
    // see /var/folders and /tmp, and their locks would exclude nothing.
    const inherited = buildOsInfo('darwin', { uid: 501, tmpDir: '/var/folders/ab/T' });
    const stripped = buildOsInfo('darwin', { uid: 501, tmpDir: '/tmp' });
    expect(lockDir(inherited)).toBe('/tmp/embedded-mcp-501/locks');
    expect(lockDir(inherited)).toBe(lockDir(stripped));
  });

  it('gives two users two directories', () => {
    expect(lockDir(buildOsInfo('linux', { uid: 1000 }))).not.toBe(
      lockDir(buildOsInfo('linux', { uid: 1001 })),
    );
  });

  it('falls back to a sanitised login name when the uid is unknown, never a path escape', () => {
    const os = buildOsInfo('linux', { env: { USER: '../x/y' } });
    expect(lockDir(os)).toBe('/tmp/embedded-mcp-.._x_y/locks');
    expect(lockDir(buildOsInfo('linux'))).toBe('/tmp/embedded-mcp-user/locks');
  });

  it('keeps the temporary directory on Windows, which has no shared /tmp', () => {
    const os = buildOsInfo('win32', { tmpDir: 'C:\\Users\\dev\\AppData\\Local\\Temp' });
    expect(lockDir(os)).toBe('C:\\Users\\dev\\AppData\\Local\\Temp\\embedded-mcp\\locks');
  });

  it('reports the uid of the running process where the platform has one', () => {
    const expected = typeof process.getuid === 'function' ? process.getuid() : undefined;
    expect(currentOsInfo({}).uid).toBe(expected);
  });

  it('does not invent a uid for Windows', () => {
    expect(buildOsInfo('win32').uid).toBeUndefined();
  });
});
