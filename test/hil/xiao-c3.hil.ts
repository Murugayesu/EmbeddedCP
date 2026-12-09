/**
 * Hardware in the loop for a Seeed XIAO ESP32-C3: discovery, esptool, raw-image
 * flashing, a telemetry session across a probe, and a 921600 baud stream.
 *
 * Written from `campaign-xiao-c3.ts`, the exploratory script that drove the
 * same steps by hand, so each step has a guarantee a test can name. All 21 steps
 * passed on a XIAO ESP32-C3 on macOS on 2026-11-01.
 *
 * The board runs `AnalogTelemetry` (a0/a1/up lines ten times a second at 115200
 * baud, `ping` answered with `pong`) and then `Firehose` (numbered lines at
 * 921600 baud until told to `stop`), both from `test/fixtures/sketches`.
 *
 * Opt-in. The `hil` project includes nothing unless `EMBEDDED_MCP_HIL=1`, and
 * this suite then skips itself unless the configured FQBN is the XIAO's, so the
 * command for another board never reaches this one.
 *
 *   EMBEDDED_MCP_HIL=1            enable the hardware suites
 *   EMBEDDED_MCP_HIL_PORT         the board's port, exactly as port_list shows it
 *   EMBEDDED_MCP_HIL_FQBN         must be esp32:esp32:XIAO_ESP32C3
 *   EMBEDDED_MCP_HIL_BOOT_APP0    optional: boot_app0.bin, when it is not in an
 *                                 installed esp32 core
 *
 * WARNING: this suite WRITES TO THE BOARD. It writes the bootloader, partition
 * table, boot_app0 and an application with esp_flash (offsets 0x0, 0x8000,
 * 0xe000, 0x10000), then replaces the application with Firehose and again with
 * AnalogTelemetry through arduino_upload. Whatever was on the board is gone. Use
 * a board that is expendable, or back its flash up first.
 *
 *   EMBEDDED_MCP_HIL=1 EMBEDDED_MCP_HIL_PORT=<port> EMBEDDED_MCP_HIL_FQBN=esp32:esp32:XIAO_ESP32C3 npm run test:hil -- test/hil/xiao-c3.hil.ts
 *
 * Steps are ordered and depend on each other. A step whose prerequisite did not
 * happen (a missing toolchain, or a build that failed) skips with its reason
 * rather than failing a second time for the same cause. The identity checks
 * run in beforeAll, before any step: the USB id, and then esptool's word on the
 * chip, because that id is shared by every native-USB ESP32-C3, S3, C6 and H2. If
 * either fails, or esptool is missing, it throws, so no step runs and nothing is
 * written. That esptool query resets the board once.
 */

import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Bench, FlashImage, PortRow, ReadData, SessionOpen } from './support.js';
import {
  appendHilMetric,
  boardGate,
  buildEspImages,
  buildFirehoseMetricRecord,
  findBootApp0,
  findPort,
  firehoseMissing,
  head,
  NO_BOOT_APP0,
  openBench,
  pause,
  readHilEnv,
  readUntil,
  requireBoard,
  requireEspTarget,
  sampleFirehose,
  sessionIdOf,
  toolchainGap,
  withSession,
  XIAO_BOARD,
  XIAO_FQBN,
} from './support.js';

const TELEMETRY_BAUD = 115_200;
const FIREHOSE_BAUD = 921_600;
const TELEMETRY_LINE = /^a0:\d+ a1:\d+ up:\d+\.\d$/;
const TELEMETRY_BANNER = 'a0:\\d+ a1:\\d+ up:';
const UPTIME = /up:(\d+\.\d)/;
/** A sketch that has just started reports an uptime of a few seconds. */
const RESET_MAX_UPTIME_S = 15;
/** Ten seconds at ten lines a second is 100; leave room for the first partial second. */
const TELEMETRY_MIN_LINES = 80;
const SAMPLE_MS = 10_000;
/** A sustained rate far below the 921600 baud line limit, but above a trickle. */
const FIREHOSE_MIN_KIB_PER_S = 20;

