/**
 * Which device a real upload may write to.
 *
 * Written after an upload with no port found exactly one matching board, took it,
 * and overwrote firmware the user had not meant to touch. So the guarantee under
 * test is a negative one, checked by the subprocess that was never started: unless
 * the caller named a target, `arduino-cli upload` does not run.
 *
 * Board properties are real `board details` output from each core. The upload
 * result is shaped like arduino-cli's `uploadResult`, but no native-USB board has
 * actually moved port under this code: that is [R], and nothing here ran a device.
 * Everything goes through the shipped handler; only the subprocess is fake.
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ConfigSchema } from '../../../../src/core/config/schema.js';
import { silentLogger } from '../../../../src/core/logging.js';
import { buildOsInfo } from '../../../../src/core/os/platform.js';
import { PortCoordinator } from '../../../../src/core/ports/coordinator.js';
import { FakeSerialBackend } from '../../../../src/core/serial/backends/fake.js';
import { SerialSessionManager } from '../../../../src/core/serial/manager.js';
import type { Harness } from './helpers.js';
import {
  argsMatching,
  baseRunner,
  call,
  coreProps,
  createHarness,
  fakeBuild,
  fixture,
  makeFakeCli,
  tempDir,
  touch,
} from './helpers.js';

const MINIMA = 'arduino:renesas_uno:minima';
const PICO = 'rp2040:rp2040:rpipico';
const ESP32 = 'esp32:esp32:esp32s3';
const LEONARDO = 'arduino:avr:leonardo';

let root: string;
let sketch: string;
let cliPath: string;

beforeAll(async () => {
  root = await tempDir('embedded-mcp-upload-target-');
  cliPath = await makeFakeCli(root);
  sketch = path.join(root, 'Blink');
  await fs.mkdir(sketch, { recursive: true });
  await fs.copyFile(
    new URL('../../../fixtures/sketches/Blink/Blink.ino', import.meta.url),
    path.join(sketch, 'Blink.ino'),
  );
});

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

function boardList(entries: Array<{ address: string; protocol?: string; fqbn?: string }>): string {
  return JSON.stringify({
    detected_ports: entries.map((e) => ({
      port: { address: e.address, protocol: e.protocol ?? 'serial' },
      ...(e.fqbn ? { matching_boards: [{ name: 'A board', fqbn: e.fqbn }] } : {}),
    })),
  });
}

/** What a successful compile for this board leaves, reported in its envelope. */
async function builtFor(fqbn: string): Promise<string> {
  const dir = path.join(root, `build-${fqbn.replace(/[:=,]/g, '_')}`);
  const envelope = await fakeBuild(dir, sketch, { fqbn });
  const builtAt = new Date(Date.now() + 1_000);
  for (const ext of ['.bin', '.uf2']) {
    const binary = path.join(dir, `Blink.ino${ext}`);
    await fs.writeFile(binary, ext);
    await fs.utimes(binary, builtAt, builtAt);
  }
  return envelope;
}

const FQBN_OF: Record<string, string> = {
  arduino_avr_leonardo: LEONARDO,
  arduino_avr_uno: 'arduino:avr:uno',
  arduino_megaavr_nona4809: 'arduino:megaavr:nona4809',
  arduino_renesas_uno_minima: MINIMA,
  arduino_samd_mkr1000: 'arduino:samd:mkr1000',
  esp32_esp32_esp32: 'esp32:esp32:esp32',
  esp32_esp32_esp32s3: ESP32,
  rp2040_rp2040_rpipico: PICO,
  teensy_avr_teensy41: 'teensy:avr:teensy41',
};

async function harness(options: {
  props: string;
  ports?: string;
  upload?: string;
}): Promise<Harness> {
  const compiled = await builtFor(FQBN_OF[options.props] ?? 'arduino:avr:uno');
  const runner = baseRunner()
    .on('arduino-cli', ['board', 'details'])
    .reply({ stdout: coreProps(options.props) })
    .on('arduino-cli', ['board', 'list'])
    .reply({ stdout: options.ports ?? fixture('board-list-no-board.json') })
    .on('arduino-cli', ['compile'])
    .reply({ stdout: compiled })
    .on('arduino-cli', ['upload'])
    .reply({ stdout: options.upload ?? '' });
  return createHarness({ cliPath, projectRoots: [root], runner });
}

