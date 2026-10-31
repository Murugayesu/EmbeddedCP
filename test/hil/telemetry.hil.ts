/**
 * Hardware in the loop: telemetry from a real board, through the whole path a user
 * takes. Auto-detection, reading, export, recording, and the dashboard's own checks.
 *
 * Written from what was run by hand on a XIAO ESP32-C3 and an UNO R3 on 2026-11-01.
 * This file has not itself been run yet, so nothing below is verified behaviour.
 *
 * The board runs `AnalogTelemetry`: `a0:861 a1:491 up:0.1` ten times a second at
 * 115200 baud, from `test/fixtures/sketches`.
 *
 * Opt-in. The `hil` project includes nothing unless `EMBEDDED_MCP_HIL=1`, and this
 * suite then skips itself unless the FQBN is a board it can verify.
 *
 *   EMBEDDED_MCP_HIL=1        enable the hardware suites
 *   EMBEDDED_MCP_HIL_PORT     the board's port, exactly as port_list shows it
 *   EMBEDDED_MCP_HIL_FQBN     esp32:esp32:XIAO_ESP32C3 or arduino:avr:uno
 *   EMBEDDED_MCP_HIL_PORT2    a second board's port. Without it (and FQBN2) the
 *                             two-board steps skip
 *   EMBEDDED_MCP_HIL_FQBN2    esp32:esp32:XIAO_ESP32C3 or arduino:avr:uno
 *
 * WHAT THIS SUITE WRITES. arduino_upload puts AnalogTelemetry on the board, and on a
 * second board when one is named, replacing whatever ran before. That is its only
 * write to any board. A XIAO must already be running Arduino firmware: arduino_upload
 * cannot flash one left on MicroPython. Exports and recordings go into the bench's
 * temporary folder, and the dashboard listens on loopback until step 8 stops it.
 *
 * It takes about a minute and a half. Each serial_open resets the board, so every
 * step that opens a session sees a fresh boot.
 *
 *   EMBEDDED_MCP_HIL=1 EMBEDDED_MCP_HIL_PORT=<port> EMBEDDED_MCP_HIL_FQBN=arduino:avr:uno \\
 *     EMBEDDED_MCP_HIL_PORT2=<port> EMBEDDED_MCP_HIL_FQBN2=esp32:esp32:XIAO_ESP32C3 \\
 *     npm run test:hil -- test/hil/telemetry.hil.ts
 *
 * The identity checks run in beforeAll, before any step: the USB id, esptool's word
 * on a XIAO's chip, and the second board's identity. If any fails, no step runs.
 */

import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RecordingStatus } from '../../src/core/telemetry/recorder.js';
import type { TelemetryReadResult, TelemetrySample } from '../../src/core/telemetry/types.js';
import type { ServerHarness, ToolOutcome } from '../integration/server-harness.js';
import type { Bench, SessionOpen } from './support.js';
import {
  boardGate,
  identityForFqbn,
  openBench,
  pause,
  readHilEnv,
  recordingSampleRows,
  requireBoard,
  requireEspTarget,
  requireSecondBoard,
  SECOND_XIAO_HINT,
  secondBoardGate,
  sessionIdOf,
  toolchainGap,
  UNO_FQBN,
  withSession,
  XIAO_FQBN,
} from './support.js';

const BAUD = 115_200;
const SKETCH = 'AnalogTelemetry';
const CHANNELS = ['a0', 'a1', 'up'];
const RUN_MS = 20_000;
const TWO_BOARD_RUN_MS = 10_000;
/** The sketch prints ten lines a second, so a run this long has about 200. */
const RATE_RANGE_HZ = { min: 8, max: 12 };
const SAMPLES_RANGE = { min: 160, max: 240 };
/** A recording starts with the first line and a poll of it ends a moment apart. */
const RECORDING_ROW_SLACK = 2;
/** Time for a USB board to come back, or an UNO's bootloader to give way, after a flash. */
const SETTLE_MS = 2_000;
/** An UNO's bootloader alone takes a second or two after the reset an open causes. */
const LOCK_TIMEOUT_MS = 15_000;
const UPLOAD_CALL_TIMEOUT_MS = 400_000;
const UPLOAD_STEP_TIMEOUT_MS = 450_000;
const REQUEST_TIMEOUT_MS = 5_000;
const DASHBOARD_URL = /^http:\/\/127\.0\.0\.1:(\d+)\/([0-9a-f]+)\/s\/([^/]+)\/$/;
/** `<label>-<stamp>`, where the stamp has no colons because Windows forbids them. */
const RECORDING_NAME = (label: string) => new RegExp(`^${label}-\\d{8}T\\d{6}Z(-\\d+)?\\.csv$`);

