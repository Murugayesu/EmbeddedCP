/**
 * Hardware in the loop: an Arduino UNO R3 driven through the built server, with
 * a second board attached at the same time.
 *
 * Written from the exploratory script `campaign-uno-r3.ts`. Run on an UNO R3 with
 * a XIAO ESP32-C3 as second board on macOS on 2026-11-01: 19 steps passed and 1
 * skipped, once the XIAO was off MicroPython. Before that, step 11 failed.
 *
 * It covers what a single-board suite cannot: an AVR flashed through avrdude, two
 * boards on one host (the server must never touch the other one), the library
 * dependency flow, the error paths a user hits most (wrong board, broken sketch,
 * missing library, stale binary), a checksummed firehose at four baud rates, and
 * PlatformIO on AVR.
 *
 * Opt-in. The `hil` project includes nothing unless `EMBEDDED_MCP_HIL=1`, and
 * this suite skips itself unless EMBEDDED_MCP_HIL_FQBN is `arduino:avr:uno`, so
 * the same command line can be shared with the other board suites.
 *
 *   EMBEDDED_MCP_HIL=1        enable the hil project
 *   EMBEDDED_MCP_HIL_PORT     the UNO's port, exactly as port_list shows it
 *   EMBEDDED_MCP_HIL_FQBN     arduino:avr:uno
 *   EMBEDDED_MCP_HIL_PORT2    a second board's port. Without it (and FQBN2) the
 *                             steps that need two boards skip
 *   EMBEDDED_MCP_HIL_FQBN2    the second board's FQBN: esp32:esp32:XIAO_ESP32C3 or
 *                             arduino:avr:uno. Any other value stops the suite, because
 *                             a board it cannot verify must not be flashed
 *
 * What it writes:
 *
 *   UNO       Flashed many times: AnalogTelemetry, a Servo sketch, Firehose at
 *             115200, 250000, 500000 and 1000000 baud, a PlatformIO program, and
 *             AnalogTelemetry again at the end. THE UNO'S FLASH MUST BE BACKED UP
 *             OR EXPENDABLE: whatever it ran before is gone.
 *   Second    Flashed once, by the step that uploads AnalogTelemetry to it, so the
 *             suite does not depend on an earlier campaign having left that
 *             sketch there. Every other step only opens a serial session on it or
 *             points a dry run at it, and leaves it alone. A XIAO must already be
 *             running Arduino firmware: arduino_upload cannot flash one left on
 *             MicroPython, and the three steps after it then skip.
 *   Host      arduino_lib_install puts Servo in the user's real Arduino library
 *             folder, not a scratch one, and it stays there afterwards. Builds and
 *             the PlatformIO project live in a temporary folder that is removed.
 *
 * Steps depend on earlier ones only through flags. A step whose prerequisite
 * failed, or whose toolchain is missing, skips with the reason, so one failure
 * does not turn into a run of misleading ones.
 *
 *   EMBEDDED_MCP_HIL=1 EMBEDDED_MCP_HIL_PORT=<uno-port> EMBEDDED_MCP_HIL_FQBN=arduino:avr:uno \
 *     EMBEDDED_MCP_HIL_PORT2=<xiao-port> EMBEDDED_MCP_HIL_FQBN2=esp32:esp32:XIAO_ESP32C3 \
 *     npm run test:hil -- test/hil/uno-r3.hil.ts
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { portKey } from '../../src/core/os/ports.js';
import type { ServerHarness } from '../integration/server-harness.js';
import type { Bench, PortRow, ReadData, SessionOpen } from './support.js';
import {
  appendHilMetric,
  boardGate,
  buildFirehoseMetricRecord,
  findPort,
  firehoseMissing,
  head,
  openBench,
  pause,
  readHilEnv,
  readUntil,
  requireBoard,
  requireSecondBoard,
  SECOND_XIAO_HINT,
  sampleFirehose,
  secondBoardGate,
  sessionIdOf,
  toolchainGap,
  UNO_BOARD,
  UNO_FQBN,
  withSession,
  XIAO_FQBN,
} from './support.js';

const BAUD = 115_200;
const TELEMETRY = 'a0:\\d+ a1:\\d+ up:';
const FIREHOSE_MS = 8_000;
/** Firehose.ino's own rate; it is never one of the four tested, so the replace must always bite. */
const FIREHOSE_DEFAULT_BAUD = 921_600;
const FIREHOSE_BAUDS = [115_200, 250_000, 500_000, 1_000_000].map((baud, index) => ({
  n: 15 + index,
  baud,
}));

