/**
 * Hardware in the loop for an Arduino UNO Q (`arduino:zephyr:unoq`).
 *
 * Opt-in only. The `hil` project includes nothing unless `EMBEDDED_MCP_HIL=1`,
 * and this suite skips itself unless `EMBEDDED_MCP_HIL_FQBN=arduino:zephyr:unoq`.
 *
 *   EMBEDDED_MCP_HIL=1               enable the hil project
 *   EMBEDDED_MCP_HIL_PORT            the UNO Q's port, exactly as port_list shows it
 *   EMBEDDED_MCP_HIL_FQBN            arduino:zephyr:unoq
 *   EMBEDDED_MCP_HIL_UNOQ_WRITE=1    explicit opt-in required for any real upload
 *   EMBEDDED_MCP_HIL_UNOQ_RESTORE    user-supplied path to the original/restore
 *                                    sketch folder (<Name>/<Name>.ino) uploaded in
 *                                    afterAll/finally (no automatic fallback;
 *                                    caller is responsible for supplying the true
 *                                    pre-test sketch to restore original state)
 *
 * Read-only discovery, compile, and dry-run upload checks run when `EMBEDDED_MCP_HIL=1`
 * and identity (`2341:0078` + `arduino:zephyr:unoq`) is confirmed. Real upload and
 * post-upload serial/telemetry performance checks remain skipped unless both
 * `EMBEDDED_MCP_HIL_UNOQ_WRITE=1` and a valid `EMBEDDED_MCP_HIL_UNOQ_RESTORE`
 * sketch directory are provided. Real uploads omit the confirm flag so the server's
 * `BOARD_MISMATCH` guard stays active; run under `EMBEDDED_MCP_CONFIRM=destructive`
 * (the default; `EMBEDDED_MCP_CONFIRM=always` will fail closed).
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { portKey } from '../../src/core/os/ports.js';
import type { ServerHarness } from '../integration/server-harness.js';
import type { Bench, PortRow, SessionOpen } from './support.js';
import {
  boardGate,
  findPort,
  openBench,
  readHilEnv,
  requireUnoQBoard,
  requireUnoQRestorePort,
  toolchainGap,
  UNO_Q_FQBN,
  unoQRestoreSketchName,
  unoQWriteGate,
} from './support.js';

const BAUD = 115_200;
const SAMPLE_MS = 5_000;
/** AnalogTelemetry emits at 10 Hz (kSampleIntervalMs = 100); require >= 50% over 5s. */
const MIN_TELEMETRY_SAMPLES = 25;
const MIN_TELEMETRY_SAMPLES_PER_SEC = 5;
const MAX_SERIAL_OPEN_MS = 5_000;
const MAX_TELEMETRY_READ_MS = 1_000;
const MAX_SERIAL_CLOSE_MS = 2_000;
const COMPILE_TIMEOUT_MS = 300_000;
const UPLOAD_TIMEOUT_MS = 400_000;
const QUICK_TIMEOUT_MS = 60_000;

interface BoardFindData {
  matches: Array<{ id: string; build?: { arduino?: { fqbn?: string } } }>;
}

interface CoreListData {
  cores: Array<{ id: string; installedVersion?: string }>;
}

interface BoardListData {
  boards: Array<{ port: string; fqbn?: string }>;
}

interface CompileData {
  success: boolean;
  errors: number;
  artifacts: string[];
  sections: Array<{ name: string; size: number; maxSize?: number }>;
}

interface UploadData {
  executed: boolean;
  port?: string;
  portAfter?: string;
  boardCheck?: { status: string; detected?: string[] };
}

/**
 * Verifies exact UNO Q identity (`2341:0078` + `arduino:zephyr:unoq`) and runs a
 * `dryRun: true` check before the real `arduino_upload`. Omits the confirm flag so
 * production `BOARD_MISMATCH` enforcement is never bypassed (requires
 * `EMBEDDED_MCP_CONFIRM=destructive`, the default; `always` fails closed).
 */
async function safeUnoQUpload(
  server: ServerHarness,
  sketch: string,
  port: string,
): Promise<UploadData> {
  await requireUnoQBoard(server, port);
  const dry = await server.callOk<UploadData>(
    'arduino_upload',
    {
      sketch,
      fqbn: UNO_Q_FQBN,
      port,
      dryRun: true,
    },
    { timeoutMs: QUICK_TIMEOUT_MS },
  );
  if (dry.boardCheck?.status === 'mismatch') {
    throw new Error(`Refusing UNO Q upload on ${port}: dry-run detected boardCheck mismatch.`);
  }
  const res = await server.callOk<UploadData>(
    'arduino_upload',
    {
      sketch,
      fqbn: UNO_Q_FQBN,
      port,
    },
    { timeoutMs: UPLOAD_TIMEOUT_MS },
  );
  if (res.boardCheck?.status === 'mismatch') {
    throw new Error(`UNO Q upload on ${port} reported boardCheck mismatch.`);
  }
  return res;
}