interface ExportData {
  format: string;
  path: string;
  samples: number;
  channels: string[];
  bytes: number;
  dropped: number;
  truncated?: boolean;
}

interface StopData {
  recording?: RecordingStatus;
}

interface OpenData extends SessionOpen {
  recording?: RecordingStatus;
  recordingError?: string;
}

interface DashboardData {
  url?: string;
  status: { running: boolean };
}

interface Reply {
  status: number;
  body: string;
}

const log = (message: string) => console.error(`[hil] ${message}`);

/**
 * A request with a Host header of our choosing.
 *
 * Not fetch: it forbids setting Host, so a test of the rebinding check through it
 * would send the real one and pass for the wrong reason. No shared agent either, so
 * a kept-alive socket cannot make a stopped server look as if it still answers.
 */
function request(port: number, pathname: string, host?: string): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: pathname,
        agent: false,
        timeout: REQUEST_TIMEOUT_MS,
        ...(host === undefined ? {} : { headers: { Host: host } }),
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          body += chunk;
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on('timeout', () => req.destroy(new Error(`${pathname} did not answer in time`)));
    req.on('error', reject);
    req.end();
  });
}

const env = readHilEnv();
const gate = boardGate(env, [XIAO_FQBN, UNO_FQBN]);
const secondGate = secondBoardGate(env);