const COMPILE_TIMEOUT_MS = 300_000;
const UPLOAD_TIMEOUT_MS = 400_000;
const PIO_INIT_TIMEOUT_MS = 300_000;
const PIO_BUILD_TIMEOUT_MS = 900_000;
const PIO_UPLOAD_TIMEOUT_MS = 600_000;
const QUICK_TIMEOUT_MS = 120_000;

const SERVO_SKETCH =
  '#include <Servo.h>\nServo s;\nvoid setup() { Serial.begin(115200); s.attach(9); }\n' +
  'void loop() { for (int a = 0; a <= 180; a += 45) { s.write(a); Serial.print("angle:"); ' +
  'Serial.println(a); delay(200); } }\n';

const PIO_PROGRAM =
  '#include <Arduino.h>\nvoid setup() { Serial.begin(115200); }\n' +
  'void loop() { Serial.println("pio-uno alive"); delay(500); }\n';

/** Why a dry run or a refusal is still an acceptable answer to an upload with no port. */
const NO_PORT_CODES = ['INVALID_ARGUMENT', 'PORT_NOT_FOUND', 'PORT_AMBIGUOUS'];
const HOLDER_SCRIPT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../helpers/serial-port-holder.mjs',
);

interface DetectedBoard {
  port: string;
  fqbn?: string;
  name?: string;
}

interface BoardListData {
  boards: DetectedBoard[];
}

interface UploadData {
  executed: boolean;
  port?: string;
  portSource: string;
  boardCheck?: { status: string; detected?: string[] };
  output?: string;
  durationMs?: number;
}

interface Diagnostic {
  severity: string;
  message: string;
  file?: string;
  line?: number;
}

interface CompileData {
  success: boolean;
  diagnostics: Diagnostic[];
}

interface BoardDetailsData {
  fqbn?: string;
  programmers: Array<{ id?: string; name?: string }>;
}

interface ChipInfoData {
  executed: boolean;
  fqbn: string;
  port: string;
  readFlash: boolean;
  signature?: {
    bytes: string;
    invalid: boolean;
    bootloaderMatchesFqbn?: boolean;
  };
  flash?: {
    flashBytes: number;
    bootloader: {
      status: string;
      sha256: string;
    };
    application: {
      bytes: number;
      empty: boolean;
    };
  };
  fuses: {
    readable: boolean;
  };
}

interface SerialListData {
  sessions: Array<{
    sessionId: string;
    port: string;
    baud: number;
    state: string;
  }>;
}

interface TelemetryStatusData {
  sessionId: string;
  running: boolean;
  released?: boolean;
  channels: string[];
}

interface TelemetryReadData {
  channels: string[];
  samples: Array<{ t: number; values: Record<string, number | null> }>;
}

interface LibSearchData {
  libraries: Array<{ name: string }>;
}

interface LibInstallData {
  library: string;
  installed: boolean;
}

const platformOf = (fqbn: string) => fqbn.split(':').slice(0, 2).join(':').toLowerCase();

const env = readHilEnv();
const gate = boardGate(env, UNO_FQBN);
const secondGate = secondBoardGate(env);