/** The server's own flash timeout is 300 s; the call must outlast it to see its error. */
const FLASH_CALL_TIMEOUT_MS = 330_000;
/** arduino_upload compiles first (up to 330 s) and then uploads (180 s in the server). */
const UPLOAD_CALL_TIMEOUT_MS = 400_000;
const PROBE_CALL_TIMEOUT_MS = 90_000;
const QUICK_CALL_TIMEOUT_MS = 30_000;
/** The board needs a moment to re-enumerate after a flash before a port open is reliable. */
const SETTLE_MS = 1_500;

interface BoardFindData {
  usb?: { vid: string; pid?: string };
  matches: Array<{ id: string; name: string }>;
  total: number;
}

interface DoctorData {
  reports: Array<{ checks: Array<{ title: string; status: string; summary: string }> }>;
}

interface ChipInfoData {
  chip?: string;
  target?: string;
  port: string;
  command: string;
  flashSize?: string;
  suspendedSessions?: Array<{ sessionId: string; stateAfter: string }>;
}

interface FlashData {
  executed: boolean;
  mode: string;
  port: string;
  images: Array<{ offset: string; file: string; bytes: number }>;
  command: string;
  durationMs?: number;
  verified?: number;
  portAfter?: string;
}

interface UploadData {
  executed: boolean;
  durationMs?: number;
}

const env = readHilEnv();
const gate = boardGate(env, XIAO_FQBN);

const log = (message: string) => console.error(`[hil] ${message}`);

/** A prerequisite another step should have produced, or a skip saying it did not. */
function prerequisite<T>(value: T | undefined, reason: string, skip: (note?: string) => never): T {
  if (value === undefined) return skip(reason);
  return value;
}

function uptimeOf(line: string | undefined): number {
  const seconds = line === undefined ? undefined : UPTIME.exec(line)?.[1];
  return seconds === undefined ? Number.NaN : Number.parseFloat(seconds);
}

