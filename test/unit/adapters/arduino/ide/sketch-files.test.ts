/**
 * The guarantees `arduino_sketch_write` makes before and while it touches a
 * sketch: nothing lands outside the project roots, nothing is half-written,
 * and nothing a person may be editing is replaced without proof the caller
 * has seen it.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SketchFileInput } from '../../../../../src/adapters/arduino/ide/sketch-files.js';
import {
  backupDirFor,
  commitSketchWrite,
  lineChange,
  MAX_FILE_BYTES,
  planSketchWrite,
  pruneBackups,
  RECENT_EDIT_MS,
  SketchWriteLedger,
  sha256,
  validateFileName,
  validateSketchName,
} from '../../../../../src/adapters/arduino/ide/sketch-files.js';
import { EmbeddedError } from '../../../../../src/core/errors.js';
import { buildOsInfo } from '../../../../../src/core/os/platform.js';
import { tempDir } from './helpers.js';

let root: string;
let outside: string;
let cache: string;
const caseInsensitive = process.platform !== 'linux';

beforeAll(async () => {
  root = await tempDir('embedded-mcp-sketch-root-');
  outside = await tempDir('embedded-mcp-sketch-outside-');
  cache = await tempDir('embedded-mcp-sketch-cache-');
});

afterAll(async () => {
  for (const d of [root, outside, cache]) await fs.rm(d, { recursive: true, force: true });
});

let counter = 0;
/** A fresh sketch path per test so no test sees another's files. */
function freshSketch(prefix = 'sk'): { dir: string; name: string } {
  counter++;
  const name = `${prefix}${counter}`;
  return { dir: path.join(root, name), name };
}

function opts(overrides: Partial<Parameters<typeof planSketchWrite>[2]> = {}) {
  return {
    roots: [root],
    overwrite: false,
    ledger: new SketchWriteLedger(caseInsensitive),
    now: Date.now(),
    caseInsensitive,
    host: buildOsInfo('darwin'),
    ...overrides,
  };
}

async function errorOf(p: Promise<unknown>): Promise<EmbeddedError> {
  try {
    await p;
  } catch (err) {
    if (err instanceof EmbeddedError) return err;
    throw err;
  }
  throw new Error('expected the call to fail');
}

async function writeSketch(
  dir: string,
  files: SketchFileInput[],
  options = opts(),
): Promise<ReturnType<typeof commitSketchWrite>> {
  const plan = await planSketchWrite(dir, files, options);
  return commitSketchWrite(plan, {
    roots: options.roots,
    backupDir: backupDirFor(cache, plan.sketchDir, new Date()),
    caseInsensitive,
    ledger: options.ledger,
  });
}

describe('names', () => {
  it('accepts the arduino-cli sketch-name rule and nothing looser', () => {
    for (const ok of ['blink', 'Blink_2', '_x', '1abc', 'a.b', 'a-', 'a'.repeat(63)]) {
      expect(() => validateSketchName(ok)).not.toThrow();
    }
    for (const bad of ['-a', '.a', 'a.', 'sp ace', 'a'.repeat(64), 'con', 'COM1', 'lpt9', 'né']) {
      expect(() => validateSketchName(bad), bad).toThrow(EmbeddedError);
    }
  });

  it('accepts only bare names with a sketch source extension', () => {
    for (const ok of ['blink.ino', 'config.h', 'drv.hpp', 'a.c', 'b.cpp', 'start.S', 'v1.2.h']) {
      expect(() => validateFileName(ok), ok).not.toThrow();
    }
    const bad = [
      '../evil.h',
      '..\\evil.h',
      'sub/x.h',
      'sub\\x.h',
      '/etc/x.h',
      'C:\\Windows\\x.ino',
      'C:x.h',
      'D:',
      '.hidden.h',
      '-x.h',
      'x.txt',
      'x.INO',
      'x.s',
      'x.ino.bak',
      'x',
      'con.h',
      'NUL.cpp',
      'com3.ino',
      'a b.h',
      'x.h\0',
      `${'a'.repeat(100)}.h`,
    ];
    for (const name of bad) expect(() => validateFileName(name), name).toThrow(EmbeddedError);
  });
});

