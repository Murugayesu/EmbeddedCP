/**
 * Compiling and uploading.
 *
 * These two are where a wrong argument vector has consequences, so every flag is
 * pinned, and every guard that must stop a run before it starts is checked by
 * asserting that no subprocess was started at all.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeDirLink } from '../../../helpers/dir-link.js';
import type { Harness } from './helpers.js';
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

let root: string;
let outside: string;
let sketch: string;
let cliPath: string;
let buildDir: string;
/** A successful compile envelope reporting `buildDir`; upload compiles first by default. */
let compiled: string;

beforeAll(async () => {
  root = await tempDir('embedded-mcp-tools-');
  outside = await tempDir('embedded-mcp-tools-outside-');
  cliPath = await makeFakeCli(root);

  sketch = path.join(root, 'Blink');
  await fs.mkdir(sketch, { recursive: true });
  await fs.copyFile(
    new URL('../../../fixtures/sketches/Blink/Blink.ino', import.meta.url),
    path.join(sketch, 'Blink.ino'),
  );

  buildDir = path.join(root, 'build-blink');
  compiled = await fakeBuild(buildDir, sketch);

  await fs.mkdir(path.join(outside, 'Elsewhere'), { recursive: true });
  await fs.writeFile(path.join(outside, 'Elsewhere', 'Elsewhere.ino'), 'void setup(){}\n');
});

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
  await fs.rm(outside, { recursive: true, force: true });
});

function harness(reply?: (runner: ReturnType<typeof baseRunner>) => void): Harness {
  const runner = baseRunner();
  reply?.(runner);
  return createHarness({ cliPath, projectRoots: [root], runner });
}

describe('arduino_compile', () => {
  it('builds the full compile vector with the sketch last, after --', async () => {
    const h = harness((r) =>
      r.on('arduino-cli', ['compile']).reply({ stdout: fixture('compile-blink-ok.json') }),
    );
    const buildPath = path.join(root, 'build', 'uno');
    const { envelope } = await call(h, 'arduino_compile', {
      sketch,
      fqbn: 'arduino:avr:uno',
      buildPath,
      warnings: 'all',
      exportBinaries: true,
      clean: true,
      libraries: [root],
    });

    expect(argsMatching(h, 'compile')[0]).toEqual([
      'compile',
      '--fqbn',
      'arduino:avr:uno',
      '--build-path',
      buildPath,
      '--warnings',
      'all',
      '--export-binaries',
      '--clean',
      '--libraries',
      root,
      '--json',
      '--no-color',
      '--',
      sketch,
    ]);
    expect(envelope.ok).toBe(true);
    expect(envelope.data?.success).toBe(true);
  });

  it('returns diagnostics with file, line and column for a failed build', async () => {
    const h = harness((r) =>
      r
        .on('arduino-cli', ['compile'])
        .reply({ code: 1, stdout: fixture('compile-syntax-error.json') }),
    );
    const { envelope, summary } = await call(h, 'arduino_compile', {
      sketch,
      fqbn: 'arduino:avr:uno',
    });

    expect(envelope.ok).toBe(true);
    expect(envelope.data?.success).toBe(false);
    expect(envelope.data?.errors).toBe(1);
    const diagnostics = envelope.data?.diagnostics as Array<{ line: number; column: number }>;
    expect(diagnostics[0]?.line).toBe(7);
    expect(diagnostics[0]?.column).toBe(3);
    expect(summary).toContain('FAILED');
    expect(summary).toContain('CompileError.ino:7:3');
  });

  it('lists the binaries the build left behind', async () => {
    const buildPath = path.join(root, 'artefacts');
    await fs.mkdir(buildPath, { recursive: true });
    await fs.writeFile(path.join(buildPath, 'Blink.ino.hex'), ':00000001FF\n');
    await fs.writeFile(path.join(buildPath, 'Blink.ino.elf'), '\x7fELF');
    await fs.writeFile(path.join(buildPath, 'compile_commands.json'), '[]');

    const envelopeJson = fixture('compile-blink-ok.json').replace(
      '"build_path": "<BUILD>/build/blink"',
      `"build_path": ${JSON.stringify(buildPath)}`,
    );
    const h = harness((r) => r.on('arduino-cli', ['compile']).reply({ stdout: envelopeJson }));
    const { envelope } = await call(h, 'arduino_compile', { sketch, fqbn: 'arduino:avr:uno' });

    expect(envelope.data?.artifacts).toEqual([
      path.join(buildPath, 'Blink.ino.elf'),
      path.join(buildPath, 'Blink.ino.hex'),
    ]);
  });

  it('refuses a sketch outside the allowed roots with PATH_NOT_ALLOWED', async () => {
    const h = harness((r) => r.on('arduino-cli', ['compile']).reply({ stdout: '{}' }));
    const { envelope } = await call(h, 'arduino_compile', {
      sketch: path.join(outside, 'Elsewhere'),
      fqbn: 'arduino:avr:uno',
    });
    expect(envelope.error?.code).toBe('PATH_NOT_ALLOWED');
    expect(argsMatching(h, 'compile')).toHaveLength(0);
  });

  it('refuses a symlink inside a root that points outside it', async () => {
    const link = path.join(root, 'linked-sketch');
    await fs.rm(link, { force: true });
    await makeDirLink(path.join(outside, 'Elsewhere'), link);

    const h = harness((r) => r.on('arduino-cli', ['compile']).reply({ stdout: '{}' }));
    const { envelope } = await call(h, 'arduino_compile', {
      sketch: link,
      fqbn: 'arduino:avr:uno',
    });
    expect(envelope.error?.code).toBe('PATH_NOT_ALLOWED');
    expect(argsMatching(h, 'compile')).toHaveLength(0);
  });

  it('fails with NO_ALLOWED_ROOTS when no project directory is configured', async () => {
    const h = createHarness({ cliPath, projectRoots: [], runner: baseRunner() });
    const { envelope } = await call(h, 'arduino_compile', { sketch, fqbn: 'arduino:avr:uno' });
    expect(envelope.error?.code).toBe('NO_ALLOWED_ROOTS');
    expect(envelope.error?.remediation?.join('\n')).toContain('EMBEDDED_MCP_PROJECT_ROOTS');
  });
});

