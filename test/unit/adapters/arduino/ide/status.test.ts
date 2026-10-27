import fs from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { firstExistingSketch } from '../../../../../src/adapters/arduino/ide/status.js';
import { tempDir } from './helpers.js';

let root: string;
let kept: string;
let deleted: string;

beforeAll(async () => {
  root = await tempDir('embedded-mcp-ide-status-');
  kept = path.join(root, 'demo_display_uno');
  deleted = path.join(root, 'mcp_ide_selftest');
  await fs.mkdir(kept);
  await fs.writeFile(path.join(root, 'notes.ino'), '');
});

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe('choosing the recent sketch to describe', () => {
  it('skips a deleted sketch at the top of the IDE recent list', async () => {
    // Seen on this machine: the IDE kept a removed self-test sketch first in
    // recentworkspace.json, and the status tool described it as missing.
    const chosen = await firstExistingSketch([{ path: deleted }, { path: kept }]);
    expect(chosen).toBe(kept);
  });

  it('skips an entry that is a file rather than a sketch folder', async () => {
    const chosen = await firstExistingSketch([
      { path: path.join(root, 'notes.ino') },
      { path: kept },
    ]);
    expect(chosen).toBe(kept);
  });

  it('returns nothing when no recent sketch exists any more, rather than a dead path', async () => {
    expect(await firstExistingSketch([{ path: deleted }])).toBeUndefined();
    expect(await firstExistingSketch([])).toBeUndefined();
  });
});