describe.skipIf(gate)(
  `Telemetry from ${env.fqbn || '(no board)'} on ${env.port || '(no port)'}${gate ? ` (skipped: ${gate})` : ''}`,
  () => {
    let bench: Bench | undefined;
    let arduinoGap: string | undefined;
    let onTelemetry = false;
    let secondVerified = false;
    let secondOnTelemetry = false;

    /** Opened in step 2 and carried to step 5, so afterAll must be able to close it. */
    let session: string | undefined;
    let cursor: number | undefined;
    let samplesRead = 0;

    const benchOf = (): Bench => {
      if (!bench) throw new Error('beforeAll did not open the bench');
      return bench;
    };

    /** Reads until `until` passes or the time is up, adding up what arrived. */
    async function readFor(
      server: ServerHarness,
      sessionId: string,
      ms: number,
      since?: number,
      until?: (read: TelemetryReadResult) => boolean,
    ): Promise<{ last?: TelemetryReadResult; samples: TelemetrySample[]; dropped: number }> {
      const samples: TelemetrySample[] = [];
      let last: TelemetryReadResult | undefined;
      let dropped = 0;
      let next = since;
      const deadline = Date.now() + ms;
      do {
        const read = await server.callOk<TelemetryReadResult>('telemetry_read', {
          sessionId,
          waitMs: Math.max(0, Math.min(1_000, deadline - Date.now())),
          ...(next === undefined ? {} : { sinceSample: next }),
        });
        next = read.cursor;
        last = read;
        dropped += read.dropped;
        samples.push(...read.samples);
        if (until?.(read)) break;
      } while (Date.now() < deadline);
      return { samples, dropped, ...(last ? { last } : {}) };
    }

    /** Asserts a recording ended clean, with files named for its label, and returns its CSV. */
    async function finishedRecording(recording: RecordingStatus | undefined, label: string) {
      expect(recording, 'telemetry_stop returned no recording').toBeDefined();
      if (!recording) throw new Error('unreachable');
      expect(recording.state).toBe('finished');
      expect(recording.dropped).toBe(0);
      expect(recording.warnings).toEqual([]);
      expect(path.basename(recording.csv)).toMatch(RECORDING_NAME(label));
      expect(recording.report).toBe(recording.csv.replace(/\.csv$/, '.html'));
      const report = await fs.readFile(recording.report ?? '', 'utf8');
      expect(report.startsWith('<!doctype html>')).toBe(true);
      const csv = await fs.readFile(recording.csv, 'utf8');
      expect(csv.split('\n')[0]?.trimEnd()).toBe(`t_ms,text,${CHANNELS.join(',')},`);
      return recordingSampleRows(csv);
    }

    const upload = (server: ServerHarness, fqbn: string, port: string) =>
      server.call<{ executed: boolean }>(
        'arduino_upload',
        { sketch: path.join(benchOf().sketches, SKETCH), fqbn, port },
        { timeoutMs: UPLOAD_CALL_TIMEOUT_MS },
      );

    beforeAll(async () => {
      bench = await openBench();
      const board = identityForFqbn(env.fqbn);
      if (!board) throw new Error(`No identity is known for ${env.fqbn}. Nothing was written.`);
      await requireBoard(bench.server, env.port, board);
      // The USB id is shared across the ESP32 family, so a XIAO proves its chip too.
      if (env.fqbn === XIAO_FQBN) await requireEspTarget(bench.server, env.port, 'esp32c3');
      if (!secondGate) {
        await requireSecondBoard(bench.server, env);
        secondVerified = true;
      }
      arduinoGap = await toolchainGap(bench.server, 'arduino-cli');
    }, 240_000);

    afterAll(async () => {
      if (bench && session) {
        await bench.server.call('serial_close', { sessionId: session }).catch(() => undefined);
      }
      await bench?.close();
    });

    it(
      '1. arduino_upload puts AnalogTelemetry on the board',
      async ({ skip }) => {
        if (arduinoGap) skip(arduinoGap);
        const outcome = await upload(benchOf().server, env.fqbn, env.port);
        expect(outcome.ok, outcome.text).toBe(true);
        expect(outcome.data?.executed, outcome.text).toBe(true);
        onTelemetry = true;
        await pause(SETTLE_MS);
      },
      UPLOAD_STEP_TIMEOUT_MS,
    );

    it('2. serial_open with telemetry: true locks on labelled lines with the three channels', async ({
      skip,
    }) => {
      if (!onTelemetry) skip('step 1 did not put the sketch on the board.');
      const { server } = benchOf();
      const opened = await server.call<SessionOpen>('serial_open', {
        port: env.port,
        baud: BAUD,
        telemetry: true,
        label: 'telemetry',
      });
      session = sessionIdOf(opened);

      // `parser` reads csv until detection locks, so channels are what show the lock.
      const { last } = await readFor(
        server,
        session,
        LOCK_TIMEOUT_MS,
        undefined,
        (read) => read.channels.length > 0,
      );
      expect(last?.channels, 'no channels within the time allowed').toEqual(CHANNELS);
      expect(last?.parser).toBe('labelled');
      cursor = last?.cursor;
    }, 60_000);

    it('3. twenty seconds of telemetry_read lose nothing, at about ten samples a second', async ({
      skip,
    }) => {
      if (!session) skip('step 2 opened no session.');
      if (!session) return;
      const { samples, dropped, last } = await readFor(benchOf().server, session, RUN_MS, cursor);
      cursor = last?.cursor;
      samplesRead = samples.length;
      log(`step 3: samples=${samples.length} dropped=${dropped} rate=${last?.sampleRateHz} Hz`);

      expect(dropped).toBe(0);
      expect(samples.length).toBeGreaterThanOrEqual(SAMPLES_RANGE.min);
      expect(samples.length).toBeLessThanOrEqual(SAMPLES_RANGE.max);
      expect(last?.sampleRateHz).toBeGreaterThanOrEqual(RATE_RANGE_HZ.min);
      expect(last?.sampleRateHz).toBeLessThanOrEqual(RATE_RANGE_HZ.max);

      let previous: TelemetrySample | undefined;
      for (const sample of samples) {
        expect(Object.keys(sample.values)).toEqual(CHANNELS);
        for (const value of Object.values(sample.values)) expect(value).not.toBeNull();
        if (previous) {
          // The sketch's uptime: a step back would mean a reset mid-run.
          expect(sample.values.up ?? 0).toBeGreaterThanOrEqual(previous.values.up ?? 0);
          expect(sample.t).toBeGreaterThanOrEqual(previous.t);
        }
        previous = sample;
      }
    }, 60_000);

    it('4. telemetry_export writes a CSV whose rows match what was retained', async ({ skip }) => {
      if (!session) skip('step 2 opened no session.');
      if (!session) return;
      const { server, dir } = benchOf();
      // Stopped first, so the CSV and the report in step 5 describe the same records.
      await server.callOk('telemetry_stop', { sessionId: session });

      const file = path.join(dir, 'run.csv');
      const out = await server.callOk<ExportData>('telemetry_export', {
        sessionId: session,
        path: file,
        confirm: true,
      });
      expect(out.dropped).toBe(0);
      expect(out.truncated).toBeUndefined();
      expect(out.channels).toEqual(CHANNELS);
      expect(out.samples).toBeGreaterThanOrEqual(samplesRead);

      const rows = (await fs.readFile(file, 'utf8')).trimEnd().split('\n');
      expect(rows[0]).toBe(`t_ms,${CHANNELS.join(',')}`);
      expect(rows).toHaveLength(out.samples + 1);
    }, 60_000);

    it('5. telemetry_export writes an HTML report of the same samples', async ({ skip }) => {
      if (!session) skip('step 2 opened no session.');
      if (!session) return;
      const { server, dir } = benchOf();
      try {
        const csv = await fs.readFile(path.join(dir, 'run.csv'), 'utf8');
        const file = path.join(dir, 'run.html');
        const out = await server.callOk<ExportData>('telemetry_export', {
          sessionId: session,
          path: file,
          format: 'html',
          confirm: true,
        });
        expect(out.format).toBe('html');
        expect(out.samples).toBe(csv.trimEnd().split('\n').length - 1);
        const report = await fs.readFile(file, 'utf8');
        expect(report.startsWith('<!doctype html>')).toBe(true);
        for (const channel of CHANNELS) expect(report).toContain(channel);
      } finally {
        // A session left open here would hold the port and fail step 7 for no reason.
        await server.call('serial_close', { sessionId: session });
        session = undefined;
      }
    }, 60_000);

    it('6. a relative recordTo is refused before the port is opened', async () => {
      const { server } = benchOf();
      const outcome = await server.call('serial_open', {
        port: env.port,
        baud: BAUD,
        telemetry: true,
        recordTo: 'recordings',
        confirm: true,
      });
      expect(outcome.ok, outcome.text).toBe(false);
      expect(outcome.error?.code, outcome.text).toBe('INVALID_ARGUMENT');
      expect(outcome.text).toMatch(/absolute/);
      const listed = await server.callOk<{ sessions: Array<{ state: string }> }>('serial_list');
      expect(listed.sessions.filter((s) => s.state === 'open')).toEqual([]);
    }, 60_000);

    it('7. a recording from serial_open keeps every sample, and telemetry_stop writes both files', async ({
      skip,
    }) => {
      if (!onTelemetry) skip('step 1 did not put the sketch on the board.');
      const { server, dir } = benchOf();
      const label = 'hil-run';
      const { rows, samples } = await withSession(
        server,
        {
          port: env.port,
          baud: BAUD,
          telemetry: true,
          recordTo: path.join(dir, 'recordings'),
          label,
          confirm: true,
        },
        async (sessionId, opened) => {
          const started = (opened as ToolOutcome<OpenData>).data;
          expect(started?.recordingError).toBeUndefined();
          expect(started?.recording?.state).toBe('recording');

          const run = await readFor(server, sessionId, RUN_MS);
          const stopped = await server.callOk<StopData>('telemetry_stop', { sessionId });
          // What arrived between the last poll and the stop.
          const tail = await readFor(server, sessionId, 0, run.last?.cursor);
          const count = run.samples.length + tail.samples.length;
          log(`step 7: samples=${count} rows=${stopped.recording?.rows}`);
          return {
            rows: await finishedRecording(stopped.recording, label),
            samples: count,
          };
        },
      );
      expect(samples).toBeGreaterThanOrEqual(SAMPLES_RANGE.min);
      expect(Math.abs(rows.length - samples)).toBeLessThanOrEqual(RECORDING_ROW_SLACK);
    }, 90_000);

    it('8. telemetry_dashboard serves a loopback snapshot of the right channels', async ({
      skip,
    }) => {
      if (!onTelemetry) skip('step 1 did not put the sketch on the board.');
      const { server } = benchOf();
      await withSession(
        server,
        { port: env.port, baud: BAUD, telemetry: true, label: 'dashboard' },
        async (sessionId) => {
          await readFor(server, sessionId, LOCK_TIMEOUT_MS, undefined, (read) => {
            return read.channels.length > 0;
          });
          try {
            const started = await server.callOk<DashboardData>('telemetry_dashboard', {
              action: 'start',
              sessionId,
              confirm: true,
            });
            const match = DASHBOARD_URL.exec(started.url ?? '');
            expect(match, `not a loopback URL: ${started.url}`).not.toBeNull();
            const [, portText = '', token = '', id = ''] = match ?? [];
            const port = Number(portText);
            expect(id).toBe(sessionId);
            const page = `/${token}/s/${id}/`;

            const snapshot = await request(port, `${page}snapshot`);
            expect(snapshot.status, snapshot.body).toBe(200);
            const data = JSON.parse(snapshot.body) as { channels: string[] };
            expect(data.channels).toEqual(CHANNELS);

            // The token is checked first, so this has the right Host and a wrong token.
            const wrong = `/${'0'.repeat(token.length)}/s/${id}/snapshot`;
            expect((await request(port, wrong)).status).toBe(404);

            // And this has the right token, so only the Host can be what refuses it.
            const foreign = await request(port, `${page}snapshot`, 'evil.example');
            expect(foreign.status).toBe(403);

            const stopped = await server.callOk<DashboardData>('telemetry_dashboard', {
              action: 'stop',
            });
            expect(stopped.status.running).toBe(false);
            await expect(request(port, `${page}snapshot`)).rejects.toThrow();
          } finally {
            await server.call('telemetry_dashboard', { action: 'stop' });
          }
        },
      );
    }, 90_000);

    it(
      '9. arduino_upload puts AnalogTelemetry on the second board',
      async ({ skip }) => {
        if (secondGate) skip(secondGate);
        if (arduinoGap) skip(arduinoGap);
        if (!secondVerified) skip('the second board was not verified, so it is not written to.');
        const outcome = await upload(benchOf().server, env.fqbn2, env.port2);
        const hint = env.fqbn2 === XIAO_FQBN ? `\n\n${SECOND_XIAO_HINT}` : '';
        expect(outcome.ok, `${outcome.text}${hint}`).toBe(true);
        expect(outcome.data?.executed, outcome.text).toBe(true);
        secondOnTelemetry = true;
        await pause(SETTLE_MS);
      },
      UPLOAD_STEP_TIMEOUT_MS,
    );

    it('10. two boards record into two sessions at once, and neither disturbs the other', async ({
      skip,
    }) => {
      if (secondGate) skip(secondGate);
      if (!onTelemetry) skip('step 1 did not put the sketch on the board.');
      if (!secondOnTelemetry) skip('step 9 did not put the sketch on the second board.');
      const { server, dir } = benchOf();
      const recordTo = path.join(dir, 'two-boards');
      const open = (port: string, label: string) => ({
        port,
        baud: BAUD,
        telemetry: true,
        recordTo,
        label,
        confirm: true,
      });
      const [first, second] = await withSession(server, open(env.port, 'first'), async (firstId) =>
        withSession(server, open(env.port2, 'second'), async (secondId) => {
          await pause(TWO_BOARD_RUN_MS);
          const stop = (sessionId: string) =>
            server.callOk<StopData>('telemetry_stop', { sessionId });
          const stopped = [await stop(firstId), await stop(secondId)] as const;
          return [
            await finishedRecording(stopped[0].recording, 'first'),
            await finishedRecording(stopped[1].recording, 'second'),
          ] as const;
        }),
      );
      log(`step 10: first=${first.length} rows, second=${second.length} rows`);
      // About a hundred each, less whatever the two boards spend booting.
      expect(first.length).toBeGreaterThanOrEqual(60);
      expect(second.length).toBeGreaterThanOrEqual(60);
    }, 90_000);
  },
);