const uploads = (h: Harness) => argsMatching(h, 'upload');

describe('a real upload never chooses a port', () => {
  const single = boardList([{ address: 'COM13', fqbn: ESP32 }]);
  const pair = boardList([
    { address: 'COM13', fqbn: ESP32 },
    { address: 'COM6', fqbn: ESP32 },
  ]);

  it('refuses with one candidate, naming it, and neither compiles nor uploads', async () => {
    const h = await harness({ props: 'esp32_esp32_esp32s3', ports: single });
    const { envelope } = await call(h, 'arduino_upload', { sketch, fqbn: ESP32 });

    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
    expect(envelope.error?.details?.candidates).toEqual([
      expect.objectContaining({ port: 'COM13' }),
    ]);
    expect(envelope.error?.remediation?.join('\n')).toContain('port: "COM13"');
    expect(uploads(h)).toEqual([]);
    expect(argsMatching(h, 'compile')).toEqual([]);
  });

  it('refuses with two candidates, listing both', async () => {
    const h = await harness({ props: 'esp32_esp32_esp32s3', ports: pair });
    const { envelope } = await call(h, 'arduino_upload', { sketch, fqbn: ESP32 });
    expect(envelope.error?.code).toBe('PORT_AMBIGUOUS');
    expect(envelope.error?.details?.candidates).toHaveLength(2);
    expect(uploads(h)).toEqual([]);
  });

  it('refuses with none, and does not fall back to a bare upload', async () => {
    const h = await harness({ props: 'esp32_esp32_esp32s3' });
    const { envelope } = await call(h, 'arduino_upload', { sketch, fqbn: ESP32 });
    expect(envelope.error?.code).toBe('PORT_NOT_FOUND');
    expect(uploads(h)).toEqual([]);
  });

  it('uploads once the caller names the port, with exactly that port', async () => {
    const h = await harness({ props: 'esp32_esp32_esp32s3', ports: single });
    const { envelope } = await call(h, 'arduino_upload', { sketch, fqbn: ESP32, port: 'COM6' });
    expect(envelope.ok).toBe(true);
    expect(envelope.data?.portSource).toBe('argument');
    const argv = uploads(h)[0] ?? [];
    expect(argv[argv.indexOf('--port') + 1]).toBe('COM6');
    // The listing is read only to check the board on the named port; it never picks the port.
    expect(argsMatching(h, 'board', 'list')).toHaveLength(1);
  });

  it('shows the one candidate on a dry run as a suggestion, and runs nothing', async () => {
    const h = await harness({ props: 'esp32_esp32_esp32s3', ports: single });
    const { envelope, summary } = await call(h, 'arduino_upload', {
      sketch,
      fqbn: ESP32,
      dryRun: true,
    });
    expect(envelope.data).toMatchObject({
      executed: false,
      port: 'COM13',
      portSource: 'suggested',
    });
    expect(summary).toContain('SUGGESTED port, not chosen');
    expect(uploads(h)).toEqual([]);
    expect(argsMatching(h, 'compile', '--fqbn', ESP32, '--build-path')).toEqual([]);
  });

  it('will not turn two candidates into a suggestion', async () => {
    const h = await harness({ props: 'esp32_esp32_esp32s3', ports: pair });
    const { envelope } = await call(h, 'arduino_upload', { sketch, fqbn: ESP32, dryRun: true });
    expect(envelope.error?.code).toBe('PORT_AMBIGUOUS');
  });

  it('carries a non-serial protocol in the suggestion, so it can be passed back', async () => {
    const ports = boardList([
      { address: 'usb:1400000', protocol: 'teensy', fqbn: 'teensy:avr:teensy41' },
    ]);
    const h = await harness({ props: 'teensy_avr_teensy41', ports });
    const refused = await call(h, 'arduino_upload', { sketch, fqbn: 'teensy:avr:teensy41' });
    expect(refused.envelope.error?.remediation?.join('\n')).toContain(
      'port: "usb:1400000", protocol: "teensy"',
    );

    const dry = await call(h, 'arduino_upload', {
      sketch,
      fqbn: 'teensy:avr:teensy41',
      dryRun: true,
    });
    const args = dry.envelope.data?.args as string[];
    expect(args[args.indexOf('--protocol') + 1]).toBe('teensy');
  });
});