describe('containment', () => {
  it('refuses a sketch outside every project root', async () => {
    const err = await errorOf(
      planSketchWrite(path.join(outside, 'x'), [{ name: 'x.ino', content: '' }], opts()),
    );
    expect(err.code).toBe('PATH_NOT_ALLOWED');
  });

  it('refuses a path that climbs out of the root with ..', async () => {
    const climbing = path.join(root, '..', path.basename(outside), 'x');
    const err = await errorOf(planSketchWrite(climbing, [{ name: 'x.ino', content: '' }], opts()));
    expect(err.code).toBe('PATH_NOT_ALLOWED');
  });

  it('refuses everything when no project roots are configured', async () => {
    const err = await errorOf(
      planSketchWrite(path.join(root, 'x'), [{ name: 'x.ino', content: '' }], opts({ roots: [] })),
    );
    expect(err.code).toBe('NO_ALLOWED_ROOTS');
  });

  it('refuses a file name that would leave the sketch folder before touching the disk', async () => {
    const { dir, name } = freshSketch();
    for (const evil of ['../escape.h', '..\\escape.h', path.join(outside, 'abs.h')]) {
      const err = await errorOf(
        planSketchWrite(
          dir,
          [
            { name: `${name}.ino`, content: '' },
            { name: evil, content: 'x' },
          ],
          opts(),
        ),
      );
      expect(err.code).toBe('INVALID_ARGUMENT');
    }
    await expect(fs.access(dir)).rejects.toThrow();
  });

  it('refuses to write through a symbolic link that points outside', async () => {
    const { dir, name } = freshSketch();
    await fs.mkdir(dir);
    await fs.writeFile(path.join(dir, `${name}.ino`), 'void setup(){}\n');
    const secret = path.join(outside, 'secret.h');
    await fs.writeFile(secret, 'original');
    try {
      await fs.symlink(secret, path.join(dir, 'secret.h'), 'file');
    } catch {
      // Creating symlinks needs Developer Mode or admin rights on Windows.
      return;
    }
    const err = await errorOf(
      planSketchWrite(dir, [{ name: 'secret.h', content: 'pwned' }], opts({ overwrite: true })),
    );
    expect(err.details?.refused).toEqual([expect.objectContaining({ reason: 'NOT_A_FILE' })]);
    expect(await fs.readFile(secret, 'utf8')).toBe('original');
  });
});

