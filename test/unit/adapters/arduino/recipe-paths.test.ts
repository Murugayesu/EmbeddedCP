/**
 * What a caller's sketch, build and library paths can make arduino-cli's recipes do.
 *
 * arduino-cli writes these paths into `platform.txt` recipes and splits the result
 * into words again, so a `"` in any folder name can add arguments to gcc or avrdude.
 * The assertions are on the subprocess that never started: the arduino-cli here is
 * fake, and a refused value must not reach even its discovery calls. Where the rule
 * depends on the host, an `OsInfo` is injected rather than skipping on the real one.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { compileArgv } from '../../../../src/adapters/arduino/argv.js';
import { ArduinoRuntime } from '../../../../src/adapters/arduino/locate.js';
import {
  assertRecipeSafePath,
  resolveForRecipe,
} from '../../../../src/adapters/arduino/recipe-paths.js';
import { EmbeddedError } from '../../../../src/core/errors.js';
import { buildOsInfo } from '../../../../src/core/os/platform.js';
import {
  argsMatching,
  baseRunner,
  call,
  createHarness,
  fakeBuild,
  fixture,
  makeFakeCli,
  tempDir,
} from './helpers.js';

const UNO = 'arduino:avr:uno';
const linux = buildOsInfo('linux');
const darwin = buildOsInfo('darwin');
const win32 = buildOsInfo('win32');

let root: string;
let cliPath: string;
let sketch: string;
let spaced: string;
let apostrophe: string;

async function makeSketch(dir: string): Promise<string> {
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, `${path.basename(dir)}.ino`),
    'void setup() {}\nvoid loop() {}\n',
  );
  return dir;
}

beforeAll(async () => {
  root = await tempDir('embedded-mcp-recipe-paths-');
  cliPath = await makeFakeCli(root);
  sketch = await makeSketch(path.join(root, 'Blink'));
  spaced = await makeSketch(path.join(root, 'Jane Doe', 'My Sketches', 'Blink'));
  apostrophe = await makeSketch(path.join(root, "Jane O'Brien", 'My Sketches', 'Blink'));
});

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

const harness = () => createHarness({ cliPath, projectRoots: [root], runner: baseRunner() });

/** Refused before the filesystem is read, so the folders need not exist. */
const QUOTED: ReadonlyArray<[string, string]> = [
  ['a double quote in the last folder', '/proj/bad"name/Blink'],
  ['a double quote in a parent folder', '/proj/bad"parent/deeper/Blink'],
  ['a quote that closes the recipe and adds an argument', '/proj/x" "-wrapper=/tmp/evil" "y'],
  ['a double quote in the file position', '/proj/Blink"'],
];

const CONTROLS: ReadonlyArray<[string, string]> = [
  ['NUL', '\0'],
  ['a line feed', '\n'],
  ['a carriage return', '\r'],
  ['a tab', '\t'],
  ['an escape', '\x1b'],
  ['DEL', '\x7f'],
  ['a C1 control (NEL)', '\x85'],
  ['the Unicode line separator', '\u2028'],
  ['the Unicode paragraph separator', '\u2029'],
];

