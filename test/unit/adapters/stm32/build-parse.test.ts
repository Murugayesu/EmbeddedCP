import fs from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  findArtifacts,
  parseBuildLog,
  parseConfigurations,
  readCubeIdeProject,
} from '../../../../src/adapters/stm32/build.js';
import { isEmbeddedError } from '../../../../src/core/errors.js';
import { ideFixture, tempDir } from './helpers.js';

const CONFIG_DIR =
  'C:\\Users\\USER\\STM32\\fw\\Projects\\STM32F401RE-Nucleo\\Examples\\GPIO\\GPIO_IOToggle\\STM32CubeIDE\\Debug';
const MAIN_C =
  'C:\\Users\\USER\\STM32\\fw\\Projects\\STM32F401RE-Nucleo\\Examples\\GPIO\\GPIO_IOToggle\\Src\\main.c';
const win = path.win32;

describe('parseBuildLog against real STM32CubeIDE 1.19.0 output', () => {
  it('reads a clean build: no diagnostics, the CDT tally and the size table', () => {
    const log = parseBuildLog(ideFixture('build-ok-first-import.stdout.txt'), '', CONFIG_DIR, win);
    expect(log.diagnostics).toEqual([]);
    expect(log.reported).toEqual({ failed: false, errors: 0, warnings: 0 });
    expect(log.size).toEqual({
      text: 5848,
      data: 12,
      bss: 1588,
      flashBytes: 5860,
      ramBytes: 1600,
    });
    expect(log.noProjectMatched).toBe(false);
  });

  it('turns a compile error and a warning in a linked source into located diagnostics', () => {
    const log = parseBuildLog(
      ideFixture('build-compile-error.stdout.txt'),
      ideFixture('build-compile-error.stderr.txt'),
      CONFIG_DIR,
      win,
    );
    const nonNotes = log.diagnostics.filter((d) => d.severity !== 'note');
    expect(nonNotes).toEqual([
      {
        severity: 'error',
        message: "'undeclared_symbol' undeclared (first use in this function)",
        file: MAIN_C,
        line: 49,
        column: 19,
      },
      {
        severity: 'warning',
        message: "unused variable 'unused_var' [-Wunused-variable]",
        file: MAIN_C,
        line: 49,
        column: 7,
      },
    ]);
    expect(log.reported).toEqual({ failed: true, errors: 2, warnings: 1 });
  });

  it('reports an undefined reference at its source line, and not again as collect2', () => {
    const log = parseBuildLog(ideFixture('build-link-error.stdout.txt'), '', CONFIG_DIR, win);
    expect(log.diagnostics).toEqual([
      {
        severity: 'error',
        message: "undefined reference to `missing_function'",
        file: MAIN_C,
        line: 62,
        code: 'LINK',
      },
    ]);
  });

  it('resolves a relative path against the configuration directory', () => {
    const log = parseBuildLog(
      "../Core/Src/main.c:10:5: error: expected ';' before '}' token",
      '',
      CONFIG_DIR,
      win,
    );
    expect(log.diagnostics[0]?.file).toBe(
      'C:\\Users\\USER\\STM32\\fw\\Projects\\STM32F401RE-Nucleo\\Examples\\GPIO\\GPIO_IOToggle\\STM32CubeIDE\\Core\\Src\\main.c',
    );
  });

  it('flags a flash overflow from the linker as SIZE_OVERFLOW', () => {
    const log = parseBuildLog(
      "c:/st/.../bin/ld.exe: app.elf section `.text' will not fit in region `FLASH'\nc:/st/.../bin/ld.exe: region `FLASH' overflowed by 1024 bytes\ncollect2.exe: error: ld returned 1 exit status",
      '',
      CONFIG_DIR,
      win,
    );
    expect(log.diagnostics.map((d) => d.code)).toEqual(['LINK', 'SIZE_OVERFLOW']);
  });

  it('notices the builder skipping an unknown project, which it does with exit 0', () => {
    const log = parseBuildLog('', ideFixture('build-no-project.stderr.txt'), CONFIG_DIR, win);
    expect(log.noProjectMatched).toBe(true);
  });
});