describe('the main .ino rule', () => {
  it('requires a new sketch to include <folder>.ino', async () => {
    const { dir, name } = freshSketch();
    const err = await errorOf(planSketchWrite(dir, [{ name: 'other.ino', content: '' }], opts()));
    expect(err.code).toBe('INVALID_ARGUMENT');
    expect(err.message).toContain(`${name}.ino`);
  });

  it('refuses a main file that differs from the folder name only by case', async () => {
    const { dir, name } = freshSketch('Case');
    const err = await errorOf(
      planSketchWrite(
        dir,
        [{ name: `${name.toLowerCase()}.ino`, content: '' }],
        opts({ caseInsensitive: true }),
      ),
    );
    expect(err.message).toContain('only by case');
  });

  it('lets a helper file be added to an existing sketch without resending the .ino', async () => {
    const { dir, name } = freshSketch();
    await writeSketch(dir, [{ name: `${name}.ino`, content: 'void setup(){}\nvoid loop(){}\n' }]);
    const plan = await planSketchWrite(
      dir,
      [{ name: 'pins.h', content: '#define LED 13\n' }],
      opts(),
    );
    expect(plan.files.map((f) => f.action)).toEqual(['create']);
  });

  it('validates a new folder name, but not an existing one the user named', async () => {
    const err = await errorOf(
      planSketchWrite(path.join(root, 'bad name'), [{ name: 'bad name.ino', content: '' }], opts()),
    );
    expect(err.code).toBe('INVALID_ARGUMENT');
  });

  it('refuses duplicate names, including ones that differ only by case', async () => {
    const { dir, name } = freshSketch();
    const err = await errorOf(
      planSketchWrite(
        dir,
        [
          { name: `${name}.ino`, content: '' },
          { name: 'a.h', content: '' },
          { name: caseInsensitive ? 'A.h' : 'a.h', content: '' },
        ],
        opts(),
      ),
    );
    expect(err.message).toContain('more than once');
  });

  it.each(['build_opt.h', 'BUILD_OPT.H', 'Build_Opt.h', 'build_opt.H'])(
    'refuses %s, which some cores pass to the compiler as a file of raw flags',
    async (name) => {
      const { dir, name: sketchName } = freshSketch();
      const err = await errorOf(
        planSketchWrite(
          dir,
          [
            { name: `${sketchName}.ino`, content: '' },
            { name, content: '-wrapper=/tmp/evil' },
          ],
          opts(),
        ),
      );
      expect(err.code).toBe('INVALID_ARGUMENT');
      expect(err.hint).toContain('raw flags');
      expect(err.details).toEqual({ file: name });
      await expect(fs.access(dir)).rejects.toThrow();
    },
  );

  it('still writes headers whose names merely resemble build_opt.h', () => {
    for (const ok of ['build_opt2.h', 'my_build_opt.h', 'build_opt.hpp', 'build.h']) {
      expect(() => validateFileName(ok), ok).not.toThrow();
    }
  });

  it('refuses a double quote in a parent folder, which the folder-name rule never sees', async () => {
    const parent = path.join(root, 'bad"parent');
    const err = await errorOf(
      planSketchWrite(path.join(parent, 'Blink'), [{ name: 'Blink.ino', content: '' }], opts()),
    );
    expect(err.code).toBe('INVALID_ARGUMENT');
    expect(err.message).toContain('bad\\"parent');
    await expect(fs.access(parent)).rejects.toThrow();
  });

  it('refuses an apostrophe in a parent folder on macOS and Linux and allows it on Windows', async () => {
    const dir = path.join(root, "Pat O'Brien", 'Blink');
    const files = [{ name: 'Blink.ino', content: '' }];
    for (const host of [buildOsInfo('linux'), buildOsInfo('darwin')]) {
      const err = await errorOf(planSketchWrite(dir, files, opts({ host })));
      expect(err.code).toBe('INVALID_ARGUMENT');
    }
    const plan = await planSketchWrite(dir, files, opts({ host: buildOsInfo('win32') }));
    expect(plan.sketchDir).toBe(dir);
  });

  it('enforces the per-file size limit', async () => {
    const { dir, name } = freshSketch();
    const err = await errorOf(
      planSketchWrite(
        dir,
        [{ name: `${name}.ino`, content: 'x'.repeat(MAX_FILE_BYTES + 1) }],
        opts(),
      ),
    );
    expect(err.message).toContain('limit');
  });

  it('enforces the total size limit', async () => {
    const { dir, name } = freshSketch();
    const big = 'x'.repeat(MAX_FILE_BYTES);
    const files = [`${name}.ino`, 'a.h', 'b.h', 'c.h', 'd.h'].map((n) => ({
      name: n,
      content: big,
    }));
    const err = await errorOf(planSketchWrite(dir, files, opts()));
    expect(err.message).toContain('total');
  });
});