describe.skipIf(gate)(
  `Arduino UNO R3 on ${env.port || '(no port)'}${gate ? ` (skipped: ${gate})` : ''}`,
  () => {
    let bench: Bench | undefined;
    let arduinoGap: string | undefined;
    let pioGap: string | undefined;

    // Flags, so a step can skip with a reason when the one it builds on failed.
    let servoInstalled = false;
    let servoSketch: string | undefined;
    let unoOnTelemetry = false;
    let secondOnTelemetry = false;
    let secondVerified = false;

    // Held in suite variables so afterAll can close them if an assertion throws.
    let unoSession: string | undefined;
    let secondSession: string | undefined;

    const benchOf = (): Bench => {
      if (!bench) throw new Error('beforeAll did not open the bench');
      return bench;
    };

    async function closeSessions(server: ServerHarness): Promise<void> {
      const ids = [unoSession, secondSession];
      unoSession = undefined;
      secondSession = undefined;
      for (const sessionId of ids) {
        if (sessionId) await server.call('serial_close', { sessionId }).catch(() => undefined);
      }
    }

    beforeAll(async () => {
      bench = await openBench();
      await requireBoard(bench.server, env.port, UNO_BOARD);
      if (!secondGate) {
        await requireSecondBoard(bench.server, env);
        secondVerified = true;
      }
      arduinoGap = await toolchainGap(bench.server, 'arduino-cli');
      pioGap = await toolchainGap(bench.server, 'pio');
    }, 240_000);

    afterAll(async () => {
      if (bench) await closeSessions(bench.server);
      await bench?.close();
    });

    it(
      '1. port_list shows both boards, each with its own USB ids',
      async ({ skip }) => {
        if (secondGate) skip(secondGate);
        const { server } = benchOf();
        const data = await server.callOk<{ ports: PortRow[] }>('port_list', { refresh: true });

        const uno = findPort(data.ports, env.port);
        const second = findPort(data.ports, env.port2);
        const ids = (row: PortRow | undefined) => `${row?.vendorId}:${row?.productId}`;
        console.error(
          `[hil] uno=${ids(uno)} ${uno?.friendlyName} | second=${ids(second)} ${second?.friendlyName}`,
        );
        expect(uno, `${env.port} not in the port list`).toBeDefined();
        expect(second, `${env.port2} not in the port list`).toBeDefined();
        // The point of two boards on one host is telling them apart.
        expect(ids(uno)).not.toBe(ids(second));
      },
      QUICK_TIMEOUT_MS,
    );

    it(
      '2. arduino_list_boards names the UNO on its port',
      async ({ skip }) => {
        if (arduinoGap) skip(arduinoGap);
        const { server } = benchOf();
        const listed = await server.callOk<BoardListData>(
          'arduino_list_boards',
          {},
          { timeoutMs: QUICK_TIMEOUT_MS },
        );

        // Structured rows, compared with findPort: a port path put into a RegExp
        // would misread any regex character in it.
        const rows = listed.boards.map((b) => ({ ...b, path: b.port }));
        const row = findPort(rows, env.port);
        console.error(`[hil] ${env.port} is ${row?.name} (${row?.fqbn})`);
        expect(row, `${env.port} not in: ${rows.map((r) => r.path).join(', ')}`).toBeDefined();
        expect(`${row?.name ?? ''} ${row?.fqbn ?? ''}`).toMatch(/uno/i);
      },
      QUICK_TIMEOUT_MS + 60_000,
    );

    it(
      '2b. arduino_board_details returns the UNO platform and programmers',
      async ({ skip }) => {
        if (arduinoGap) skip(arduinoGap);
        const { server } = benchOf();
        const details = await server.callOk<BoardDetailsData>(
          'arduino_board_details',
          { fqbn: UNO_FQBN },
          { timeoutMs: QUICK_TIMEOUT_MS },
        );
        expect(details.fqbn).toBe(UNO_FQBN);
        expect(details.programmers.length).toBeGreaterThan(0);
      },
      QUICK_TIMEOUT_MS,
    );

    it(
      '2c. arduino_chip_info reads the UNO bootloader signature without writing',
      async ({ skip }) => {
        if (arduinoGap) skip(arduinoGap);
        const { server } = benchOf();
        const info = await server.callOk<ChipInfoData>(
          'arduino_chip_info',
          { port: env.port, fqbn: UNO_FQBN, readFlash: false },
          { timeoutMs: QUICK_TIMEOUT_MS },
        );
        expect(info.executed).toBe(true);
        expect(info.readFlash).toBe(false);
        expect(info.fqbn).toBe(UNO_FQBN);
        expect(portKey(info.port)).toBe(portKey(env.port));
        expect(info.signature?.bytes).toBe('1e950f');
        expect(info.signature?.invalid).toBe(false);
        expect(info.signature?.bootloaderMatchesFqbn).toBe(true);
        expect(info.fuses.readable).toBe(false);
      },
      QUICK_TIMEOUT_MS,
    );

    it(
      '2d. arduino_chip_info reads full 32 KiB flash without writing or claiming fuses readable',
      async ({ skip }) => {
        if (arduinoGap) skip(arduinoGap);
        const { server } = benchOf();
        const info = await server.callOk<ChipInfoData>(
          'arduino_chip_info',
          { port: env.port, fqbn: UNO_FQBN, readFlash: true },
          { timeoutMs: QUICK_TIMEOUT_MS },
        );
        expect(info.executed).toBe(true);
        expect(info.readFlash).toBe(true);
        expect(info.fqbn).toBe(UNO_FQBN);
        expect(portKey(info.port)).toBe(portKey(env.port));
        expect(info.signature?.bytes).toBe('1e950f');
        expect(info.signature?.invalid).toBe(false);
        expect(info.signature?.bootloaderMatchesFqbn).toBe(true);
        expect(info.flash).toBeDefined();
        expect(info.flash?.flashBytes).toBe(32_768);
        expect(info.flash?.bootloader.sha256).toHaveLength(64);
        expect(info.fuses.readable).toBe(false);
      },
      QUICK_TIMEOUT_MS,
    );

    it(
      '3. arduino_upload with no port is refused even with one matching board',
      async ({ skip }) => {
        if (arduinoGap) skip(arduinoGap);
        const { server, sketches } = benchOf();
        const result = await server.call(
          'arduino_upload',
          { sketch: path.join(sketches, 'Blink'), fqbn: UNO_FQBN },
          { timeoutMs: QUICK_TIMEOUT_MS },
        );

        console.error(`[hil] ${result.error?.code}: ${head(result.text)}`);
        expect(result.ok, result.text).toBe(false);
        // Which one depends on whether arduino-cli identifies this UNO (a clone
        // often is not): one match is INVALID_ARGUMENT, none PORT_NOT_FOUND, and
        // two PORT_AMBIGUOUS. All of them stop before compiling or writing.
        expect(NO_PORT_CODES, result.text).toContain(result.error?.code);
        expect(result.text).toMatch(/Nothing was/);
      },
      QUICK_TIMEOUT_MS + 60_000,
    );

    it(
      '4. arduino_upload dry run with the UNO fqbn on the second board port refuses, or writes nothing',
      async ({ skip }) => {
        if (secondGate) skip(secondGate);
        if (arduinoGap) skip(arduinoGap);
        const { server, sketches } = benchOf();

        // upload-board-check.ts refuses with BOARD_MISMATCH only when arduino-cli
        // identified the port as another platform. A port it cannot identify gets
        // a plan with a boardCheck instead, because refusing there would block
        // every clone. Ask which case this is, so the assertion can be exact.
        const listed = await server.callOk<BoardListData>(
          'arduino_list_boards',
          {},
          { timeoutMs: QUICK_TIMEOUT_MS },
        );
        const detected = listed.boards.filter(
          (b) => b.fqbn !== undefined && findPort([{ path: b.port }], env.port2) !== undefined,
        );
        const platforms = detected.map((b) => platformOf(b.fqbn ?? ''));
        if (platforms.includes(platformOf(UNO_FQBN))) {
          skip(`arduino-cli identifies ${env.port2} as an AVR board, so there is no mismatch.`);
        }

        const result = await server.call<UploadData>(
          'arduino_upload',
          {
            sketch: path.join(sketches, 'Blink'),
            fqbn: UNO_FQBN,
            port: env.port2,
            dryRun: true,
          },
          { timeoutMs: COMPILE_TIMEOUT_MS },
        );
        console.error(
          `[hil] identified as [${platforms.join(', ')}]: ${result.error?.code ?? 'plan'} ${head(result.text, 300)}`,
        );

        if (detected.length > 0) {
          expect(result.ok, result.text).toBe(false);
          expect(result.error?.code, result.text).toBe('BOARD_MISMATCH');
          expect(result.text).toMatch(/Nothing was compiled or written/);
        } else {
          expect(result.ok, result.text).toBe(true);
          expect(result.data?.executed).toBe(false);
          expect(result.data?.output).toBeUndefined();
          // A plan is not a pass: the port was never confirmed as the UNO.
          expect(['unidentified', 'unchecked'], result.text).toContain(
            result.data?.boardCheck?.status,
          );
        }
      },
      COMPILE_TIMEOUT_MS + QUICK_TIMEOUT_MS + 60_000,
    );

    it(
      '4b. probing while an external process holds the UNO port fails fast with PORT_BUSY_EXTERNAL',
      async ({ skip }) => {
        if (arduinoGap) skip(arduinoGap);
        const { server } = benchOf();
        await requireBoard(server, env.port, UNO_BOARD);

        const holder = spawn(
          process.execPath,
          [HOLDER_SCRIPT, '--port', env.port, '--baud', String(BAUD), '--max-hold-ms', '90000'],
          { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
        );

        let stderr = '';
        holder.stderr.on('data', (chunk: Buffer) => {
          stderr += chunk.toString('utf8');
        });

        try {
          await new Promise<void>((resolve, reject) => {
            let buf = '';
            const timer = setTimeout(
              () =>
                reject(new Error(`External port holder timed out opening ${env.port}: ${stderr}`)),
              15_000,
            );
            holder.once('exit', (code) => {
              clearTimeout(timer);
              reject(new Error(`External port holder exited early (${code}): ${stderr}`));
            });
            holder.stdout.on('data', (chunk: Buffer) => {
              buf += chunk.toString('utf8');
              if (buf.includes('"event":"open"')) {
                clearTimeout(timer);
                resolve();
              }
            });
          });

          // Uses read-only arduino_chip_info rather than arduino_upload so even if
          // the holder exits mid-call, nothing can write firmware to the board.
          const started = Date.now();
          const result = await server.call<ChipInfoData>(
            'arduino_chip_info',
            { port: env.port, fqbn: UNO_FQBN, readFlash: false },
            { timeoutMs: QUICK_TIMEOUT_MS },
          );
          const elapsed = Date.now() - started;

          console.error(
            `[hil] external contention (${elapsed}ms): ${result.error?.code}: ${head(result.text)}`,
          );
          expect(elapsed).toBeLessThan(QUICK_TIMEOUT_MS);
          expect(result.ok, result.text).toBe(false);
          expect(result.error?.code, result.text).toBe('PORT_BUSY_EXTERNAL');
        } finally {
          if (holder.exitCode === null && holder.signalCode === null) {
            holder.stdin.end();
            await new Promise<void>((resolve) => {
              const killTimer = setTimeout(() => {
                if (holder.exitCode === null) holder.kill('SIGKILL');
                resolve();
              }, 3_000);
              holder.once('exit', () => {
                clearTimeout(killTimer);
                resolve();
              });
            });
          }
        }
      },
      QUICK_TIMEOUT_MS + 30_000,
    );

    it(
      '5. arduino_compile of a sketch with a syntax error gives file:line diagnostics',
      async ({ skip }) => {
        if (arduinoGap) skip(arduinoGap);
        const { server, sketches } = benchOf();
        const result = await server.call<CompileData>(
          'arduino_compile',
          { sketch: path.join(sketches, 'CompileError'), fqbn: UNO_FQBN },
          { timeoutMs: COMPILE_TIMEOUT_MS },
        );

        // A failed build is a result, not a tool error: success false plus diagnostics.
        expect(result.ok, result.text).toBe(true);
        expect(result.data?.success, result.text).toBe(false);
        const first = result.data?.diagnostics.find((d) => d.severity === 'error');
        console.error(`[hil] first diagnostic ${JSON.stringify(first)?.slice(0, 200)}`);
        expect(first, result.text).toBeDefined();
        expect(first?.file, result.text).toBeTruthy();
        expect(first?.line, result.text).toBeGreaterThan(0);
      },
      COMPILE_TIMEOUT_MS + 60_000,
    );

    it(
      '6. arduino_compile of a sketch with a missing library names the header',
      async ({ skip }) => {
        if (arduinoGap) skip(arduinoGap);
        const { server, sketches } = benchOf();
        const result = await server.call<CompileData>(
          'arduino_compile',
          { sketch: path.join(sketches, 'MissingLibrary'), fqbn: UNO_FQBN },
          { timeoutMs: COMPILE_TIMEOUT_MS },
        );

        // This sketch needs Servo to be absent. A machine that already has it
        // cannot show the failure, which is not the tool's fault.
        if (result.data?.success === true) {
          skip('Servo is already installed on this machine, so MissingLibrary compiled.');
        }
        console.error(`[hil] ${head(result.text.replace(/\n/g, ' | '), 300)}`);
        expect(result.text).toMatch(/No such file|not found|missing/i);
      },
      COMPILE_TIMEOUT_MS + 60_000,
    );

    it(
      '7. arduino_lib_search finds Servo',
      async ({ skip }) => {
        if (arduinoGap) skip(arduinoGap);
        const { server } = benchOf();
        const result = await server.call<LibSearchData>(
          'arduino_lib_search',
          { query: 'Servo' },
          { timeoutMs: QUICK_TIMEOUT_MS },
        );

        expect(result.ok, result.text).toBe(true);
        expect(
          result.data?.libraries.some((l) => l.name.includes('Servo')),
          result.text,
        ).toBe(true);
      },
      QUICK_TIMEOUT_MS + 60_000,
    );

    it(
      '8. arduino_lib_install installs Servo into the real library folder after confirmation',
      async ({ skip }) => {
        if (arduinoGap) skip(arduinoGap);
        const { server } = benchOf();
        const result = await server.call<LibInstallData>(
          'arduino_lib_install',
          { library: 'Servo', confirm: true },
          { timeoutMs: COMPILE_TIMEOUT_MS },
        );

        expect(result.ok, result.text).toBe(true);
        expect(result.data?.installed, result.text).toBe(true);
        servoInstalled = true;
      },
      COMPILE_TIMEOUT_MS + 60_000,
    );

    it(
      '9. a sketch using the installed library compiles',
      async ({ skip }) => {
        if (arduinoGap) skip(arduinoGap);
        if (!servoInstalled) skip('step 8 did not install Servo.');
        const { server, dir } = benchOf();
        const sketch = path.join(dir, 'ServoSweep');
        await fs.mkdir(sketch, { recursive: true });
        await fs.writeFile(path.join(sketch, 'ServoSweep.ino'), SERVO_SKETCH);

        const result = await server.call<CompileData>(
          'arduino_compile',
          { sketch, fqbn: UNO_FQBN },
          { timeoutMs: COMPILE_TIMEOUT_MS },
        );

        expect(result.ok, result.text).toBe(true);
        expect(result.data?.success, result.text).toBe(true);
        servoSketch = sketch;
      },
      COMPILE_TIMEOUT_MS + 60_000,
    );

    it(
      '10. arduino_upload flashes AnalogTelemetry to the UNO',
      async ({ skip }) => {
        if (arduinoGap) skip(arduinoGap);
        const { server, sketches } = benchOf();
        const result = await server.call<UploadData>(
          'arduino_upload',
          { sketch: path.join(sketches, 'AnalogTelemetry'), fqbn: UNO_FQBN, port: env.port },
          { timeoutMs: UPLOAD_TIMEOUT_MS },
        );

        expect(result.ok, result.text).toBe(true);
        expect(result.data?.executed, result.text).toBe(true);
        unoOnTelemetry = true;
      },
      UPLOAD_TIMEOUT_MS + 60_000,
    );

    it(
      '10b. serial_list, telemetry_start, and telemetry_stop work on a fresh non-telemetry session',
      async ({ skip }) => {
        if (!unoOnTelemetry) skip('step 10 did not flash AnalogTelemetry to the UNO.');
        const { server } = benchOf();
        await pause(1_500);

        let openedId = '';
        await withSession(server, { port: env.port, baud: BAUD }, async (sessionId) => {
          openedId = sessionId;
          const listed = await server.callOk<SerialListData>('serial_list', {});
          const entry = listed.sessions.find((s) => s.sessionId === sessionId);
          expect(entry, `session ${sessionId} missing from serial_list`).toBeDefined();
          expect(portKey(entry?.port ?? '')).toBe(portKey(env.port));
          expect(entry?.baud).toBe(BAUD);
          expect(entry?.state).toBe('open');

          const started = await server.callOk<TelemetryStatusData>('telemetry_start', {
            sessionId,
          });
          expect(started.sessionId).toBe(sessionId);
          expect(started.running).toBe(true);

          const deadline = Date.now() + 8_000;
          let read: TelemetryReadData = { channels: [], samples: [] };
          while (Date.now() < deadline) {
            read = await server.callOk<TelemetryReadData>('telemetry_read', {
              sessionId,
              maxSamples: 50,
            });
            if (read.samples.length >= 2) break;
            await pause(200);
          }
          expect(read.samples.length).toBeGreaterThanOrEqual(2);
          expect(read.channels).toEqual(expect.arrayContaining(['a0', 'a1', 'up']));

          const stopped = await server.callOk<TelemetryStatusData>('telemetry_stop', {
            sessionId,
            release: false,
          });
          expect(stopped.running).toBe(false);
          expect(stopped.released).toBe(false);
          expect(stopped.channels).toEqual(expect.arrayContaining(['a0', 'a1', 'up']));

          const released = await server.callOk<TelemetryStatusData>('telemetry_stop', {
            sessionId,
            release: true,
          });
          expect(released.running).toBe(false);
          expect(released.released).toBe(true);
          expect(released.channels).toEqual([]);
        });

        const afterClose = await server.callOk<SerialListData>('serial_list', {});
        const closedEntry = afterClose.sessions.find((s) => s.sessionId === openedId);
        expect(closedEntry?.state).toBe('closed');
        expect(
          afterClose.sessions.some(
            (s) => portKey(s.port) === portKey(env.port) && s.state !== 'closed',
          ),
        ).toBe(false);
      },
      QUICK_TIMEOUT_MS,
    );

    it(
      '11. arduino_upload flashes AnalogTelemetry to the second board, once, so the suite stands alone',
      async ({ skip }) => {
        if (secondGate) skip(secondGate);
        if (arduinoGap) skip(arduinoGap);
        if (!secondVerified) skip('the second board was not verified, so it is not written to.');
        const { server, sketches } = benchOf();
        // The campaign script assumed an earlier run had left this sketch here.
        // This is the only step that writes to the second board.
        const result = await server.call<UploadData>(
          'arduino_upload',
          {
            sketch: path.join(sketches, 'AnalogTelemetry'),
            fqbn: env.fqbn2,
            port: env.port2,
          },
          { timeoutMs: UPLOAD_TIMEOUT_MS },
        );

        const hint = env.fqbn2 === XIAO_FQBN ? `\n\n${SECOND_XIAO_HINT}` : '';
        expect(result.ok, `${result.text}${hint}`).toBe(true);
        expect(result.data?.executed, result.text).toBe(true);
        secondOnTelemetry = true;
      },
      UPLOAD_TIMEOUT_MS + 60_000,
    );

    it('12. both boards stream telemetry into two sessions at once', async ({ skip }) => {
      if (secondGate) skip(secondGate);
      if (!unoOnTelemetry) skip('step 10 did not flash the UNO.');
      if (!secondOnTelemetry) skip('step 11 did not flash the second board.');
      const { server } = benchOf();
      await pause(2_000);

      try {
        unoSession = sessionIdOf(
          await server.call<SessionOpen>('serial_open', { port: env.port, baud: BAUD }),
        );
        const uno = await readUntil(server, unoSession, TELEMETRY, { timeoutMs: 10_000 });
        secondSession = sessionIdOf(
          await server.call<SessionOpen>('serial_open', { port: env.port2, baud: BAUD }),
        );
        const second = await readUntil(server, secondSession, TELEMETRY, { timeoutMs: 10_000 });

        console.error(`[hil] uno=${uno.matched} second=${second.matched}`);
        expect(uno.matched, uno.lines.join('\n')).toBeDefined();
        expect(second.matched, second.lines.join('\n')).toBeDefined();
      } catch (err) {
        // Left open, they would be suspended by every later flash and hide what failed.
        await closeSessions(server);
        throw err;
      }
    }, 200_000);

    it(
      '13. uploading to the UNO suspends only the UNO session; the second board session stays open',
      async ({ skip }) => {
        if (secondGate) skip(secondGate);
        if (arduinoGap) skip(arduinoGap);
        const unoId = unoSession;
        const secondId = secondSession;
        if (!unoId || !secondId) skip('step 12 did not leave both sessions open.');
        if (!servoSketch) skip('step 9 did not compile the Servo sketch.');
        if (!unoId || !secondId || !servoSketch) return;
        const { server } = benchOf();

        try {
          const before = await server.callOk<ReadData>('serial_read', { sessionId: secondId });
          const upload = await server.call<UploadData>(
            'arduino_upload',
            { sketch: servoSketch, fqbn: UNO_FQBN, port: env.port },
            { timeoutMs: UPLOAD_TIMEOUT_MS },
          );
          const uno = await readUntil(server, unoId, 'angle:\\d+', { timeoutMs: 10_000 });
          // No `until`: this only has to show the other board's session was left alone.
          const second = await server.callOk<ReadData>('serial_read', {
            sessionId: secondId,
            sinceCursor: before.cursor,
            waitMs: 2_000,
          });
          const secondEvents = second.events.map((e) => e.type);
          console.error(
            `[hil] uno events=${uno.events.join(',')} matched=${uno.matched !== undefined} | ` +
              `second state=${second.state} events=${secondEvents.join(',') || 'none'} ` +
              `lines=${second.lines.length}`,
          );

          expect(upload.ok, upload.text).toBe(true);
          expect(uno.matched, uno.lines.join('\n')).toBeDefined();
          expect(second.state).toBe('open');
          expect(secondEvents).not.toContain('suspended');
        } finally {
          await closeSessions(server);
        }
      },
      UPLOAD_TIMEOUT_MS + 200_000,
    );

    it(
      '14. arduino_upload compile:false after editing the source refuses as BUILD_STALE',
      async ({ skip }) => {
        if (arduinoGap) skip(arduinoGap);
        if (!servoSketch) skip('step 9 did not compile the Servo sketch.');
        if (!servoSketch) return;
        const { server } = benchOf();
        await fs.appendFile(
          path.join(servoSketch, 'ServoSweep.ino'),
          '// edited after the last build\n',
        );

        const result = await server.call(
          'arduino_upload',
          { sketch: servoSketch, fqbn: UNO_FQBN, port: env.port, compile: false },
          { timeoutMs: QUICK_TIMEOUT_MS },
        );

        expect(result.ok, result.text).toBe(false);
        expect(result.error?.code, result.text).toBe('BUILD_STALE');
      },
      QUICK_TIMEOUT_MS + 60_000,
    );

    it.for(FIREHOSE_BAUDS)(
      '$n. firehose at $baud baud: upload, then 8 s of checksummed lines',
      // it.for takes its timeout as an option, ahead of the body.
      { timeout: UPLOAD_TIMEOUT_MS + 80_000 },
      async ({ baud }, { skip }) => {
        if (arduinoGap) skip(arduinoGap);
        const { server, dir, sketches } = benchOf();
        const sketch = path.join(dir, `Firehose${baud}`);
        await fs.mkdir(sketch, { recursive: true });
        const source = await fs.readFile(path.join(sketches, 'Firehose', 'Firehose.ino'), 'utf8');
        const patched = source.replace(
          `kSerialBaud = ${FIREHOSE_DEFAULT_BAUD}`,
          `kSerialBaud = ${baud}`,
        );
        // A renamed constant would leave every run at the default rate and still
        // pass, so the replace has to be seen to bite.
        if (baud !== FIREHOSE_DEFAULT_BAUD) expect(patched).not.toBe(source);
        await fs.writeFile(path.join(sketch, `Firehose${baud}.ino`), patched);

        const upload = await server.call<UploadData>(
          'arduino_upload',
          { sketch, fqbn: UNO_FQBN, port: env.port },
          { timeoutMs: UPLOAD_TIMEOUT_MS },
        );
        expect(upload.ok, upload.text).toBe(true);
        await pause(1_500);

        const { stats } = await withSession(server, { port: env.port, baud }, (sessionId) =>
          sampleFirehose(server, sessionId, FIREHOSE_MS),
        );
        console.error(
          `[hil] ${baud} baud: received=${stats.received} intact=${stats.intact} ` +
            `garbled=${stats.garbled} (pre=${stats.garbledPre} mid=${stats.garbledMid}) ` +
            `reversals=${stats.reversals} missing=${firehoseMissing(stats)} dropped=${stats.dropped} ` +
            `lines/s=${(stats.received / (FIREHOSE_MS / 1000)).toFixed(0)}`,
        );
        for (const sample of stats.garbledSamples) {
          console.error(
            `[hil] ${baud} baud garbled[${sample.phase} seqBefore=${sample.seqBefore}]: ${sample.text}`,
          );
        }
        for (const rev of stats.reversalSamples) {
          console.error(
            `[hil] ${baud} baud reversal: prevSeq=${rev.prevSeq} nextSeq=${rev.nextSeq}`,
          );
        }
        appendHilMetric(
          env.metricsFile,
          buildFirehoseMetricRecord(UNO_FQBN, baud, FIREHOSE_MS, stats),
        );

        expect(stats.received).toBeGreaterThan(0);
        expect(stats.intact).toBe(stats.received);
        expect(stats.garbledMid).toBe(0);
        expect(stats.reversals).toBe(0);
        expect(firehoseMissing(stats)).toBe(0);
        expect(stats.dropped).toBe(0);
      },
    );

    it(
      '19. pio_init, pio_build and pio_upload run a PlatformIO program on the UNO',
      async ({ skip }) => {
        if (pioGap) skip(pioGap);
        const { server, dir } = benchOf();
        const project = path.join(dir, 'pio-uno');

        const init = await server.call(
          'pio_init',
          { board: 'uno', dir: project, confirm: true },
          { timeoutMs: PIO_INIT_TIMEOUT_MS },
        );
        expect(init.ok, init.text).toBe(true);
        await fs.mkdir(path.join(project, 'src'), { recursive: true });
        await fs.writeFile(path.join(project, 'src', 'main.cpp'), PIO_PROGRAM);

        const build = await server.call<{ success: boolean }>(
          'pio_build',
          { dir: project },
          { timeoutMs: PIO_BUILD_TIMEOUT_MS },
        );
        expect(build.ok, build.text).toBe(true);
        // A failed compile is a successful call with success: false.
        expect(build.data?.success, build.text).toBe(true);

        const upload = await server.call(
          'pio_upload',
          { dir: project, port: env.port },
          { timeoutMs: PIO_UPLOAD_TIMEOUT_MS },
        );
        expect(upload.ok, upload.text).toBe(true);
        await pause(1_500);

        const read = await withSession(server, { port: env.port, baud: BAUD }, (sessionId) =>
          readUntil(server, sessionId, 'pio-uno alive', { timeoutMs: 10_000 }),
        );
        console.error(`[hil] ${head(upload.text, 120)} | ${read.matched}`);
        expect(read.matched, read.lines.join('\n')).toBeDefined();
      },
      PIO_INIT_TIMEOUT_MS + PIO_BUILD_TIMEOUT_MS + PIO_UPLOAD_TIMEOUT_MS + 200_000,
    );

    it(
      '20. arduino_upload leaves the UNO on AnalogTelemetry',
      async ({ skip }) => {
        if (arduinoGap) skip(arduinoGap);
        const { server, sketches } = benchOf();
        const result = await server.call<UploadData>(
          'arduino_upload',
          { sketch: path.join(sketches, 'AnalogTelemetry'), fqbn: UNO_FQBN, port: env.port },
          { timeoutMs: UPLOAD_TIMEOUT_MS },
        );

        expect(result.ok, result.text).toBe(true);
        expect(result.data?.executed, result.text).toBe(true);
      },
      UPLOAD_TIMEOUT_MS + 60_000,
    );
  },
);