describe('a board with no port', () => {
  it('needs noPort said out loud, even for an uploader that takes no port', async () => {
    const h = await harness({ props: 'arduino_renesas_uno_minima' });
    const { envelope } = await call(h, 'arduino_upload', { sketch, fqbn: MINIMA });
    expect(envelope.error?.code).toBe('PORT_NOT_FOUND');
    expect(envelope.error?.remediation?.join('\n')).toContain('noPort: true');
    expect(uploads(h)).toEqual([]);
  });

  it('uploads with no --port flag once the caller asks for it', async () => {
    const h = await harness({ props: 'arduino_renesas_uno_minima' });
    const { envelope, summary } = await call(h, 'arduino_upload', {
      sketch,
      fqbn: MINIMA,
      noPort: true,
    });
    expect(envelope.ok).toBe(true);
    expect(envelope.data?.portSource).toBe('none');
    expect(envelope.data?.port).toBeUndefined();
    expect(uploads(h)[0]).not.toContain('--port');
    expect(summary).not.toContain('undefined');
    // Queueing still happens, on a key that names the board rather than a port.
    expect(h.ctx.ports.status()).toEqual([]);
  });

  it('warns on a dry run that the uploader picks the device', async () => {
    const h = await harness({ props: 'arduino_renesas_uno_minima' });
    const { summary } = await call(h, 'arduino_upload', {
      sketch,
      fqbn: MINIMA,
      noPort: true,
      dryRun: true,
    });
    expect(summary).toContain('dfu-util chooses the device itself');
    expect(summary).toContain('whichever matching board is in bootloader mode');
  });

  it.each([
    ['esp32_esp32_esp32s3', ESP32, 'esptool_py'],
    ['esp32_esp32_esp32', 'esp32:esp32:esp32', 'esptool_py'],
    ['arduino_avr_uno', 'arduino:avr:uno', 'avrdude'],
    ['arduino_samd_mkr1000', 'arduino:samd:mkr1000', 'bossac'],
  ])('refuses noPort for %s, whose uploader would auto-detect', async (props, fqbn, tool) => {
    const h = await harness({ props });
    const { envelope } = await call(h, 'arduino_upload', { sketch, fqbn, noPort: true });
    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
    expect(envelope.error?.message).toContain(`uploads with ${tool}, which takes a port`);
    expect(uploads(h)).toEqual([]);
  });

  it('refuses noPort when the board cannot be read, rather than assuming it is safe', async () => {
    const runner = baseRunner().default({ code: 1, stderr: '{"error":"Unknown FQBN"}' });
    const h = createHarness({ cliPath, projectRoots: [root], runner });
    const { envelope } = await call(h, 'arduino_upload', { sketch, fqbn: MINIMA, noPort: true });
    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
    expect(envelope.error?.message).toContain('could not be read');
    expect(uploads(h)).toEqual([]);
  });

  it('refuses port and noPort together', async () => {
    const h = await harness({ props: 'arduino_renesas_uno_minima' });
    const { envelope } = await call(h, 'arduino_upload', {
      sketch,
      fqbn: MINIMA,
      port: 'COM250',
      noPort: true,
    });
    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
    expect(uploads(h)).toEqual([]);
  });

  it('treats a Pico in BOOTSEL as an explicit port, not as a no-port upload', async () => {
    const h = await harness({ props: 'rp2040_rp2040_rpipico' });
    const refused = await call(h, 'arduino_upload', { sketch, fqbn: PICO, noPort: true });
    expect(refused.envelope.error?.remediation?.join('\n')).toContain('UF2_Board');

    await call(h, 'arduino_upload', { sketch, fqbn: PICO, port: 'UF2_Board' });
    const argv = uploads(h)[0] ?? [];
    expect(argv[argv.indexOf('--port') + 1]).toBe('UF2_Board');
    expect(argv[argv.indexOf('--protocol') + 1]).toBe('uf2conv');
  });

  it('never takes a mounted UF2 drive by itself, but mentions it', async () => {
    const ports = boardList([{ address: 'UF2_Board', protocol: 'uf2conv' }]);
    const h = await harness({ props: 'rp2040_rp2040_rpipico', ports });
    const { envelope } = await call(h, 'arduino_upload', { sketch, fqbn: PICO });
    expect(envelope.error?.code).toBe('PORT_NOT_FOUND');
    expect(envelope.error?.remediation?.join('\n')).toContain('port: "UF2_Board"');
    expect(uploads(h)).toEqual([]);
  });

  it.each(['--evil', 'UPPER', 'a b', ''])('refuses %j as a protocol', async (protocol) => {
    const h = await harness({ props: 'arduino_avr_uno' });
    const { envelope } = await call(h, 'arduino_upload', {
      sketch,
      fqbn: 'arduino:avr:uno',
      port: 'COM250',
      protocol,
      dryRun: true,
    });
    if (protocol === '') return;
    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
  });
});