describe('arduino_upload', () => {
  const withBoards = (r: ReturnType<typeof baseRunner>) =>
    r
      .on('arduino-cli', ['board', 'list'])
      .reply({ stdout: fixture('board-list-two-unos.synthetic.json') })
      .on('arduino-cli', ['compile'])
      .reply({ stdout: compiled })
      .on('arduino-cli', ['upload'])
      .reply({ stdout: '' });

  it('builds the upload vector with the compiled build path, the port, and the sketch after --', async () => {
    const h = harness(withBoards);
    await call(h, 'arduino_upload', {
      sketch,
      fqbn: 'arduino:avr:uno',
      port: '/dev/cu.usbmodem1101',
      verify: true,
      programmer: 'atmel_ice',
      // A programmer upload can erase the bootloader, so it is confirmed.
      confirm: true,
    });
    expect(argsMatching(h, 'upload')[0]).toEqual([
      'upload',
      '--fqbn',
      'arduino:avr:uno',
      '--port',
      '/dev/cu.usbmodem1101',
      '--programmer',
      'atmel_ice',
      '--verify',
      '--build-path',
      buildDir,
      '--json',
      '--no-color',
      '--',
      sketch,
    ]);
  });

  it('never chooses a port for a real upload, even when exactly one board matches', async () => {
    const h = harness(withBoards);
    const { envelope } = await call(h, 'arduino_upload', { sketch, fqbn: 'esp32:esp32:esp32' });

    expect(envelope.ok).toBe(false);
    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
    expect(envelope.error?.message).toContain('will not choose one');
    expect(envelope.error?.remediation?.join('\n')).toContain('port: "/dev/cu.usbserial-0001"');
    expect(envelope.error?.details?.candidates).toEqual([
      expect.objectContaining({ port: '/dev/cu.usbserial-0001' }),
    ]);
    // Refused before anything else happened: no build, and certainly no upload.
    expect(argsMatching(h, 'compile')).toHaveLength(0);
    expect(argsMatching(h, 'upload')).toHaveLength(0);
  });

  it('lets a dry run show the one candidate, labelled as a suggestion', async () => {
    const h = harness(withBoards);
    const { envelope, summary } = await call(h, 'arduino_upload', {
      sketch,
      fqbn: 'esp32:esp32:esp32',
      dryRun: true,
    });

    expect(envelope.data?.executed).toBe(false);
    expect(envelope.data?.port).toBe('/dev/cu.usbserial-0001');
    expect(envelope.data?.portSource).toBe('suggested');
    expect(summary).toContain('SUGGESTED port, not chosen');
    expect(summary).toContain('A real upload will not use it unless it is passed as `port`');
    expect(argsMatching(h, 'upload')).toHaveLength(0);
  });

  it('matches an FQBN that carries board options against the detected base FQBN', async () => {
    const h = harness(withBoards);
    const { envelope } = await call(h, 'arduino_upload', {
      sketch,
      fqbn: 'esp32:esp32:esp32:FlashFreq=80',
      dryRun: true,
    });
    expect(envelope.data?.port).toBe('/dev/cu.usbserial-0001');
  });

  it('fails with PORT_AMBIGUOUS, listing candidates, when two boards match', async () => {
    const h = harness(withBoards);
    const { envelope } = await call(h, 'arduino_upload', { sketch, fqbn: 'arduino:avr:uno' });

    expect(envelope.error?.code).toBe('PORT_AMBIGUOUS');
    expect(envelope.error?.remediation?.join('\n')).toContain('/dev/cu.usbmodem1101');
    expect(envelope.error?.remediation?.join('\n')).toContain('/dev/cu.usbmodem1201');
    expect(envelope.error?.details?.candidates).toHaveLength(2);
    expect(argsMatching(h, 'upload')).toHaveLength(0);
  });

  it('fails with PORT_NOT_FOUND when nothing matches and no port was given', async () => {
    const h = harness((r) =>
      r.on('arduino-cli', ['board', 'list']).reply({ stdout: fixture('board-list-no-board.json') }),
    );
    const { envelope } = await call(h, 'arduino_upload', { sketch, fqbn: 'arduino:avr:uno' });
    expect(envelope.error?.code).toBe('PORT_NOT_FOUND');
    expect(argsMatching(h, 'upload')).toHaveLength(0);
  });

  it('resolves the whole plan but runs nothing on a dry run', async () => {
    const h = harness(withBoards);
    const { envelope, summary } = await call(h, 'arduino_upload', {
      sketch,
      fqbn: 'arduino:avr:uno',
      port: '/dev/cu.usbmodem1101',
      dryRun: true,
    });

    expect(envelope.data?.executed).toBe(false);
    expect(envelope.data?.args).toEqual([
      'upload',
      '--fqbn',
      'arduino:avr:uno',
      '--port',
      '/dev/cu.usbmodem1101',
      '--build-path',
      buildDir,
      '--json',
      '--no-color',
      '--',
      sketch,
    ]);
    expect(envelope.data?.compileArgs).toEqual([
      'compile',
      '--fqbn',
      'arduino:avr:uno',
      '--json',
      '--no-color',
      '--',
      sketch,
    ]);
    expect(summary).toContain('Nothing was written to the board');
    expect(argsMatching(h, 'upload')).toHaveLength(0);
    // Only the build directory was looked up; nothing was compiled.
    expect(argsMatching(h, 'compile').map((a) => a.includes('--show-properties'))).toEqual([true]);
  });

  it('rejects a port that could be read as a flag', async () => {
    const h = harness(withBoards);
    const { envelope } = await call(h, 'arduino_upload', {
      sketch,
      fqbn: 'arduino:avr:uno',
      port: '--input-file=/etc/passwd',
    });
    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
    expect(argsMatching(h, 'upload')).toHaveLength(0);
  });
});