describe('CubeIDE project metadata', () => {
  let root: string;
  const cproject = `<?xml version="1.0"?><cproject>
  <configuration artifactExtension="elf" artifactName="\${ProjName}" buildArtefactType="exe" id="a" name="Debug" parent="x">
  <configuration artifactExtension="elf" artifactName="\${ProjName}" id="b" name="Release" parent="y">
  <configuration configurationName="Debug"><resource/></configuration>
</cproject>`;

  beforeAll(async () => {
    root = await tempDir('embedded-mcp-stm32-project-');
    const ide = path.join(root, 'Blink', 'STM32CubeIDE');
    await fs.mkdir(path.join(ide, 'Debug'), { recursive: true });
    await fs.writeFile(
      path.join(ide, '.project'),
      '<?xml version="1.0"?>\n<projectDescription>\n\t<name>Blink</name>\n</projectDescription>\n',
    );
    await fs.writeFile(path.join(ide, '.cproject'), cproject);
    await fs.writeFile(path.join(ide, 'Debug', 'Blink.elf'), 'x');
    await fs.writeFile(path.join(ide, 'Debug', 'Blink.map'), 'x');
    await fs.writeFile(path.join(ide, 'Debug', 'Blink.hex'), 'x');
    await fs.mkdir(path.join(root, 'Bare'), { recursive: true });
    await fs.writeFile(
      path.join(root, 'Bare', '.project'),
      '<projectDescription><name>Bare</name></projectDescription>',
    );
  });

  afterAll(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('lists build configurations, ignoring tags that only reference one', () => {
    expect(parseConfigurations(cproject).map((c) => c.name)).toEqual(['Debug', 'Release']);
  });

  it('finds the IDE project in the STM32CubeIDE subfolder CubeMX generates', async () => {
    const project = await readCubeIdeProject(path.join(root, 'Blink'), path);
    expect(project.name).toBe('Blink');
    expect(project.dir).toBe(path.join(root, 'Blink', 'STM32CubeIDE'));
  });

  it('accepts the path of the .project file itself', async () => {
    const file = path.join(root, 'Blink', 'STM32CubeIDE', '.project');
    expect((await readCubeIdeProject(file, path)).name).toBe('Blink');
  });

  it('refuses an Eclipse project that is not a managed build', async () => {
    const err = await readCubeIdeProject(path.join(root, 'Bare'), path).catch((e: unknown) => e);
    expect(isEmbeddedError(err, 'UNSUPPORTED_PROJECT')).toBe(true);
  });

  it('refuses a folder that is no project at all, pointing at make for Makefile projects', async () => {
    const err = await readCubeIdeProject(root, path).catch((e: unknown) => e);
    expect(isEmbeddedError(err, 'UNSUPPORTED_PROJECT')).toBe(true);
    expect(isEmbeddedError(err) && err.remediation?.join(' ')).toContain('make');
  });

  it('lists firmware in the configuration directory with the .elf first', async () => {
    const found = await findArtifacts(path.join(root, 'Blink', 'STM32CubeIDE', 'Debug'), path);
    expect(found.map((f) => path.basename(f))).toEqual(['Blink.elf', 'Blink.hex']);
  });

  it.each(['../evil', 'a/b', 'a\\b', '..', '.'])(
    'refuses a .project whose <name> is %s',
    async (badName) => {
      const dir = await tempDir('embedded-mcp-stm32-badname-');
      try {
        await fs.writeFile(
          path.join(dir, '.project'),
          `<projectDescription><name>${badName}</name></projectDescription>`,
        );
        await fs.writeFile(path.join(dir, '.cproject'), cproject);
        const err = await readCubeIdeProject(dir, path).catch((e: unknown) => e);
        expect(isEmbeddedError(err, 'UNSUPPORTED_PROJECT')).toBe(true);
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );
});