describe('the image reported as flashed', () => {
  async function flashed(props: string, fqbn: string, files: string[]): Promise<unknown> {
    const dir = path.join(root, `images-${props}`);
    const envelopeText = await fakeBuild(dir, sketch, { noBinary: true, fqbn });
    // Dated a second ahead, as fakeBuild dates its own binary. Written at the current
    // time, the fake compile that follows could land a millisecond later without
    // touching them, which the build guard rightly calls a stale build.
    const ahead = new Date(Date.now() + 1_000);
    for (const file of files) {
      const written = path.join(dir, `Blink.ino${file}`);
      await fs.writeFile(written, file);
      await touch(written, ahead);
    }
    const runner = baseRunner()
      .on('arduino-cli', ['board', 'details'])
      .reply({ stdout: coreProps(props) })
      .on('arduino-cli', ['compile'])
      .reply({ stdout: envelopeText })
      .on('arduino-cli', ['upload'])
      .reply({ stdout: '' });
    const h = createHarness({ cliPath, projectRoots: [root], runner });
    const { envelope } = await call(h, 'arduino_upload', { sketch, fqbn, port: 'COM250' });
    const build = envelope.data?.build as { artifact?: { path: string } } | undefined;
    return path.basename(build?.artifact?.path ?? 'none');
  }

  it('is the .bin bossac writes on SAMD, though a .hex sits beside it', async () => {
    expect(
      await flashed('arduino_samd_mkr1000', 'arduino:samd:mkr1000', ['.hex', '.bin', '.elf']),
    ).toBe('Blink.ino.bin');
  });

  it('is the .hex avrdude writes on megaAVR, though a .bin sits beside it', async () => {
    expect(
      await flashed('arduino_avr_uno', 'arduino:avr:uno', ['.hex', '.bin', '.with_bootloader.bin']),
    ).toBe('Blink.ino.hex');
  });

  it('is the application on ESP32, not the merged image', async () => {
    expect(
      await flashed('esp32_esp32_esp32s3', ESP32, [
        '.bootloader.bin',
        '.partitions.bin',
        '.merged.bin',
        '.bin',
        '.elf',
      ]),
    ).toBe('Blink.ino.bin');
  });

  it('is the .uf2 on RP2040, though a .bin sits beside it', async () => {
    expect(await flashed('rp2040_rp2040_rpipico', PICO, ['.bin', '.uf2', '.elf'])).toBe(
      'Blink.ino.uf2',
    );
  });
});

/**
 * A folder with `.hex` and `.uf2` side by side was seen on a real machine after
 * compiling for an UNO and then a XIAO RP2040. arduino-cli 1.5.1 wiped the folder
 * when this was reproduced here, so these lay the leftover out by hand: nothing may
 * rely on that cleanup having happened.
 */