describe.skipIf(gate)(
  `Seeed XIAO ESP32-C3 on ${env.port || '(no port)'}${gate ? ` (skipped: ${gate})` : ''}`,
  () => {
    let bench: Bench | undefined;
    let arduinoGap: string | undefined;
    let esptoolGap: string | undefined;
    const bootApp0 = findBootApp0(env);
    let build: { built: FlashImage[]; inRoot: FlashImage[] } | undefined;
    /** Opened in step 12 and carried to step 17, so afterAll must be able to close it. */
    let telemetry: string | undefined;
    // Steps that read a sketch must not run on whatever the board held before.
    let telemetryFlashed = false;
    let firehoseFlashed = false;

    const benchOrThrow = (): Bench => {
      if (!bench) throw new Error('beforeAll did not open the bench');
      return bench;
    };

    beforeAll(async () => {
      bench = await openBench();
      // Before any step: a stale port name must fail here, not after a flash.
      await requireBoard(bench.server, env.port, XIAO_BOARD);
      await requireEspTarget(bench.server, env.port, 'esp32c3');
      arduinoGap = await toolchainGap(bench.server, 'arduino-cli');
      esptoolGap = await toolchainGap(bench.server, 'esptool');
    }, 240_000);

    afterAll(async () => {
      if (bench && telemetry) {
        await bench.server.call('serial_close', { sessionId: telemetry }).catch(() => undefined);
      }
      await bench?.close();
    });

    // ---- discovery ----------------------------------------------------------

    it('1. port_list shows the board with its chip and the USB-Serial-JTAG ids', async () => {
      const { server } = benchOrThrow();
      const data = await server.callOk<{ ports: PortRow[] }>('port_list', { refresh: true });

      const row = findPort(data.ports, env.port);
      expect(row, `${env.port} not in: ${data.ports.map((p) => p.path).join(', ')}`).toBeDefined();
      expect(`${row?.vendorId}:${row?.productId}`).toBe('303a:1001');
      expect(row?.chip).toBeTruthy();
      expect(row?.friendlyName).toBeTruthy();
      log(`step 1: ${row?.vendorId}:${row?.productId} ${row?.friendlyName} chip=${row?.chip}`);
    }, 90_000);

    it('2. board_find by USB id 303a:1001 names the XIAO ESP32-C3 among the matches', async () => {
      const { server } = benchOrThrow();
      // Every native-USB ESP chip reports this id, so a match list longer than
      // the default five could push the XIAO out of view.
      const outcome = await server.call<BoardFindData>(
        'board_find',
        { query: '303a:1001', limit: 20 },
        { timeoutMs: QUICK_CALL_TIMEOUT_MS },
      );
      expect(outcome.ok, outcome.text).toBe(true);
      expect(outcome.data?.usb?.vid, outcome.text).toBe('303a');
      expect(
        outcome.data?.matches.map((m) => m.id),
        outcome.text,
      ).toContain('xiao-esp32c3');
    }, 60_000);

    it('3. board_find by the name "xiao c3" finds the XIAO ESP32-C3', async () => {
      const { server } = benchOrThrow();
      const outcome = await server.call<BoardFindData>(
        'board_find',
        { query: 'xiao c3', limit: 20 },
        { timeoutMs: QUICK_CALL_TIMEOUT_MS },
      );
      expect(outcome.ok, outcome.text).toBe(true);
      expect(
        outcome.data?.matches.map((m) => m.id),
        outcome.text,
      ).toContain('xiao-esp32c3');
    }, 60_000);

    it('4. embedded_doctor with the board attached reports connected boards as ok', async () => {
      const { server } = benchOrThrow();
      const outcome = await server.call<DoctorData>(
        'embedded_doctor',
        {},
        { timeoutMs: PROBE_CALL_TIMEOUT_MS },
      );
      expect(outcome.ok, outcome.text).toBe(true);
      const check = outcome.data?.reports
        .flatMap((r) => r.checks)
        .find((c) => c.title === 'Connected boards');
      expect(check, outcome.text).toBeDefined();
      expect(check?.status, outcome.text).toBe('ok');
    }, 120_000);

    // ---- esptool: identify --------------------------------------------------

    it('5. esp_chip_info rejects dryRun because the probe cannot be previewed', async ({
      skip,
    }) => {
      if (esptoolGap) skip(esptoolGap);
      const { server } = benchOrThrow();
      // Unknown flags are refused before the handler can reset the board.
      const outcome = await server.call<ChipInfoData>(
        'esp_chip_info',
        { port: env.port, dryRun: true },
        { timeoutMs: PROBE_CALL_TIMEOUT_MS },
      );
      expect(outcome.ok, outcome.text).toBe(false);
      expect(outcome.text).toContain('dryRun');
      log(`step 5: ${head(outcome.text, 200)}`);
    }, 120_000);

    it('6. esp_chip_info identifies an ESP32-C3 with the default reset', async ({ skip }) => {
      if (esptoolGap) skip(esptoolGap);
      const { server } = benchOrThrow();
      const outcome = await server.call<ChipInfoData>(
        'esp_chip_info',
        { port: env.port },
        { timeoutMs: PROBE_CALL_TIMEOUT_MS },
      );
      expect(outcome.ok, outcome.text).toBe(true);
      expect(outcome.data?.chip, outcome.text).toMatch(/ESP32-C3/i);
      expect(outcome.data?.target, outcome.text).toBe('esp32c3');
      log(`step 6: ${head(outcome.text, 200)} flash=${outcome.data?.flashSize}`);
    }, 120_000);

    // ---- Arduino build, then esp_flash with raw images ----------------------

    it('7. arduino_compile builds AnalogTelemetry and its four images are copied under the project root', async ({
      skip,
    }) => {
      if (arduinoGap) skip(arduinoGap);
      const boot = prerequisite(bootApp0, NO_BOOT_APP0, skip);
      // Throws with the compile output when the build fails, so the steps that
      // need the images skip instead of repeating the failure.
      build = await buildEspImages(benchOrThrow(), 'AnalogTelemetry', XIAO_FQBN, boot);
      expect(build.built).toHaveLength(4);
      expect(build.inRoot).toHaveLength(4);
    }, 400_000);

    it('8. esp_flash refuses images outside the project roots with PATH_NOT_ALLOWED', async ({
      skip,
    }) => {
      const { built } = prerequisite(build, 'step 7 produced no images.', skip);
      const { server } = benchOrThrow();
      const outcome = await server.call('esp_flash', {
        port: env.port,
        images: built,
        confirm: true,
        dryRun: true,
      });
      expect(outcome.ok, outcome.text).toBe(false);
      expect(outcome.error?.code, outcome.text).toBe('PATH_NOT_ALLOWED');
    }, 60_000);

    it('9. esp_flash with dryRun shows the esptool command and writes nothing', async ({
      skip,
    }) => {
      if (esptoolGap) skip(esptoolGap);
      const { inRoot } = prerequisite(build, 'step 7 produced no images.', skip);
      const { server } = benchOrThrow();
      const outcome = await server.call<FlashData>(
        'esp_flash',
        { port: env.port, images: inRoot, dryRun: true },
        { timeoutMs: PROBE_CALL_TIMEOUT_MS },
      );
      expect(outcome.ok, outcome.text).toBe(true);
      expect(outcome.data?.executed, outcome.text).toBe(false);
      expect(outcome.data?.durationMs, outcome.text).toBeUndefined();
      expect(outcome.data?.mode, outcome.text).toBe('images');
      expect(
        outcome.data?.images.map((i) => i.offset),
        outcome.text,
      ).toEqual(['0x0', '0x8000', '0xe000', '0x10000']);
      expect(outcome.data?.command, outcome.text).toMatch(/write[-_]flash/);
      log(`step 9: ${head(outcome.text, 300)}`);
    }, 120_000);

    it('10. esp_flash with images and no confirm is refused with CONFIRMATION_REQUIRED', async ({
      skip,
    }) => {
      const { inRoot } = prerequisite(build, 'step 7 produced no images.', skip);
      const { server } = benchOrThrow();
      // The refusal comes before the port is touched, so this writes nothing.
      const outcome = await server.call('esp_flash', { port: env.port, images: inRoot });
      expect(outcome.ok, outcome.text).toBe(false);
      expect(outcome.error?.code, outcome.text).toBe('CONFIRMATION_REQUIRED');
    }, 60_000);

    it('11. esp_flash writes the four Arduino images to the board', async ({ skip }) => {
      if (esptoolGap) skip(esptoolGap);
      const { inRoot } = prerequisite(build, 'step 7 produced no images.', skip);
      const { server } = benchOrThrow();
      const outcome = await server.call<FlashData>(
        'esp_flash',
        { port: env.port, images: inRoot, confirm: true },
        { timeoutMs: FLASH_CALL_TIMEOUT_MS },
      );
      expect(outcome.ok, outcome.text).toBe(true);
      expect(outcome.data?.executed, outcome.text).toBe(true);
      expect(outcome.data?.images, outcome.text).toHaveLength(4);
      telemetryFlashed = true;
      log(
        `step 11: ${outcome.data?.durationMs} ms verified=${outcome.data?.verified} portAfter=${outcome.data?.portAfter}`,
      );
    }, 400_000);

    // ---- serial: the telemetry stream ---------------------------------------

    it('12. serial_open at 115200 with reset shows telemetry lines', async ({ skip }) => {
      if (!telemetryFlashed) skip('step 11 did not flash the telemetry sketch.');
      const { server } = benchOrThrow();
      await pause(SETTLE_MS);
      const opened = await server.call<SessionOpen>('serial_open', {
        port: env.port,
        baud: TELEMETRY_BAUD,
        label: 'telemetry',
      });
      // Kept before any assertion so afterAll can close it if one fails.
      telemetry = sessionIdOf(opened);

      const read = await readUntil(server, telemetry, TELEMETRY_BANNER, { timeoutMs: 5_000 });
      expect(read.matched, read.lines.join('\n')).toBeDefined();
      log(`step 12: first=${read.lines[0]?.slice(0, 60)} matched=${read.matched}`);
    }, 60_000);

    it('13. ten seconds of telemetry arrive well formed, at the sketch rate, with nothing dropped', async ({
      skip,
    }) => {
      const sessionId = prerequisite(telemetry, 'step 12 opened no session.', skip);
      const { server } = benchOrThrow();
      const start = await server.callOk<ReadData>('serial_read', { sessionId });
      let cursor = start.cursor;
      const all: string[] = [];
      let dropped = 0;
      const started = Date.now();
      while (Date.now() - started < SAMPLE_MS) {
        const read = await server.callOk<ReadData>('serial_read', {
          sessionId,
          sinceCursor: cursor,
          waitMs: 1_000,
        });
        cursor = read.cursor;
        all.push(...read.lines);
        dropped += read.dropped;
      }
      const wellFormed = all.filter((line) => TELEMETRY_LINE.test(line)).length;
      log(
        `step 13: lines=${all.length} wellFormed=${wellFormed} dropped=${dropped} rate=${(all.length / (SAMPLE_MS / 1000)).toFixed(1)}/s`,
      );
      expect(wellFormed, all.slice(0, 5).join('\n')).toBeGreaterThan(TELEMETRY_MIN_LINES);
      expect(dropped).toBe(0);
    }, 90_000);

    it('14. serial_write of ping is answered with pong by the telemetry sketch', async ({
      skip,
    }) => {
      const sessionId = prerequisite(telemetry, 'step 12 opened no session.', skip);
      const { server } = benchOrThrow();
      const before = await server.callOk<ReadData>('serial_read', { sessionId });
      await server.callOk('serial_write', { sessionId, data: 'ping', confirm: true });
      const read = await readUntil(server, sessionId, '^pong$', {
        sinceCursor: before.cursor,
        timeoutMs: 3_000,
      });
      expect(read.matched, read.lines.join('\n')).toBe('pong');
    }, 60_000);

    it('15. esp_chip_info while the session is open pauses it, then resumes it on fresh telemetry', async ({
      skip,
    }) => {
      if (esptoolGap) skip(esptoolGap);
      const sessionId = prerequisite(telemetry, 'step 12 opened no session.', skip);
      const { server } = benchOrThrow();
      // The cursor is taken first because without one the read would match
      // lines buffered before the probe and prove nothing about the resume.
      // The script read from the start; this is stricter than it was.
      const before = await server.callOk<ReadData>('serial_read', { sessionId });
      const probe = await server.call<ChipInfoData>(
        'esp_chip_info',
        { port: env.port },
        { timeoutMs: PROBE_CALL_TIMEOUT_MS },
      );
      expect(probe.ok, probe.text).toBe(true);
      expect(
        probe.data?.suspendedSessions?.map((s) => s.sessionId),
        probe.text,
      ).toContain(sessionId);

      const read = await readUntil(server, sessionId, 'a0:', {
        sinceCursor: before.cursor,
        timeoutMs: 6_000,
      });
      expect(read.matched, read.lines.join('\n')).toBeDefined();
      expect(read.events).toContain('suspended');
      expect(read.events).toContain('resumed');
      expect(read.state).toBe('open');
      log(`step 15: state=${read.state} events=${read.events.join(',')}`);
    }, 150_000);

    it('16. serial_list shows the telemetry session', async ({ skip }) => {
      const sessionId = prerequisite(telemetry, 'step 12 opened no session.', skip);
      const { server } = benchOrThrow();
      const listed = await server.callOk<{ sessions: Array<{ sessionId: string }> }>(
        'serial_list',
        {},
      );
      expect(listed.sessions.map((s) => s.sessionId)).toContain(sessionId);
    }, 60_000);

    it('17. serial_close closes the telemetry session', async ({ skip }) => {
      const sessionId = prerequisite(telemetry, 'step 12 opened no session.', skip);
      const { server } = benchOrThrow();
      const outcome = await server.call('serial_close', { sessionId });
      // Cleared whatever the result: the id is no longer worth a second close.
      telemetry = undefined;
      expect(outcome.ok, outcome.text).toBe(true);
    }, 60_000);

    it('18. serial_open with dtr:false still resets a USB-Serial-JTAG board, and says so', async ({
      skip,
    }) => {
      if (!telemetryFlashed) skip('step 11 did not flash the telemetry sketch.');
      const { server } = benchOrThrow();
      // Seen on the XIAO: the host-side open resets the chip whatever DTR says,
      // so the honest report is resetLikely true with a reason, and a small uptime.
      const { uptime, resetLikely, resetReason } = await withSession(
        server,
        { port: env.port, baud: TELEMETRY_BAUD, dtr: false, rts: false, label: 'no-reset' },
        async (sessionId, opened) => {
          const read = await readUntil(server, sessionId, 'up:(\\d+\\.\\d)', { timeoutMs: 4_000 });
          expect(read.matched, read.lines.join('\n')).toBeDefined();
          return {
            uptime: uptimeOf(read.matched),
            resetLikely: opened.data?.resetLikely,
            resetReason: opened.data?.resetReason,
          };
        },
      );
      log(`step 18: uptime=${uptime}s resetLikely=${resetLikely} reason=${resetReason}`);
      expect(resetLikely).toBe(true);
      expect(Number.isFinite(uptime)).toBe(true);
      expect(uptime).toBeLessThan(RESET_MAX_UPTIME_S);
    }, 60_000);

    // ---- throughput: Firehose at 921600 -------------------------------------

    it('19. arduino_upload flashes the Firehose sketch', async ({ skip }) => {
      if (arduinoGap) skip(arduinoGap);
      const { server, sketches } = benchOrThrow();
      const outcome = await server.call<UploadData>(
        'arduino_upload',
        { sketch: path.join(sketches, 'Firehose'), fqbn: XIAO_FQBN, port: env.port },
        { timeoutMs: UPLOAD_CALL_TIMEOUT_MS },
      );
      expect(outcome.ok, outcome.text).toBe(true);
      expect(outcome.data?.executed, outcome.text).toBe(true);
      firehoseFlashed = true;
    }, 450_000);

    it('20. firehose: ten seconds at 921600 baud arrive with every received line intact', async ({
      skip,
    }) => {
      if (!firehoseFlashed) skip('step 19 did not flash the Firehose sketch.');
      const { server } = benchOrThrow();
      await pause(SETTLE_MS);
      const { stats, stopped } = await withSession(
        server,
        { port: env.port, baud: FIREHOSE_BAUD, label: 'firehose' },
        async (sessionId) => {
          const sampled = await sampleFirehose(server, sessionId, SAMPLE_MS);
          await server.callOk('serial_write', { sessionId, data: 'stop', confirm: true });
          const tail = await readUntil(server, sessionId, '^stopped$', {
            sinceCursor: sampled.cursor,
            timeoutMs: 2_000,
          });
          return { stats: sampled.stats, stopped: tail.matched !== undefined };
        },
      );
      log(
        `step 20: received=${stats.received} intact=${stats.intact} garbled=${stats.garbled} ` +
          `(pre=${stats.garbledPre} mid=${stats.garbledMid}) reversals=${stats.reversals} ` +
          `seqSpan=${stats.last - stats.first + 1} missing=${firehoseMissing(stats)} ` +
          `droppedBytes=${stats.dropped} kB/s=${(stats.bytes / (SAMPLE_MS / 1000) / 1024).toFixed(1)} stopped=${stopped}`,
      );
      appendHilMetric(
        env.metricsFile,
        buildFirehoseMetricRecord(XIAO_FQBN, FIREHOSE_BAUD, SAMPLE_MS, stats),
      );
      expect(stats.received).toBeGreaterThan(0);
      expect(stats.intact).toBe(stats.received);
      expect(stats.garbledMid).toBe(0);
      expect(stats.reversals).toBe(0);
      expect(firehoseMissing(stats)).toBe(0);
      expect(stats.dropped).toBe(0);
      expect(stats.bytes / (SAMPLE_MS / 1000) / 1024).toBeGreaterThanOrEqual(
        FIREHOSE_MIN_KIB_PER_S,
      );
    }, 120_000);

    // ---- leave the board on AnalogTelemetry ---------------------------------

    it('21. arduino_upload puts AnalogTelemetry back on the board', async ({ skip }) => {
      if (arduinoGap) skip(arduinoGap);
      const { server, sketches } = benchOrThrow();
      const outcome = await server.call<UploadData>(
        'arduino_upload',
        { sketch: path.join(sketches, 'AnalogTelemetry'), fqbn: XIAO_FQBN, port: env.port },
        { timeoutMs: UPLOAD_CALL_TIMEOUT_MS },
      );
      expect(outcome.ok, outcome.text).toBe(true);
      expect(outcome.data?.executed, outcome.text).toBe(true);
    }, 450_000);
  },
);