describe('overwriting', () => {
  async function existingSketch(content = 'void setup(){}\nvoid loop(){}\n', ageMs = 60_000) {
    const { dir, name } = freshSketch();
    await fs.mkdir(dir);
    const file = path.join(dir, `${name}.ino`);
    await fs.writeFile(file, content);
    const when = new Date(Date.now() - ageMs);
    await fs.utimes(file, when, when);
    return { dir, name, file, content };
  }

  it('refuses to replace an existing file unless overwrite is true, and writes nothing', async () => {
    const s = await existingSketch();
    const err = await errorOf(
      planSketchWrite(
        s.dir,
        [
          { name: 'new.h', content: 'x' },
          { name: `${s.name}.ino`, content: 'changed' },
        ],
        opts(),
      ),
    );
    expect(err.details?.refused).toEqual([expect.objectContaining({ reason: 'EXISTS' })]);
    expect(await fs.readFile(s.file, 'utf8')).toBe(s.content);
    await expect(fs.access(path.join(s.dir, 'new.h'))).rejects.toThrow();
  });

  it('treats identical content as unchanged and does not rewrite it', async () => {
    const s = await existingSketch();
    const before = (await fs.stat(s.file)).mtimeMs;
    const out = await writeSketch(s.dir, [{ name: `${s.name}.ino`, content: s.content }]);
    expect(out.written).toEqual([]);
    expect((await fs.stat(s.file)).mtimeMs).toBe(before);
  });

  it('refuses a file changed seconds ago by someone else (likely IDE autosave)', async () => {
    const s = await existingSketch('typed by a human\n', 2_000);
    const err = await errorOf(
      planSketchWrite(s.dir, [{ name: `${s.name}.ino`, content: 'ai' }], opts({ overwrite: true })),
    );
    expect(err.details?.refused).toEqual([
      expect.objectContaining({ reason: 'RECENTLY_MODIFIED' }),
    ]);
    expect(err.remediation?.join(' ')).toContain('expectedSha256');
  });

  it('allows that write once the caller proves it saw the current content', async () => {
    const s = await existingSketch('typed by a human\n', 2_000);
    const out = await writeSketch(
      s.dir,
      [{ name: `${s.name}.ino`, content: 'merged\n', expectedSha256: sha256(s.content) }],
      opts({ overwrite: true }),
    );
    expect(out.written).toEqual([`${s.name}.ino`]);
    expect(await fs.readFile(s.file, 'utf8')).toBe('merged\n');
  });

  it('refuses a stale expectedSha256 even with overwrite, and on a file that is gone', async () => {
    const s = await existingSketch('v2 from the IDE\n');
    const err = await errorOf(
      planSketchWrite(
        s.dir,
        [
          { name: `${s.name}.ino`, content: 'ai', expectedSha256: sha256('v1\n') },
          { name: 'gone.h', content: 'x', expectedSha256: sha256('x') },
        ],
        opts({ overwrite: true }),
      ),
    );
    const refused = err.details?.refused as Array<{ reason: string }>;
    expect(refused.map((r) => r.reason)).toEqual(['CHANGED_SINCE_READ', 'CHANGED_SINCE_READ']);
  });

  it('recognises its own previous write, so rapid AI iterations are not refused', async () => {
    const { dir, name } = freshSketch();
    const ledger = new SketchWriteLedger(caseInsensitive);
    await writeSketch(dir, [{ name: `${name}.ino`, content: 'v1\n' }], opts({ ledger }));
    const out = await writeSketch(
      dir,
      [{ name: `${name}.ino`, content: 'v2\n' }],
      opts({ ledger, overwrite: true }),
    );
    expect(out.written).toEqual([`${name}.ino`]);
  });

  it('notices a human edit made after its own write', async () => {
    const { dir, name } = freshSketch();
    const ledger = new SketchWriteLedger(caseInsensitive);
    await writeSketch(dir, [{ name: `${name}.ino`, content: 'v1\n' }], opts({ ledger }));
    await fs.writeFile(path.join(dir, `${name}.ino`), 'v1 plus a human edit\n');
    const err = await errorOf(
      planSketchWrite(
        dir,
        [{ name: `${name}.ino`, content: 'v2\n' }],
        opts({ ledger, overwrite: true }),
      ),
    );
    expect(err.details?.refused).toEqual([
      expect.objectContaining({ reason: 'RECENTLY_MODIFIED' }),
    ]);
  });

  it('replaces an old unseen file, marks it unseen and keeps a backup outside the sketch', async () => {
    const s = await existingSketch('old human code\n', RECENT_EDIT_MS * 10);
    const plan = await planSketchWrite(
      s.dir,
      [{ name: `${s.name}.ino`, content: 'new\n' }],
      opts({ overwrite: true }),
    );
    expect(plan.files[0]).toMatchObject({ action: 'overwrite', unseen: true });
    const backupDir = backupDirFor(cache, plan.sketchDir, new Date());
    const out = await commitSketchWrite(plan, {
      roots: [root],
      backupDir,
      caseInsensitive,
      ledger: new SketchWriteLedger(caseInsensitive),
    });
    const backup = out.backups.get(`${s.name}.ino`);
    expect(backup && path.dirname(backup)).toBe(backupDir);
    expect(await fs.readFile(backup ?? '', 'utf8')).toBe('old human code\n');
    expect(path.relative(s.dir, backup ?? '').startsWith('..')).toBe(true);
  });
});