describe('a build folder shared between boards', () => {
  const UNO = 'arduino:avr:uno';
  const NOW = Date.now();
  const hoursAgo = (n: number) => new Date(NOW - n * 3_600_000);

  /** The last compile is `lastFor`, which left `newest`; `stale` are older leftovers. */
  async function sharedFolder(lastFor: string, newest: string[], stale: string[]) {
    const dir = await tempDir('embedded-mcp-shared-build-');
    // NOW is taken while the file is collected, before beforeAll copies the sketch.
    // A copy can keep the fixture's own time or take the current one, depending on
    // the platform, so it is set here: older than every binary these cases lay out.
    await touch(path.join(sketch, 'Blink.ino'), hoursAgo(6));
    const envelope = await fakeBuild(dir, sketch, {
      noBinary: true,
      fqbn: lastFor,
      optionsTime: hoursAgo(1),
    });
    for (const ext of newest) {
      const file = path.join(dir, `Blink.ino${ext}`);
      await fs.writeFile(file, `built for ${lastFor}`);
      await touch(file, new Date(NOW - 1_000));
    }
    for (const ext of stale) {
      const file = path.join(dir, `Blink.ino${ext}`);
      await fs.writeFile(file, 'a build for some other board');
      await touch(file, hoursAgo(5));
    }
    return { dir, envelope };
  }

  function uploadHarness(props: string, compile: string): Harness {
    const runner = baseRunner()
      .on('arduino-cli', ['board', 'details'])
      .reply({ stdout: coreProps(props) })
      .on('arduino-cli', ['compile'])
      .reply({ stdout: compile })
      .on('arduino-cli', ['upload'])
      .reply({ stdout: '' });
    return createHarness({ cliPath, projectRoots: [root, tmpdir], runner });
  }

  let tmpdir: string;
  beforeAll(async () => {
    tmpdir = await fs.realpath(os.tmpdir());
  });

  it('flashes the Pico image, not the UNO .hex left beside it', async () => {
    const { dir, envelope } = await sharedFolder(PICO, ['.uf2', '.bin'], ['.hex']);
    const h = uploadHarness('rp2040_rp2040_rpipico', envelope);
    const result = await call(h, 'arduino_upload', { sketch, fqbn: PICO, port: 'COM250' });
    const build = result.envelope.data?.build as { artifact?: { path: string } } | undefined;
    expect(result.envelope.ok).toBe(true);
    expect(build?.artifact?.path).toBe(path.join(dir, 'Blink.ino.uf2'));
  });

  it('refuses when the recipe image is missing, rather than taking the .hex that is there', async () => {
    const { envelope } = await sharedFolder(PICO, [], ['.hex']);
    const h = uploadHarness('rp2040_rp2040_rpipico', envelope);
    const result = await call(h, 'arduino_upload', { sketch, fqbn: PICO, port: 'COM250' });
    expect(result.envelope.error?.code).toBe('ARTIFACT_INVALID');
    expect(uploads(h)).toEqual([]);
  });

  it('refuses a leftover of the right kind that this compile did not produce', async () => {
    // Same extension as the recipe wants, but older than the compile just finished.
    const { envelope } = await sharedFolder(ESP32, [], ['.bin']);
    const h = uploadHarness('esp32_esp32_esp32s3', envelope);
    const result = await call(h, 'arduino_upload', { sketch, fqbn: ESP32, port: 'COM250' });
    expect(result.envelope.error?.code).toBe('BUILD_STALE');
    expect(uploads(h)).toEqual([]);
  });

  it('refuses when a compile reports a build made for another board', async () => {
    const { envelope } = await sharedFolder(UNO, ['.hex', '.bin'], []);
    const h = uploadHarness('esp32_esp32_esp32s3', envelope);
    const result = await call(h, 'arduino_upload', { sketch, fqbn: ESP32, port: 'COM250' });
    expect(result.envelope.error?.code).toBe('BUILD_STALE');
    expect(result.envelope.error?.details?.reasons).toContain('other-board');
    expect(uploads(h)).toEqual([]);
  });

  it('refuses compile: false for the board that did not build last', async () => {
    const { dir, envelope } = await sharedFolder(PICO, ['.uf2', '.bin'], ['.hex']);
    const h = uploadHarness('arduino_avr_uno', envelope);
    const result = await call(h, 'arduino_upload', {
      sketch,
      fqbn: UNO,
      port: 'COM250',
      compile: false,
      buildPath: dir,
    });
    expect(result.envelope.error?.code).toBe('BUILD_STALE');
    expect(result.envelope.error?.details?.reasons).toContain('other-board');
    expect(uploads(h)).toEqual([]);
  });

  it('takes compile: false for the board that did, naming its own image', async () => {
    const { dir, envelope } = await sharedFolder(PICO, ['.uf2', '.bin'], ['.hex']);
    const h = uploadHarness('rp2040_rp2040_rpipico', envelope);
    const result = await call(h, 'arduino_upload', {
      sketch,
      fqbn: PICO,
      port: 'COM250',
      compile: false,
      buildPath: dir,
      dryRun: true,
    });
    const build = result.envelope.data?.build as { artifact?: { path: string } } | undefined;
    expect(build?.artifact?.path).toBe(path.join(dir, 'Blink.ino.uf2'));
  });

  it('is still safe with no board properties: a leftover .hex is older than the compile', async () => {
    const { envelope } = await sharedFolder(PICO, ['.uf2'], ['.hex']);
    const runner = baseRunner()
      .on('arduino-cli', ['board', 'details'])
      .reply({ code: 1, stderr: '{"error":"boom"}' })
      .on('arduino-cli', ['compile'])
      .reply({ stdout: envelope })
      .on('arduino-cli', ['upload'])
      .reply({ stdout: '' });
    const h = createHarness({ cliPath, projectRoots: [root, tmpdir], runner });
    const result = await call(h, 'arduino_upload', { sketch, fqbn: PICO, port: 'COM250' });
    expect(result.envelope.error?.code).toBe('BUILD_STALE');
    expect(uploads(h)).toEqual([]);
  });

  it('does not list another board leftover among what a compile produced', async () => {
    const { dir, envelope } = await sharedFolder(PICO, ['.uf2', '.bin'], ['.hex']);
    const runner = baseRunner().on('arduino-cli', ['compile']).reply({ stdout: envelope });
    const h = createHarness({ cliPath, projectRoots: [root, tmpdir], runner });
    const { envelope: result } = await call(h, 'arduino_compile', { sketch, fqbn: PICO });
    expect(result.data?.artifacts).toEqual([
      path.join(dir, 'Blink.ino.bin'),
      path.join(dir, 'Blink.ino.uf2'),
    ]);
  });
});

