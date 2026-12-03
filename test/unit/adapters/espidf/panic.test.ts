/**
 * Decoding a crash. The addr2line output and the addresses are real, from ELFs
 * built here for esp32 and esp32c3 (test/fixtures/esp-idf/5.5.5/win32/decode). The
 * panic text around them is written to ESP-IDF's print format, because no chip
 * has crashed for these tests: see the fixture README.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseAddr2line, parsePanic } from '../../../../src/adapters/espidf/parse-panic.js';
import { addr2lineSpec } from '../../../../src/adapters/espidf/specs.js';
import { buildOsInfo } from '../../../../src/core/os/platform.js';
import { FakeProcessRunner } from '../../../helpers/fake-runner.js';
import { call, idfFixture, makeStub } from './helpers.js';
import type { ToolWorld } from './tool-harness.js';
import { createWorld, destroyWorld, setupTools } from './tool-harness.js';

const xtensaPanic = idfFixture('decode/esp32-panic.txt');
const riscvPanic = idfFixture('decode/esp32c3-panic.txt');

describe('finding addresses in a panic', () => {
  it('reads an Xtensa backtrace, skipping the window bits in A0', () => {
    const report = parsePanic(xtensaPanic);
    expect(report.reason).toBe("Core 0 panic'ed (LoadProhibited)");
    expect(report.corrupted).toBe(true);
    expect(report.addresses.map((a) => a.source)).toEqual(['pc', 'backtrace']);
  });

  it('reads RISC-V registers and code-like words from the stack dump', () => {
    const report = parsePanic(
      [
        "Guru Meditation Error: Core  0 panic'ed (Load access fault). Exception was unhandled.",
        '',
        'Core  0 register dump:',
        'MEPC    : 0x42005338  RA      : 0x4200e16c  SP      : 0x3fc8c000  GP      : 0x3fc8ae00',
        'S0/FP   : 0x00000000  S1      : 0x00000000  A0      : 0x42000123  A1      : 0x00000000',
        '',
        'Stack memory:',
        '3fc8c000: 0x00000000 0x42001111 0x3fc8c020 0xa5a5a5a5 0x00000000 0x00000000 0x00000000 0x00000000',
        '',
      ].join('\r\n'),
    );
    expect(report.addresses).toEqual([
      { address: '0x42005338', source: 'pc' },
      { address: '0x4200e16c', source: 'ra' },
      { address: '0x42001111', source: 'stack' },
    ]);
  });

  it('takes the reason from an abort or assert too', () => {
    expect(parsePanic('abort() was called at PC 0x400d1234 on core 0').reason).toContain('abort');
    expect(parsePanic('abort() was called at PC 0x400d1234 on core 0').addresses).toEqual([
      { address: '0x400d1234', source: 'pc' },
    ]);
    expect(parsePanic('assert failed: app_main main.c:12 (x == 1)').reason).toContain('main.c:12');
  });

  it('reads the hash of the firmware that crashed', () => {
    expect(parsePanic('ELF file SHA256: 28E43B4D0C3BC370').elfSha256Prefix).toBe(
      '28e43b4d0c3bc370',
    );
    expect(parsePanic('I (10) app_init: ELF file SHA256:  28e43b4d...').elfSha256Prefix).toBe(
      '28e43b4d',
    );
  });

  it('repeats no address, and stops at a sane number', () => {
    const line = Array.from(
      { length: 200 },
      (_, i) => `0x${(0x400d0000 + (i % 100) * 4).toString(16)}:0x3ffb5f00`,
    ).join(' ');
    expect(parsePanic(`Backtrace: ${line}`).addresses).toHaveLength(64);
    expect(
      parsePanic(`Backtrace: 0x400d0000:0x3ffb5f00 0x400d0000:0x3ffb5f20`).addresses,
    ).toHaveLength(1);
  });

  it('finds nothing in ordinary log output', () => {
    const report = parsePanic('I (312) main_task: Started on CPU0\nHello world!\n');
    expect(report.reason).toBeUndefined();
    expect(report.addresses).toEqual([]);
  });
});

describe('reading addr2line', () => {
  it('reads what the real tool printed for both families', () => {
    const xtensa = parsePanic(xtensaPanic).addresses;
    const frames = parseAddr2line(idfFixture('decode/esp32-addr2line.stdout.txt'), xtensa);
    expect(frames[0]?.function).toBe('app_main');
    expect(frames[0]?.file).toMatch(/hello_world_main\.c$/);
    expect(frames[0]?.line).toBe(18);
    expect(frames[1]?.function).toBe('main_task');
    const riscv = parsePanic(riscvPanic).addresses;
    const risc = parseAddr2line(idfFixture('decode/esp32c3-addr2line.stdout.txt'), riscv);
    expect(risc.map((f) => f.function)).toEqual(['app_main', 'main_task']);
  });

  it('keeps inlined calls, and frames with no symbol', () => {
    const addresses = [
      { address: '0x400d1000', source: 'pc' as const },
      { address: '0x40001000', source: 'backtrace' as const },
    ];
    const frames = parseAddr2line(
      [
        '0x400d1000: helper at C:/p/main/a.c:10',
        ' (inlined by) app_main at C:/p/main/a.c:22',
        '0x40001000: ?? ??:0',
      ].join('\n'),
      addresses,
    );
    expect(frames[0]?.inlined).toEqual([{ function: 'app_main', file: 'C:/p/main/a.c', line: 22 }]);
    expect(frames[1]?.function).toBeUndefined();
    expect(frames[1]?.source).toBe('backtrace');
  });
});

describe('finding addr2line on each platform', () => {
  it.each([
    ['win32', 'C:\\Users\\user\\AppData\\Local\\Arduino15', '.exe'],
    ['linux', '/home/user/.arduino15', ''],
    ['darwin', '/home/user/Library/Arduino15', ''],
  ] as const)('%s', (platform, arduino, exe) => {
    const os = buildOsInfo(platform, {
      homeDir: platform === 'win32' ? 'C:\\Users\\user' : '/home/user',
      env: {},
    });
    const spec = addr2lineSpec('riscv', []);
    const roots = spec.versionedCandidates?.(os) ?? [];
    expect(roots.some((r) => r.root.includes('riscv32-esp-elf'))).toBe(true);
    const fromArduino = roots.find((r) => r.root.startsWith(arduino));
    expect(fromArduino?.root).toContain('esp-rv32');
    expect(fromArduino?.binaryNames).toEqual([`riscv32-esp-elf-addr2line${exe}`]);
  });

  it('tries both spellings of the Xtensa toolchain', () => {
    const names = addr2lineSpec('xtensa', []).binaryNames;
    expect(names).toContain('xtensa-esp-elf-addr2line');
    expect(names).toContain('xtensa-esp32-elf-addr2line');
  });
});

describe('esp_decode_backtrace', () => {
  let world: ToolWorld;
  let elf: string;
  let sha: string;
  let addr2line: string;

  /** A stand-in ELF: right magic and machine type, which is all the tool reads. */
  const elfBytes = (machine: number) => {
    const head = Buffer.alloc(64);
    head.set([0x7f, 0x45, 0x4c, 0x46], 0);
    head.writeUInt16LE(machine, 18);
    return head;
  };

  beforeAll(async () => {
    world = await createWorld('espidf-panic-');
    elf = path.join(world.root, 'firmware.elf');
    const bytes = elfBytes(94);
    await fs.writeFile(elf, bytes);
    sha = createHash('sha256').update(bytes).digest('hex');
    addr2line = await makeStub(
      world.stubs,
      process.platform === 'win32' ? 'xtensa-esp-elf-addr2line.exe' : 'xtensa-esp-elf-addr2line',
    );
  });

  afterAll(async () => {
    await destroyWorld(world);
  });

  const harness = () => {
    const runner = new FakeProcessRunner()
      .on(addr2line, ['--version'])
      .reply({ stdout: 'GNU addr2line (crosstool-NG esp-14.2.0) 2.43.1\n' })
      .on(addr2line, ['-pfiaC'])
      .reply({ stdout: idfFixture('decode/esp32-addr2line.stdout.txt') });
    const h = setupTools(world, { runner });
    const script = h.files.files.get(h.layout.activationScript);
    h.files.set(
      h.layout.activationScript,
      (script?.text ?? '').replace('$env:PATH = "', `$env:PATH = "${world.stubs};`),
    );
    return h;
  };

  it('names each frame from the ELF, using the argv it was built with', async () => {
    const h = harness();
    const { envelope, summary } = await call(h, 'esp_decode_backtrace', { text: xtensaPanic, elf });
    expect(envelope.ok).toBe(true);
    expect(envelope.data?.arch).toBe('xtensa');
    const args = h.runner.calls.find((c) => c.args[0] === '-pfiaC')?.args;
    expect(args?.slice(0, 3)).toEqual(['-pfiaC', '-e', elf]);
    expect(summary).toContain('app_main');
    expect(summary).toContain('hello_world_main.c:18');
    expect(summary).toContain('stack itself was corrupted');
  });

  it('trusts the ELF when the firmware reports the same hash', async () => {
    const text = xtensaPanic.replace(
      /ELF file SHA256: \w+/,
      `ELF file SHA256: ${sha.slice(0, 16)}`,
    );
    const { envelope } = await call(harness(), 'esp_decode_backtrace', { text, elf });
    expect(envelope.data?.elfMatches).toBe(true);
  });

  it('warns when the ELF is not the build that crashed', async () => {
    const text = xtensaPanic.replace(/ELF file SHA256: \w+/, 'ELF file SHA256: deadbeefdeadbeef');
    const { envelope, summary } = await call(harness(), 'esp_decode_backtrace', { text, elf });
    expect(envelope.data?.elfMatches).toBe(false);
    expect(summary).toContain('not the one the crashed firmware was built from');
  });

  it('answers without a toolchain when there is nothing to decode', async () => {
    const h = harness();
    const { envelope, summary } = await call(h, 'esp_decode_backtrace', {
      text: 'Hello world',
      elf,
    });
    expect(envelope.ok).toBe(true);
    expect(summary).toContain('No panic reason');
    expect(h.runner.calls.some((c) => c.args[0] === '-pfiaC')).toBe(false);
  });

  it('refuses a .bin, which has no symbols to read', async () => {
    const bin = path.join(world.root, 'firmware.bin');
    await fs.writeFile(bin, Buffer.alloc(64, 0xe9));
    const { envelope } = await call(harness(), 'esp_decode_backtrace', {
      text: xtensaPanic,
      elf: bin,
    });
    expect(envelope.error?.code).toBe('ARTIFACT_INVALID');
  });

  it('refuses an ELF for some other CPU', async () => {
    const arm = path.join(world.root, 'arm.elf');
    await fs.writeFile(arm, elfBytes(40));
    const { envelope } = await call(harness(), 'esp_decode_backtrace', {
      text: xtensaPanic,
      elf: arm,
    });
    expect(envelope.error?.code).toBe('ARTIFACT_INVALID');
  });

  it('refuses a path outside the project roots', async () => {
    const { envelope } = await call(harness(), 'esp_decode_backtrace', {
      text: xtensaPanic,
      elf: path.join(world.stubs, 'esptool.exe'),
    });
    expect(envelope.error?.code).toBe('PATH_NOT_ALLOWED');
  });

  it('finds the ELF of a project from its build description', async () => {
    await fs.writeFile(path.join(world.build, 'hello_world.elf'), elfBytes(94));
    await fs.writeFile(
      path.join(world.build, 'project_description.json'),
      JSON.stringify({ app_elf: 'hello_world.elf', target: 'esp32' }),
    );
    const { envelope } = await call(harness(), 'esp_decode_backtrace', {
      text: xtensaPanic,
      project: world.project,
    });
    expect(envelope.data?.elf).toBe(path.join(world.build, 'hello_world.elf'));
  });

  it('does not follow an ELF name out of the build directory', async () => {
    await fs.writeFile(
      path.join(world.build, 'project_description.json'),
      JSON.stringify({ app_elf: '../../outside.elf' }),
    );
    const { envelope } = await call(harness(), 'esp_decode_backtrace', {
      text: xtensaPanic,
      project: world.project,
    });
    expect(envelope.error?.code).toBe('ARTIFACT_INVALID');
  });

  it('does not follow a symlinked ELF path out of the build directory', async (ctx) => {
    const outside = path.join(world.root, 'outside-elf-dir');
    await fs.mkdir(outside, { recursive: true });
    const secret = path.join(outside, 'secret.elf');
    await fs.writeFile(secret, elfBytes(94));
    const link = path.join(world.build, 'secret.elf');
    await fs.rm(link, { force: true });
    try {
      await fs.symlink(secret, link, 'file');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EPERM') {
        ctx.skip('This host cannot create file symlinks without extra rights.');
      }
      throw err;
    }
    await fs.writeFile(
      path.join(world.build, 'project_description.json'),
      JSON.stringify({ app_elf: 'secret.elf' }),
    );
    const { envelope } = await call(harness(), 'esp_decode_backtrace', {
      text: xtensaPanic,
      project: world.project,
    });
    expect(envelope.error?.code).toBe('ARTIFACT_INVALID');
  });

  it('needs exactly one of project and elf', async () => {
    const { envelope } = await call(harness(), 'esp_decode_backtrace', { text: xtensaPanic });
    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
  });
});