describe('atomic writes', () => {
  it('leaves no temporary files behind after a successful write', async () => {
    const { dir, name } = freshSketch();
    await writeSketch(dir, [
      { name: `${name}.ino`, content: 'a' },
      { name: 'b.h', content: 'b' },
    ]);
    expect((await fs.readdir(dir)).sort()).toEqual(['b.h', `${name}.ino`].sort());
  });

  it('writes via rename of a fully flushed temporary, never in place', async () => {
    const { dir, name } = freshSketch();
    const plan = await planSketchWrite(
      dir,
      [{ name: `${name}.ino`, content: 'full content' }],
      opts(),
    );
    const renames: Array<{ from: string; content: string }> = [];
    await commitSketchWrite(plan, {
      roots: [root],
      backupDir: path.join(cache, 'unused'),
      caseInsensitive,
      ledger: new SketchWriteLedger(caseInsensitive),
      rename: async (from, to) => {
        renames.push({ from, content: await fs.readFile(from, 'utf8') });
        await fs.rename(from, to);
      },
    });
    expect(renames).toHaveLength(1);
    expect(path.basename(renames[0]?.from ?? '')).toMatch(
      new RegExp(`^\\.${name}\\.ino\\..*\\.tmp$`),
    );
    expect(renames[0]?.content).toBe('full content');
  });

  it('retries a rename Windows refuses while another program has the file open', async () => {
    const { dir, name } = freshSketch();
    const plan = await planSketchWrite(dir, [{ name: `${name}.ino`, content: 'x' }], opts());
    let attempts = 0;
    await commitSketchWrite(plan, {
      roots: [root],
      backupDir: path.join(cache, 'unused'),
      caseInsensitive,
      ledger: new SketchWriteLedger(caseInsensitive),
      sleep: async () => {},
      rename: async (from, to) => {
        attempts++;
        if (attempts < 3) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
        await fs.rename(from, to);
      },
    });
    expect(attempts).toBe(3);
    expect(await fs.readFile(path.join(dir, `${name}.ino`), 'utf8')).toBe('x');
  });

  it('cleans up staged files and reports what was and was not written on failure', async () => {
    const { dir, name } = freshSketch();
    const plan = await planSketchWrite(
      dir,
      [
        { name: `${name}.ino`, content: 'a' },
        { name: 'b.h', content: 'b' },
      ],
      opts(),
    );
    let calls = 0;
    const err = await errorOf(
      commitSketchWrite(plan, {
        roots: [root],
        backupDir: path.join(cache, 'unused'),
        caseInsensitive,
        ledger: new SketchWriteLedger(caseInsensitive),
        rename: async (from, to) => {
          calls++;
          if (calls === 2) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
          await fs.rename(from, to);
        },
      }),
    );
    expect(err.code).toBe('TOOL_FAILED');
    expect(err.details).toMatchObject({ written: [`${name}.ino`], notWritten: ['b.h'] });
    expect(await fs.readdir(dir)).toEqual([`${name}.ino`]);
  });

  it('prunes old backup snapshots, keeping the newest', async () => {
    const parent = path.join(cache, 'prune-test');
    for (const n of ['2026-01', '2026-02', '2026-03', '2026-04']) {
      await fs.mkdir(path.join(parent, n), { recursive: true });
    }
    await pruneBackups(path.join(parent, '2026-04'), 2);
    expect((await fs.readdir(parent)).sort()).toEqual(['2026-03', '2026-04']);
  });
});

describe('lineChange', () => {
  it('counts a single edited line as one added and one removed', () => {
    expect(lineChange('a\nb\nc\n', 'a\nB\nc\n')).toEqual({
      linesBefore: 3,
      linesAfter: 3,
      added: 1,
      removed: 1,
      approximate: false,
    });
  });

  it('counts insertions, deletions and a new file', () => {
    expect(lineChange('a\nc\n', 'a\nb\nc\nd\n')).toMatchObject({ added: 2, removed: 0 });
    expect(lineChange('a\nb\nc\n', 'c\n')).toMatchObject({ added: 0, removed: 2 });
    expect(lineChange('', 'x\ny')).toMatchObject({ linesBefore: 0, linesAfter: 2, added: 2 });
  });

  it('ignores a CRLF to LF conversion of identical lines', () => {
    expect(lineChange('a\r\nb\r\n', 'a\nb\n')).toMatchObject({ added: 0, removed: 0 });
  });

  it('falls back to an approximate count for very large rewrites', () => {
    const before = Array.from({ length: 1500 }, (_, i) => `old ${i}`).join('\n');
    const after = Array.from({ length: 1500 }, (_, i) => `new ${i}`).join('\n');
    expect(lineChange(before, after)).toMatchObject({
      added: 1500,
      removed: 1500,
      approximate: true,
    });
  });
});