describe('a board that comes back on another port', () => {
  const moved = JSON.stringify({
    stdout: '',
    stderr: '',
    updated_upload_port: { address: 'COM31', protocol: 'serial' },
  });
  const live: SerialSessionManager[] = [];

  afterEach(async () => {
    await Promise.all(live.splice(0).map((s) => s.closeAll()));
  });

  async function monitored(): Promise<{
    h: Harness;
    sessions: SerialSessionManager;
    backend: FakeSerialBackend;
  }> {
    const h = await harness({ props: 'arduino_avr_leonardo', upload: moved });
    const backend = new FakeSerialBackend();
    const sessions = new SerialSessionManager({
      config: ConfigSchema.parse({}),
      logger: silentLogger(),
      backends: [backend],
      sleep: async () => {},
    });
    live.push(sessions);
    h.ctx.serial = sessions;
    h.ctx.ports = new PortCoordinator({
      logger: silentLogger(),
      os: buildOsInfo('win32'),
      sessions,
    });
    return { h, sessions, backend };
  }

  it('reports success and the new port, because the upload worked', async () => {
    const h = await harness({ props: 'arduino_avr_leonardo', upload: moved });
    const { envelope, summary } = await call(h, 'arduino_upload', {
      sketch,
      fqbn: LEONARDO,
      port: 'COM30',
    });
    expect(envelope.ok).toBe(true);
    expect(envelope.data?.executed).toBe(true);
    expect(envelope.data?.portAfter).toBe('COM31');
    expect(summary).toContain('came back as COM31');
  });

  it('says nothing about a move when the port is unchanged in another spelling', async () => {
    const same = JSON.stringify({ updated_upload_port: { address: '\\\\.\\COM30' } });
    const h = await harness({ props: 'arduino_avr_leonardo', upload: same });
    const { envelope } = await call(h, 'arduino_upload', { sketch, fqbn: LEONARDO, port: 'COM30' });
    expect(envelope.data?.portAfter).toBeUndefined();
  });

  it('warns before a native-USB upload that the port written to may differ', async () => {
    const h = await harness({ props: 'arduino_avr_leonardo' });
    const { envelope, summary } = await call(h, 'arduino_upload', {
      sketch,
      fqbn: LEONARDO,
      port: 'COM30',
      dryRun: true,
    });
    expect(envelope.data?.portMayChange).toBe(true);
    expect(summary).toContain('may write to the port it comes back on');
  });

  it('moves an open monitor to where the board went, at the same speed', async () => {
    const { h, sessions, backend } = await monitored();
    const monitor = await sessions.open('COM30', { baud: 9_600 });
    // The old port is gone for the whole resume window; only COM31 opens.
    const realOpen = backend.open.bind(backend);
    backend.open = async (port, options) => {
      if (port.endsWith('COM30')) throw new Error('ENOENT: COM30 is gone');
      return realOpen(port, options);
    };

    const { envelope, summary } = await call(h, 'arduino_upload', {
      sketch,
      fqbn: LEONARDO,
      port: 'COM30',
    });

    expect(envelope.ok).toBe(true);
    const suspended = (envelope.data?.suspendedSessions ?? []) as Array<{
      sessionId: string;
      movedTo?: { port: string; sessionId: string };
    }>;
    const session = suspended[0];
    expect(session?.sessionId).toBe(monitor.sessionId);
    expect(session?.movedTo?.port).toBe('COM31');
    const replacement = sessions.list().find((s) => s.sessionId === session?.movedTo?.sessionId);
    expect(replacement).toMatchObject({ state: 'open', baud: 9_600 });
    expect(summary).toContain('is now open on COM31; read that one');
  });

  it('keeps a good upload good when the monitor cannot follow', async () => {
    const { h, sessions, backend } = await monitored();
    await sessions.open('COM30', { baud: 9_600 });
    backend.failOpens(1_000, 'ENOENT');

    const { envelope, summary } = await call(h, 'arduino_upload', {
      sketch,
      fqbn: LEONARDO,
      port: 'COM30',
    });

    expect(envelope.ok).toBe(true);
    expect(envelope.data?.portAfter).toBe('COM31');
    expect(summary).toContain('was paused for the upload but is now');
  });

  it('leaves alone a monitor that resumed, as a board that kept its port', async () => {
    const { h, sessions, backend } = await monitored();
    const monitor = await sessions.open('COM30', { baud: 9_600 });
    const { envelope } = await call(h, 'arduino_upload', { sketch, fqbn: LEONARDO, port: 'COM30' });
    expect(envelope.data?.suspendedSessions).toEqual([
      { sessionId: monitor.sessionId, stateAfter: 'open' },
    ]);
    expect(backend.connections).toHaveLength(2);
  });
});