interface TelemetryReadData {
  channels: string[];
  samples: Array<{ t: number; values: Record<string, number | null> }>;
  lines: Array<{ t: number; line: string }>;
}

const env = readHilEnv();
const gate = boardGate(env, UNO_Q_FQBN);
const writeGate = unoQWriteGate(env);

describe.skipIf(gate)(
  `Arduino UNO Q on ${env.port || '(no port)'}${gate ? ` (skipped: ${gate})` : ''}`,
  () => {
    let bench: Bench | undefined;
    let arduinoGap: string | undefined;
    let restoreSketchDir: string | undefined;
    let restorePort: string | undefined;
    let uploaded = false;

    const benchOrThrow = (): Bench => {
      if (!bench) throw new Error('beforeAll did not open the bench');
      return bench;
    };

    beforeAll(async () => {
      bench = await openBench();
      // Confirm both USB 2341:0078 and arduino_list_boards arduino:zephyr:unoq before any step.
      await requireUnoQBoard(bench.server, env.port);
      arduinoGap = await toolchainGap(bench.server, 'arduino-cli');
    }, QUICK_TIMEOUT_MS);

    afterAll(async () => {
      try {
        if (uploaded && bench && restoreSketchDir) {
          const targetPort = await requireUnoQRestorePort(bench.server, env.port, restorePort);
          await safeUnoQUpload(bench.server, restoreSketchDir, targetPort);
        }
      } finally {
        await bench?.close();
      }
    }, UPLOAD_TIMEOUT_MS);

    it('1. verifies 2341:0078 and arduino:zephyr:unoq identity via read-only discovery', async () => {
      const { server } = benchOrThrow();
      const find = await server.callOk<BoardFindData>(
        'board_find',
        { query: 'UNO Q' },
        { timeoutMs: QUICK_TIMEOUT_MS },
      );
      expect(find.matches.some((m) => m.build?.arduino?.fqbn === UNO_Q_FQBN)).toBe(true);

      const ports = await server.callOk<{ ports: PortRow[] }>(
        'port_list',
        { refresh: true },
        { timeoutMs: QUICK_TIMEOUT_MS },
      );
      const row = findPort(ports.ports, env.port);
      expect(row?.vendorId?.toLowerCase()).toBe('2341');
      expect(row?.productId?.toLowerCase()).toBe('0078');

      const boards = await server.callOk<BoardListData>(
        'arduino_list_boards',
        {},
        { timeoutMs: QUICK_TIMEOUT_MS },
      );
      expect(
        boards.boards.some((b) => portKey(b.port) === portKey(env.port) && b.fqbn === UNO_Q_FQBN),
      ).toBe(true);
    });

    it('2. confirms arduino:zephyr core and board details', async ({ skip }) => {
      if (arduinoGap) skip(arduinoGap);
      const { server } = benchOrThrow();

      const cores = await server.callOk<CoreListData>(
        'arduino_list_cores',
        {},
        { timeoutMs: QUICK_TIMEOUT_MS },
      );
      expect(cores.cores.some((c) => c.id === 'arduino:zephyr')).toBe(true);

      const details = await server.callOk<{ fqbn: string }>(
        'arduino_board_details',
        { fqbn: UNO_Q_FQBN },
        { timeoutMs: QUICK_TIMEOUT_MS },
      );
      expect(details.fqbn).toBe(UNO_Q_FQBN);
    });

    it(
      '3. compiles Blink and AnalogTelemetry for arduino:zephyr:unoq without touching the board',
      async ({ skip }) => {
        if (arduinoGap) skip(arduinoGap);
        const b = benchOrThrow();

        for (const name of ['Blink', 'AnalogTelemetry']) {
          const compiled = await b.server.callOk<CompileData>(
            'arduino_compile',
            {
              sketch: path.join(b.sketches, name),
              fqbn: UNO_Q_FQBN,
            },
            { timeoutMs: COMPILE_TIMEOUT_MS },
          );
          expect(compiled.success).toBe(true);
          expect(compiled.errors).toBe(0);
          expect(compiled.artifacts.length).toBeGreaterThan(0);
        }
      },
      COMPILE_TIMEOUT_MS * 2,
    );

    it(
      '4. produces a dry-run upload plan without writing to the board',
      async ({ skip }) => {
        if (arduinoGap) skip(arduinoGap);
        const b = benchOrThrow();

        const dry = await b.server.callOk<UploadData>(
          'arduino_upload',
          {
            sketch: path.join(b.sketches, 'AnalogTelemetry'),
            fqbn: UNO_Q_FQBN,
            port: env.port,
            dryRun: true,
          },
          { timeoutMs: QUICK_TIMEOUT_MS },
        );
        expect(dry.executed).toBe(false);
      },
      QUICK_TIMEOUT_MS,
    );

    it.skipIf(writeGate)(
      `5. uploads AnalogTelemetry with explicit write opt-in and restore path${writeGate ? ` (skipped: ${writeGate})` : ''}`,
      async ({ skip }) => {
        if (arduinoGap) skip(arduinoGap);
        const b = benchOrThrow();
        await requireUnoQBoard(b.server, env.port);

        const sketchName = unoQRestoreSketchName(env.unoQRestore);
        const targetRestore = path.join(b.sketches, 'uno-q-restore', sketchName);
        await fs.mkdir(path.dirname(targetRestore), { recursive: true });
        await fs.cp(env.unoQRestore, targetRestore, { recursive: true });

        // Compile-verify the caller's restore sketch before touching the board.
        const restoreCompile = await b.server.callOk<CompileData>(
          'arduino_compile',
          {
            sketch: targetRestore,
            fqbn: UNO_Q_FQBN,
          },
          { timeoutMs: COMPILE_TIMEOUT_MS },
        );
        expect(restoreCompile.success).toBe(true);
        expect(restoreCompile.errors).toBe(0);
        restoreSketchDir = targetRestore;

        uploaded = true;
        const res = await safeUnoQUpload(
          b.server,
          path.join(b.sketches, 'AnalogTelemetry'),
          env.port,
        );
        restorePort = res.portAfter ?? env.port;
        expect(res.executed).toBe(true);
      },
      COMPILE_TIMEOUT_MS + UPLOAD_TIMEOUT_MS,
    );

    it.skipIf(writeGate)(
      '6. measures bounded serial/telemetry performance after verified upload',
      async ({ skip }) => {
        if (!uploaded) skip('Requires verified UNO Q upload from step 5.');
        const { server } = benchOrThrow();
        const activePort = await requireUnoQRestorePort(server, env.port, restorePort);

        const tOpen = performance.now();
        const opened = await server.callOk<SessionOpen>(
          'serial_open',
          {
            port: activePort,
            baud: BAUD,
            telemetry: true,
          },
          { timeoutMs: QUICK_TIMEOUT_MS },
        );
        const openMs = performance.now() - tOpen;
        const sessionId = opened.session?.sessionId;
        if (!sessionId) throw new Error('serial_open returned no sessionId');

        try {
          const sampleStart = performance.now();
          await new Promise((resolve) => setTimeout(resolve, SAMPLE_MS));
          const tRead = performance.now();
          const tel = await server.callOk<TelemetryReadData>(
            'telemetry_read',
            {
              sessionId,
              maxSamples: 200,
            },
            { timeoutMs: QUICK_TIMEOUT_MS },
          );
          const readMs = performance.now() - tRead;
          const elapsedSec = (performance.now() - sampleStart) / 1000;
          const samplesPerSec = tel.samples.length / Math.max(0.1, elapsedSec);

          expect(openMs).toBeLessThanOrEqual(MAX_SERIAL_OPEN_MS);
          expect(readMs).toBeLessThanOrEqual(MAX_TELEMETRY_READ_MS);
          expect(tel.channels).toEqual(expect.arrayContaining(['a0', 'a1', 'up']));
          expect(tel.samples.length).toBeGreaterThanOrEqual(MIN_TELEMETRY_SAMPLES);
          expect(samplesPerSec).toBeGreaterThanOrEqual(MIN_TELEMETRY_SAMPLES_PER_SEC);
        } finally {
          const tClose = performance.now();
          await server.call('serial_close', { sessionId }, { timeoutMs: QUICK_TIMEOUT_MS });
          expect(performance.now() - tClose).toBeLessThanOrEqual(MAX_SERIAL_CLOSE_MS);
        }
      },
      QUICK_TIMEOUT_MS,
    );
  },
);