describe('assertRecipeSafePath', () => {
  describe.each([
    ['linux', linux],
    ['darwin', darwin],
    ['win32', win32],
  ])('on a %s host', (_name, host) => {
    it.each(QUOTED)('refuses %s', (_why, value) => {
      expect(() => assertRecipeSafePath(value, 'sketch', host)).toThrow(EmbeddedError);
    });

    it.each(CONTROLS)('refuses %s in any folder name', (_why, char) => {
      for (const value of [
        `/p/a${char}b/Blink`,
        `C:\\p\\a${char}b\\Blink`,
        `${char}/p`,
        `/p${char}`,
      ]) {
        expect(() => assertRecipeSafePath(value, 'buildPath', host), JSON.stringify(value)).toThrow(
          EmbeddedError,
        );
      }
    });

    it.each([
      ['/home/Jane Doe/My Sketches/Blink'],
      ['C:\\Users\\Jane Doe\\Documents\\Arduino\\Blink'],
      ['/home/user/zoë/日本語/Blink'],
      ['/srv/{braces}/Blink'],
    ])('leaves %s alone', (value) => {
      expect(assertRecipeSafePath(value, 'sketch', host)).toBe(value);
    });
  });

  // Punctuation bash ignores inside double quotes but cmd.exe reads as syntax when
  // the path reaches it unquoted, which is how a path without spaces arrives.
  const CMD_ONLY = [
    ['/srv/Tom & Jerry (v2) [x]/Blink'],
    ['/srv/a;b|c<d>e*f?g#h%i~j=k,l!m^n/Blink'],
  ];

  it.each(CMD_ONLY)('leaves %s alone on macOS and Linux', (value) => {
    for (const host of [linux, darwin]) {
      expect(assertRecipeSafePath(value, 'sketch', host)).toBe(value);
    }
  });

  it.each(CMD_ONLY)('refuses %s on Windows', (value) => {
    expect(() => assertRecipeSafePath(value, 'sketch', win32)).toThrow(EmbeddedError);
  });

  it('says which character, which folder and why, without echoing a control raw', () => {
    let error: unknown;
    try {
      assertRecipeSafePath('/home/user/x"y/Blink', 'libraries entry', linux);
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(EmbeddedError);
    const refusal = error as EmbeddedError;
    expect(refusal.code).toBe('INVALID_ARGUMENT');
    expect(refusal.message).toContain('`libraries entry`');
    expect(refusal.message).toContain('double quote');
    expect(refusal.message).toContain('"x\\"y"');
    expect(refusal.hint).toContain('quote characters');
    expect(refusal.remediation?.join('\n')).toContain('Rename or move');

    let control: EmbeddedError | undefined;
    try {
      assertRecipeSafePath('/home/user/a\nb/Blink', 'sketch', linux);
    } catch (err) {
      control = err as EmbeddedError;
    }
    expect(control?.message).toContain('U+000A');
    expect(control?.message).not.toContain('\n');
  });

  describe('the shell characters, which depend on the host', () => {
    it.each([
      ['an apostrophe', "/home/Jane O'Brien/Blink"],
      ['a dollar sign', '/home/user/$(touch pwned)/Blink'],
      ['a backtick', '/home/user/`touch pwned`/Blink'],
    ])('refuses %s on macOS and Linux, where cores run the path through bash -c', (_why, value) => {
      for (const host of [linux, darwin]) {
        expect(() => assertRecipeSafePath(value, 'buildPath', host)).toThrow(EmbeddedError);
      }
    });

    it.each([
      ['an apostrophe', "C:\\Users\\Jane O'Brien\\Blink"],
      ['a dollar sign', 'C:\\Users\\user\\$Recycle.Bin\\Blink'],
      ['a backtick', 'C:\\Users\\user\\a`b\\Blink'],
    ])('allows %s on Windows, where the same cores use cmd /c', (_why, value) => {
      expect(assertRecipeSafePath(value, 'buildPath', win32)).toBe(value);
    });

    it('refuses the build path a security review used to run calc through cmd /c', () => {
      expect(() =>
        assertRecipeSafePath('C:\\Users\\user\\Arduino\\q,calc,', 'buildPath', win32),
      ).toThrow(/`,`/);
    });

    // Each of these made `cmd /c if not exist C:\x\q<space>ver<space>\...` run ver on
    // Windows 11 in the second review round, because nothing quotes the path for them.
    it.each([
      0x00a0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008,
      0x2009, 0x200a, 0x202f, 0x205f, 0x3000, 0x180e,
    ])('refuses the space U+%x on Windows, which cmd.exe splits on but nothing quotes', (code) => {
      const space = String.fromCodePoint(code);
      const value = `C:\\Users\\user\\q${space}calc${space}\\Blink`;
      let refusal: EmbeddedError | undefined;
      try {
        assertRecipeSafePath(value, 'buildPath', win32);
      } catch (err) {
        refusal = err as EmbeddedError;
      }
      expect(refusal?.code).toBe('INVALID_ARGUMENT');
      expect(refusal?.message).toContain(`U+${code.toString(16).toUpperCase().padStart(4, '0')}`);
      expect(refusal?.message).not.toContain(space);
    });

    it('keeps those spaces usable on macOS and Linux, where arduino-cli and bash split on ASCII only', () => {
      const value = '/home/user/My\u00a0Sketches/Blink';
      expect(assertRecipeSafePath(value, 'sketch', linux)).toBe(value);
    });

    it.each(['&', '|', '<', '>', '^', ',', ';', '=', '(', ')', '%', '!'])(
      'refuses %s on Windows, which cmd.exe reads as syntax in an unquoted path',
      (char) => {
        const value = `C:\\Users\\user\\a${char}b\\Blink`;
        let refusal: EmbeddedError | undefined;
        try {
          assertRecipeSafePath(value, 'buildPath', win32);
        } catch (err) {
          refusal = err as EmbeddedError;
        }
        expect(refusal?.code).toBe('INVALID_ARGUMENT');
        expect(refusal?.hint).toContain('cmd /c');
      },
    );

    it('keeps an ordinary Windows path with spaces usable', () => {
      const value = 'C:\\Users\\Jane Doe\\Documents\\Arduino\\My Blink';
      expect(assertRecipeSafePath(value, 'sketch', win32)).toBe(value);
    });

    it('refuses a path ending in a backslash on macOS and Linux, where it escapes the quote', () => {
      for (const host of [linux, darwin]) {
        expect(() => assertRecipeSafePath('/home/user/a;y\\', 'sketch', host)).toThrow(
          /backslash at the end/,
        );
      }
    });

    it('allows a backslash inside a POSIX path and on Windows, where it is the separator', () => {
      expect(assertRecipeSafePath('/home/user/a\\b/Blink', 'sketch', linux)).toBe(
        '/home/user/a\\b/Blink',
      );
      expect(assertRecipeSafePath('C:\\Users\\user\\Blink\\', 'sketch', win32)).toBe(
        'C:\\Users\\user\\Blink\\',
      );
    });

    // An audit found these become `"` on code page 1252 and ran the split they cause in
    // a child that reads the ANSI command line: `x＂ -wrapper calc ＂y` became four words.
    it.each([0x02ba, 0x030e, 0x201f, 0x2033, 0x2036, 0xff02])(
      'refuses U+%x on Windows, which best-fit turns into a double quote',
      (code) => {
        const quote = String.fromCodePoint(code);
        const value = `C:\\root\\x${quote} -wrapper calc ${quote}y`;
        let refusal: EmbeddedError | undefined;
        try {
          assertRecipeSafePath(value, 'buildPath', win32);
        } catch (err) {
          refusal = err as EmbeddedError;
        }
        expect(refusal?.code).toBe('INVALID_ARGUMENT');
        expect(refusal?.message).toContain('lookalike of `"`');
        expect(refusal?.hint).toContain('best-fit');
      },
    );

    it.each([
      [0xff3c, '\\'],
      [0x2216, '\\'],
      [0x00a5, '\\'],
      [0x20a9, '\\'],
      [0xff06, '&'],
      [0xff5c, '|'],
      [0xff05, '%'],
    ])('refuses U+%x on Windows, a lookalike of %s', (code, target) => {
      const value = `C:\\Users\\user\\a${String.fromCodePoint(code)}b\\Blink`;
      expect(() => assertRecipeSafePath(value, 'sketch', win32)).toThrow(
        `lookalike of \`${target}\``,
      );
    });

    it('keeps lookalikes usable on macOS and Linux, which do no best-fit conversion', () => {
      const value = '/home/user/x\uff02y\uff3cz/Blink';
      for (const host of [linux, darwin]) {
        expect(assertRecipeSafePath(value, 'sketch', host)).toBe(value);
      }
    });

    it('keeps accented names and typographic apostrophes usable on Windows', () => {
      const value = 'C:\\Users\\Jos\u00e9\\Documents\\Arduino\\John\u2019s M\u00fcller sketch';
      expect(assertRecipeSafePath(value, 'sketch', win32)).toBe(value);
    });

    it('names the reason an apostrophe is refused, so the caller knows it is not a typo', () => {
      let refusal: EmbeddedError | undefined;
      try {
        assertRecipeSafePath("/home/Jane O'Brien/Blink", 'sketch', linux);
      } catch (err) {
        refusal = err as EmbeddedError;
      }
      expect(refusal?.hint).toContain('bash -c');
      expect(refusal?.hint).toContain('apostrophe');
    });
  });
});

describe('resolveForRecipe', () => {
  it('refuses a quote before looking at the filesystem', async () => {
    // Nothing exists at this path; a PROJECT_NOT_FOUND here would mean it was resolved first.
    await expect(
      resolveForRecipe(path.join(root, 'nope"', 'x'), [root], { label: 'sketch' }, linux),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('checks the resolved path too, because a link can lead to a folder the caller never named', async () => {
    const linkTarget = path.join(root, "linked'target");
    await fs.mkdir(linkTarget, { recursive: true });
    const link = path.join(root, 'plain-link');
    try {
      await fs.symlink(linkTarget, link, 'junction');
    } catch {
      // Creating a link needs rights some Windows setups do not grant.
      return;
    }
    await expect(resolveForRecipe(link, [root], { label: 'sketch' }, linux)).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    await expect(resolveForRecipe(link, [root], { label: 'sketch' }, win32)).resolves.toBe(
      linkTarget,
    );
  });

  it('keeps the root check, so a clean path outside the roots is still PATH_NOT_ALLOWED', async () => {
    await expect(
      resolveForRecipe(path.dirname(root), [root], { label: 'sketch' }, linux),
    ).rejects.toMatchObject({ code: 'PATH_NOT_ALLOWED' });
  });
});

describe('arduino_compile refuses a path that is not data', () => {
  it.each(QUOTED)('refuses %s as the sketch without starting a process', async (_why, bad) => {
    const h = harness();
    const { envelope } = await call(h, 'arduino_compile', { sketch: bad, fqbn: UNO });
    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
    expect(h.runner.calls).toEqual([]);
  });

  it.each(QUOTED)('refuses %s as buildPath without starting a process', async (_why, bad) => {
    const h = harness();
    const { envelope } = await call(h, 'arduino_compile', {
      sketch,
      fqbn: UNO,
      buildPath: bad,
    });
    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
    expect(envelope.error?.message).toContain('`buildPath`');
    expect(h.runner.calls).toEqual([]);
  });

  it.each(QUOTED)(
    'refuses %s as a libraries entry without starting a process',
    async (_why, bad) => {
      const h = harness();
      const { envelope } = await call(h, 'arduino_compile', {
        sketch,
        fqbn: UNO,
        libraries: [path.join(root, 'fine'), bad],
      });
      expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
      expect(envelope.error?.message).toContain('`libraries entry`');
      expect(h.runner.calls).toEqual([]);
    },
  );

  it.each(CONTROLS)('refuses %s in every field without starting a process', async (_why, char) => {
    const bad = path.join(root, `x${char}y`);
    for (const field of [{ sketch: bad }, { buildPath: bad }, { libraries: [bad] }] as const) {
      const h = harness();
      const { envelope } = await call(h, 'arduino_compile', { sketch, fqbn: UNO, ...field });
      expect(envelope.error?.code, JSON.stringify(field)).toBe('INVALID_ARGUMENT');
      expect(h.runner.calls).toEqual([]);
    }
  });

  it("refuses an apostrophe in a sketch folder's parent on macOS and Linux, and says why", async () => {
    const h = harness();
    const { envelope } = await call(h, 'arduino_compile', { sketch: apostrophe, fqbn: UNO });
    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
    expect(envelope.error?.message).toContain("O'Brien");
    expect(h.runner.calls).toEqual([]);
  });

  it('still builds the vector for a path with spaces, as one argument after --', async () => {
    const runner = baseRunner()
      .on('arduino-cli', ['compile'])
      .reply({ stdout: fixture('compile-blink-ok.json') });
    const h = createHarness({ cliPath, projectRoots: [root], runner });
    const buildPath = path.join(root, 'Build Dir', 'uno');
    const library = path.join(root, 'Jane Doe', 'libs');
    await fs.mkdir(library, { recursive: true });

    const { envelope } = await call(h, 'arduino_compile', {
      sketch: spaced,
      fqbn: UNO,
      buildPath,
      libraries: [library],
    });

    expect(envelope.ok).toBe(true);
    expect(argsMatching(h, 'compile')[0]).toEqual([
      'compile',
      '--fqbn',
      UNO,
      '--build-path',
      buildPath,
      '--libraries',
      library,
      '--json',
      '--no-color',
      '--',
      spaced,
    ]);
  });
});

describe('an apostrophe in a path on Windows', () => {
  it('resolves, and reaches the compile vector as a single argument', async () => {
    const resolved = await resolveForRecipe(apostrophe, [root], { label: 'sketch' }, win32);
    expect(resolved).toBe(apostrophe);
    const argv = compileArgv({ sketch: resolved, fqbn: UNO });
    expect(argv.at(-1)).toBe(apostrophe);
    expect(argv.at(-2)).toBe('--');
  });
});

describe('arduino_upload refuses a path that is not data', () => {
  const upload = { fqbn: UNO, port: 'COM5' };

  it.each(QUOTED)('refuses %s as the sketch, even in a dry run', async (_why, bad) => {
    const h = harness();
    const { envelope } = await call(h, 'arduino_upload', {
      ...upload,
      sketch: bad,
      dryRun: true,
    });
    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
    expect(h.runner.calls).toEqual([]);
  });

  it.each(QUOTED)(
    'refuses %s as buildPath before the board is asked anything',
    async (_why, bad) => {
      const h = harness();
      const { envelope } = await call(h, 'arduino_upload', {
        ...upload,
        sketch,
        buildPath: bad,
      });
      expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
      expect(h.runner.calls).toEqual([]);
    },
  );

  it.each(QUOTED)(
    'refuses %s as a libraries entry before the board is asked anything',
    async (_why, bad) => {
      const h = harness();
      const { envelope } = await call(h, 'arduino_upload', {
        ...upload,
        sketch,
        libraries: [bad],
        dryRun: true,
      });
      expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
      expect(h.runner.calls).toEqual([]);
    },
  );

  it('shows a path with spaces unchanged in the dry run of both commands', async () => {
    const buildDir = path.join(root, 'Build Dir', 'blink');
    const compiled = await fakeBuild(buildDir, spaced);
    const runner = baseRunner()
      .on('arduino-cli', ['board', 'list'])
      .reply({ stdout: fixture('board-list-two-unos.synthetic.json') })
      .on('arduino-cli', ['compile'])
      .reply({ stdout: compiled });
    const h = createHarness({ cliPath, projectRoots: [root], runner });

    const { envelope } = await call(h, 'arduino_upload', {
      sketch: spaced,
      fqbn: UNO,
      port: '/dev/cu.usbmodem1101',
      dryRun: true,
    });

    expect(envelope.data?.compileArgs).toEqual(expect.arrayContaining(['--', spaced]));
    const uploadArgs = envelope.data?.args as string[];
    expect(uploadArgs.at(-1)).toBe(spaced);
    expect(envelope.data?.args).toEqual(expect.arrayContaining(['--build-path', buildDir]));
  });
});

describe('arduino_resolve_libraries refuses a path that is not data', () => {
  it.each(QUOTED)('refuses %s as the sketch without starting a process', async (_why, bad) => {
    const h = harness();
    const { envelope } = await call(h, 'arduino_resolve_libraries', { sketch: bad, fqbn: UNO });
    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
    expect(h.runner.calls).toEqual([]);
  });
});

describe('ArduinoCli, behind the tools', () => {
  async function cliOf(h: ReturnType<typeof harness>) {
    return (await new ArduinoRuntime(h.ctx).require()).cli;
  }

  it('refuses a quoted path handed to it directly, so a future caller cannot skip the check', async () => {
    const h = harness();
    const cli = await cliOf(h);
    const discovery = h.runner.calls.length;

    await expect(cli.compile({ sketch: `${root}/a"b`, fqbn: UNO })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    await expect(
      cli.compile({ sketch, fqbn: UNO, buildPath: `${root}/a"b` }),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(
      cli.compile({ sketch, fqbn: UNO, libraries: [`${root}/a"b`] }),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(cli.buildPathFor(`${root}/a"b`, UNO)).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    await expect(cli.upload({ sketch: `${root}/a"b`, fqbn: UNO })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });

    expect(h.runner.calls).toHaveLength(discovery);
  });
});
