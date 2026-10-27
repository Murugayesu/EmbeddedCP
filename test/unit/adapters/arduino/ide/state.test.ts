/**
 * Reading what the Arduino IDE remembers: recent sketches as file URIs, and
 * the auto-save setting that decides whether a person's typing reaches disk.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  fileUriToPath,
  parseIdeSettings,
  parseJsonLoose,
  parseRecentSketchTimes,
  parseRecentWorkspace,
  readIdeSettings,
  readRecentSketches,
} from '../../../../../src/adapters/arduino/ide/state.js';
import { buildOsInfo } from '../../../../../src/core/os/platform.js';
import { ideFixture, sandboxOs, tempDir } from './helpers.js';

const win = buildOsInfo('win32', { homeDir: 'C:\\Users\\User Name' });
const mac = buildOsInfo('darwin', { homeDir: '/Users/user' });

describe('fileUriToPath', () => {
  it('decodes the IDE’s encoded drive colon and spaces into a Windows path', () => {
    expect(
      fileUriToPath('file:///c%3A/Users/Jane%20Doe/Documents/Arduino/mcp_uno_demo', win),
    ).toBe('C:\\Users\\Jane Doe\\Documents\\Arduino\\mcp_uno_demo');
  });

  it('decodes parentheses, as in a "Demo (2)" download folder', () => {
    expect(
      fileUriToPath(
        'file:///c%3A/Users/User%20Name/Downloads/ESP32-S3-Touch-LCD-5-Demo%20%282%29/Arduino',
        win,
      ),
    ).toBe('C:\\Users\\User Name\\Downloads\\ESP32-S3-Touch-LCD-5-Demo (2)\\Arduino');
  });

  it('accepts an unencoded drive colon and an upper-case scheme', () => {
    expect(fileUriToPath('FILE:///D:/sketches/blink', win)).toBe('D:\\sketches\\blink');
  });

  it('maps a host to a UNC path', () => {
    expect(fileUriToPath('file://server/share/blink', win)).toBe('\\\\server\\share\\blink');
  });

  it('rejects an encoded separator rather than inventing a directory boundary', () => {
    expect(fileUriToPath('file:///c%3A/Users/a%2F..%2F..%2FWindows', win)).toBeUndefined();
    expect(fileUriToPath('file:///c%3A/Users/a%5Cb', win)).toBeUndefined();
  });

  it('rejects malformed escapes, non-file URIs and a missing drive', () => {
    expect(fileUriToPath('file:///c%3A/bad%ZZ', win)).toBeUndefined();
    expect(fileUriToPath('https://example.com/a', win)).toBeUndefined();
    expect(fileUriToPath('file:///Users/x', win)).toBeUndefined();
  });

  it('produces POSIX paths on macOS and ignores a trailing slash', () => {
    expect(fileUriToPath('file:///Users/user/Documents/Arduino/My%20Sketch/', mac)).toBe(
      '/Users/user/Documents/Arduino/My Sketch',
    );
    expect(fileUriToPath('file://otherhost/x', mac)).toBeUndefined();
  });
});

describe('recent sketches (recorded IDE 2.3.10 files)', () => {
  it('lists recentRoots in file order, most recent first', () => {
    const roots = parseRecentWorkspace(ideFixture('recentworkspace.json'));
    expect(roots.length).toBeGreaterThan(5);
    expect(roots[0]).toBe(
      'file:///c%3A/Users/User%20Name/Documents/Arduino/demo_display_uno',
    );
  });

  it('keys last-opened times by decoded path and rounds fractional milliseconds', () => {
    const times = parseRecentSketchTimes(ideFixture('recent-sketches.json'), win);
    expect(times.get('c:\\users\\user name\\documents\\arduino\\mcp_uno_demo')).toBe(1793101459021);
    expect(times.get('c:\\users\\user name\\downloads\\sketch_project_a')).toBe(
      1786494909184,
    );
  });

  it('tolerates missing, empty and malformed files', () => {
    expect(parseRecentWorkspace(undefined)).toEqual([]);
    expect(parseRecentWorkspace('{')).toEqual([]);
    expect(parseRecentWorkspace('{"recentRoots": "nope"}')).toEqual([]);
    expect(parseRecentSketchTimes('[1,2]', win).size).toBe(0);
  });

  describe('read from a sandboxed home directory', () => {
    let home: string;
    beforeAll(async () => {
      home = await tempDir('embedded-mcp-ide-state-');
      await fs.mkdir(path.join(home, '.arduinoIDE'));
      for (const f of ['recentworkspace.json', 'recent-sketches.json', 'settings.json']) {
        await fs.writeFile(path.join(home, '.arduinoIDE', f), ideFixture(f));
      }
    });
    afterAll(() => fs.rm(home, { recursive: true, force: true }));

    it('joins both files, newest first, with last-opened times', async () => {
      // The host's path flavour finds the files; the recorded URIs are
      // Windows ones, so they are decoded as Windows does.
      const os = { ...sandboxOs(home), platform: 'win32' as const };
      const recent = await readRecentSketches(os);
      expect(recent[0]).toEqual({
        path: 'C:\\Users\\User Name\\Documents\\Arduino\\demo_display_uno',
        lastOpenedAt: 1793102091999,
      });
      expect(recent.map((r) => r.path)).toContain(
        'C:\\Users\\User Name\\Downloads\\ESP32-S3-Touch-LCD-5-Demo (2)\\ESP32-S3-Touch-LCD-5-Demo\\Arduino\\examples\\08_DrawColorBar',
      );
      expect(new Set(recent.map((r) => r.path.toLowerCase())).size).toBe(recent.length);
    });

    it('reads the recorded auto-save setting', async () => {
      const settings = await readIdeSettings(sandboxOs(home));
      expect(settings).toEqual({
        autoSave: 'afterDelay',
        autoSaveDelayMs: 1000,
        source: 'settings',
      });
    });

    it('returns nothing, not an error, when the IDE has never run', async () => {
      const empty = await tempDir('embedded-mcp-ide-nohome-');
      try {
        expect(await readRecentSketches(sandboxOs(empty))).toEqual([]);
        expect((await readIdeSettings(sandboxOs(empty))).source).toBe('default');
      } finally {
        await fs.rm(empty, { recursive: true, force: true });
      }
    });
  });
});

describe('IDE settings', () => {
  it('falls back to the IDE defaults when the key is absent', () => {
    expect(parseIdeSettings('{}')).toEqual({
      autoSave: 'afterDelay',
      autoSaveDelayMs: 1000,
      source: 'default',
    });
  });

  it('reads off and a custom delay', () => {
    expect(parseIdeSettings('{"files.autoSave":"off","files.autoSaveDelay":2500}')).toEqual({
      autoSave: 'off',
      autoSaveDelayMs: 2500,
      source: 'settings',
    });
  });

  it('accepts comments and trailing commas, and leaves // inside strings alone', () => {
    const text = `{
      // hand-edited
      "files.autoSave": "onFocusChange", /* block */
      "url": "http://example.com/x",
    }`;
    expect(parseJsonLoose(text)).toEqual({
      'files.autoSave': 'onFocusChange',
      url: 'http://example.com/x',
    });
  });

  it('skips a UTF-8 byte-order mark', () => {
    expect(parseJsonLoose('\ufeff{"a":1}')).toEqual({ a: 1 });
  });
});