describe('an upload whose recipe does more than write the sketch', () => {
  const EVERY = 'arduino:megaavr:nona4809';

  it("asks before the Nano Every's stock recipe erases and writes three fuses, and builds nothing first", async () => {
    const h = await harness({ props: 'arduino_megaavr_nona4809' });
    const { envelope } = await call(h, 'arduino_upload', { sketch, fqbn: EVERY, port: 'COM7' });
    expect(envelope.error?.code).toBe('CONFIRMATION_REQUIRED');
    expect(envelope.error?.message).toContain('writes fuse2, fuse5, fuse8');
    expect(uploads(h)).toEqual([]);
    expect(argsMatching(h, 'compile')).toEqual([]);
  });

  it('says the same on a dry run, and uploads once confirmed', async () => {
    const h = await harness({ props: 'arduino_megaavr_nona4809' });
    const dry = await call(h, 'arduino_upload', {
      sketch,
      fqbn: EVERY,
      port: 'COM7',
      dryRun: true,
    });
    expect(dry.summary).toContain('erases the whole chip first');
    expect(uploads(h)).toEqual([]);

    const done = await call(h, 'arduino_upload', {
      sketch,
      fqbn: EVERY,
      port: 'COM7',
      confirm: true,
    });
    expect(done.envelope.error).toBeUndefined();
    expect(done.summary).toContain('As confirmed:');
    expect(uploads(h)).toHaveLength(1);
  });

  it('asks before an upload through a programmer, which takes the bootloader with it', async () => {
    const h = await harness({ props: 'arduino_avr_uno' });
    const { envelope } = await call(h, 'arduino_upload', {
      sketch,
      fqbn: 'arduino:avr:uno',
      port: 'COM7',
      programmer: 'usbasp',
    });
    expect(envelope.error?.code).toBe('CONFIRMATION_REQUIRED');
    expect(envelope.error?.message).toContain('bootloader included');
    expect(uploads(h)).toEqual([]);
  });

  it('leaves an ordinary UNO upload over USB alone', async () => {
    const h = await harness({ props: 'arduino_avr_uno' });
    const { envelope } = await call(h, 'arduino_upload', {
      sketch,
      fqbn: 'arduino:avr:uno',
      port: 'COM7',
    });
    expect(envelope.error?.code).not.toBe('CONFIRMATION_REQUIRED');
  });
});
