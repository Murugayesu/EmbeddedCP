/**
 * Hardware-free in-process performance suite.
 *
 * Exercises internal throughput, memory growth, result-envelope capping,
 * concurrent reads, 59-tool registration, and shutdown while work is active
 * using FakeSerialBackend and FakeProcessRunner.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import { ConfigSchema } from '../../src/core/config/schema.js';
import { EmbeddedError } from '../../src/core/errors.js';
import { silentLogger } from '../../src/core/logging.js';
import { currentOsInfo } from '../../src/core/os/platform.js';
import type { LongLivedRunner, ProcessRunner } from '../../src/core/process/runner.js';
import { FakeSerialBackend } from '../../src/core/serial/backends/fake.js';
import { SerialSessionManager } from '../../src/core/serial/manager.js';
import { TelemetryHub, TelemetryRecorders } from '../../src/core/telemetry/index.js';
import { errorResult, okResult } from '../../src/mcp/result.js';
import { createContext, createServer } from '../../src/server.js';
import { FakeProcessRunner } from '../helpers/fake-runner.js';

/** Fixed thresholds set BEFORE measurement. */
const PERF_THRESHOLDS = {
  toolCount: 59,
  registrationMs: 250,
  serialTelemetryRecords: 200_000,
  serialTelemetryMinLinesPerSec: 50_000,
  serialTelemetryIngestMs: 4_000,
  readLatencyP95Ms: 25,
  boundedCapacity: 50_000,
  maxRssGrowthMiB: 150,
  maxHeapGrowthMiB: 100,
  envelopeCapP95Ms: 50,
  concurrent64Ms: 1_000,
  shutdownActiveMs: 2_000,
};

function p95(samples: number[]): number {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)] ?? 0;
}

function reportMetric(metric: string, values: Record<string, number>): void {
  process.stdout.write(`[perf] ${JSON.stringify({ metric, ...values })}\n`);
}

function createPerfRunner(): ProcessRunner & LongLivedRunner {
  const base = new FakeProcessRunner();
  return Object.assign(base, {
    spawnLongLived(): never {
      throw new Error('Unexpected spawnLongLived in hardware-free performance test');
    },
  });
}

describe('Embedded MCP hardware-free performance suite', () => {
  it('registers all 59 tools within budget', async () => {
    const config = ConfigSchema.parse({});
    const start = performance.now();
    const ctx = createContext({
      os: currentOsInfo(),
      config,
      logger: silentLogger(),
      version: '0.1.0-perf',
      runner: createPerfRunner(),
    });
    try {
      const server = createServer(ctx);
      const elapsedMs = performance.now() - start;
      const registered = (server as unknown as { _registeredTools?: Record<string, unknown> })
        ._registeredTools;
      reportMetric('registration', {
        toolCount: Object.keys(registered ?? {}).length,
        registrationMs: Number(elapsedMs.toFixed(2)),
      });
      expect(registered).toBeDefined();
      expect(Object.keys(registered ?? {}).length).toBe(PERF_THRESHOLDS.toolCount);
      expect(elapsedMs).toBeLessThanOrEqual(PERF_THRESHOLDS.registrationMs);
    } finally {
      await ctx.shutdown();
    }
  });

  it('sustains synthetic serial + telemetry throughput and bounded read latency', async () => {
    const backend = new FakeSerialBackend();
    const sessions = new SerialSessionManager({
      config: ConfigSchema.parse({}),
      logger: silentLogger(),
      backends: [backend],
    });
    const hub = new TelemetryHub({ sessions, logger: silentLogger() });
    const { sessionId } = await sessions.open('/dev/cu.usbmodem-perf', { baud: 115_200 });
    hub.start(sessionId, {
      parser: 'csv',
      channelNames: ['temp', 'voltage', 'current'],
      capacity: PERF_THRESHOLDS.serialTelemetryRecords,
    });

    const conn = backend.latest();
    const batchSize = 1024;
    const total = PERF_THRESHOLDS.serialTelemetryRecords;
    const start = performance.now();
    for (let sent = 0; sent < total; sent += batchSize) {
      const lines: string[] = [];
      for (let i = sent; i < sent + batchSize && i < total; i++) {
        lines.push(`${(i % 100) * 0.5},${3.3 + (i % 5) * 0.01},${(i % 50) * 2}\n`);
      }
      conn.emit(lines.join(''));
    }
    const ingestMs = performance.now() - start;
    const linesPerSec = (total * 1000) / ingestMs;
    reportMetric('serial_telemetry_ingest', {
      records: total,
      ingestMs: Number(ingestMs.toFixed(2)),
      linesPerSec: Number(linesPerSec.toFixed(1)),
    });

    expect(hub.status(sessionId).cursor).toBe(total);
    expect(ingestMs).toBeLessThanOrEqual(PERF_THRESHOLDS.serialTelemetryIngestMs);
    expect(linesPerSec).toBeGreaterThanOrEqual(PERF_THRESHOLDS.serialTelemetryMinLinesPerSec);

    const readSamples: number[] = [];
    for (let i = 0; i < 40; i++) {
      const t0 = performance.now();
      const tel = hub.read(sessionId, total - 100, 100);
      const ser = await sessions.read(sessionId, { maxBytes: 4096 });
      readSamples.push(performance.now() - t0);
      expect(tel.samples.length).toBe(100);
      expect(ser.lines.length).toBeGreaterThan(0);
    }
    const readP95Ms = p95(readSamples);
    reportMetric('cursor_read', {
      samples: readSamples.length,
      readP95Ms: Number(readP95Ms.toFixed(2)),
    });
    expect(readP95Ms).toBeLessThanOrEqual(PERF_THRESHOLDS.readLatencyP95Ms);

    const concurrentStart = performance.now();
    await Promise.all(
      Array.from({ length: 64 }, (_, i) =>
        Promise.resolve().then(() => {
          const tel = hub.read(sessionId, total - 50 - (i % 10), 50);
          expect(tel.samples.length).toBe(50);
        }),
      ),
    );
    const concurrentMs = performance.now() - concurrentStart;
    reportMetric('concurrent_reads', {
      count: 64,
      concurrent64Ms: Number(concurrentMs.toFixed(2)),
    });
    expect(concurrentMs).toBeLessThanOrEqual(PERF_THRESHOLDS.concurrent64Ms);

    await sessions.closeAll();
  });

  it('bounds RSS and heap growth under ring-buffer eviction', async () => {
    const backend = new FakeSerialBackend();
    const sessions = new SerialSessionManager({
      config: ConfigSchema.parse({}),
      logger: silentLogger(),
      backends: [backend],
    });
    const hub = new TelemetryHub({ sessions, logger: silentLogger() });
    const { sessionId } = await sessions.open('/dev/cu.usbmodem-rss', { baud: 115_200 });
    hub.start(sessionId, {
      parser: 'csv',
      channelNames: ['a', 'b', 'c'],
      capacity: PERF_THRESHOLDS.boundedCapacity,
    });

    const before = process.memoryUsage();
    const conn = backend.latest();
    const batchSize = 1024;
    const total = PERF_THRESHOLDS.serialTelemetryRecords;
    for (let sent = 0; sent < total; sent += batchSize) {
      const lines: string[] = [];
      for (let i = sent; i < sent + batchSize && i < total; i++) {
        lines.push(`${i % 512},${(i % 7) * 0.5},${(i % 100) / 4}\n`);
      }
      conn.emit(lines.join(''));
    }
    const after = process.memoryUsage();
    const rssGrowthMiB = (after.rss - before.rss) / 1024 ** 2;
    const heapGrowthMiB = (after.heapUsed - before.heapUsed) / 1024 ** 2;
    reportMetric('memory_growth', {
      records: total,
      boundedCapacity: PERF_THRESHOLDS.boundedCapacity,
      rssGrowthMiB: Number(rssGrowthMiB.toFixed(2)),
      heapGrowthMiB: Number(heapGrowthMiB.toFixed(2)),
    });

    expect(hub.status(sessionId).dropped).toBe(total - PERF_THRESHOLDS.boundedCapacity);
    expect(rssGrowthMiB).toBeLessThanOrEqual(PERF_THRESHOLDS.maxRssGrowthMiB);
    expect(heapGrowthMiB).toBeLessThanOrEqual(PERF_THRESHOLDS.maxHeapGrowthMiB);

    await sessions.closeAll();
  });

  it('enforces large-result envelope caps quickly on 1 MiB payloads', () => {
    const bigText = 'A'.repeat(1024 * 1024);
    const bigData = {
      items: Array.from({ length: 5000 }, (_, i) => ({ id: i, text: 'x'.repeat(200) })),
    };
    const bigErr = new EmbeddedError('TOOL_FAILED', bigText, {
      hint: 'Check wiring',
      remediation: ['Step 1', 'Step 2', 'Step 3'],
      stderrTail: bigText,
    });

    const samples: number[] = [];
    for (const maxChars of [40_000, 2_000]) {
      for (let i = 0; i < 10; i++) {
        const t0 = performance.now();
        const okRes = okResult(bigText, bigData, { maxChars });
        const errRes = errorResult(bigErr, maxChars);
        samples.push(performance.now() - t0);

        const okBytes = Buffer.byteLength(JSON.stringify(okRes), 'utf8');
        const errBytes = Buffer.byteLength(JSON.stringify(errRes), 'utf8');
        expect(okBytes).toBeLessThanOrEqual(maxChars);
        expect(errBytes).toBeLessThanOrEqual(maxChars);
        expect((okRes.structuredContent as { truncated?: boolean }).truncated).toBe(true);
        expect((errRes.structuredContent as { truncated?: boolean }).truncated).toBe(true);
      }
    }
    const envelopeCapP95Ms = p95(samples);
    reportMetric('envelope_cap', {
      samples: samples.length,
      envelopeCapP95Ms: Number(envelopeCapP95Ms.toFixed(2)),
    });
    expect(envelopeCapP95Ms).toBeLessThanOrEqual(PERF_THRESHOLDS.envelopeCapP95Ms);
  });

  it('shuts down cleanly while synthetic serial, telemetry, recording, and reads are active', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'embedded-mcp-shutdown-perf-'));
    const backend = new FakeSerialBackend();
    const config = ConfigSchema.parse({ projectRoots: [tempDir] });
    const logger = silentLogger();
    const sessions = new SerialSessionManager({ config, logger, backends: [backend] });
    const telemetry = new TelemetryHub({ sessions, logger });
    const recorders = new TelemetryRecorders({
      telemetry,
      sessions,
      roots: [tempDir],
      logger,
    });

    let timer: ReturnType<typeof setInterval> | undefined;
    try {
      const { sessionId } = await sessions.open('/dev/cu.usbmodem-active', { baud: 115_200 });
      telemetry.start(sessionId, { parser: 'csv', channelNames: ['x', 'y'] });
      await recorders.start(sessionId, tempDir);

      const conn = backend.latest();
      let seq = 0;
      timer = setInterval(() => {
        conn.emit(`${seq++},${seq * 0.1}\n`);
      }, 5);

      // Start an active long-poll read before initiating shutdown.
      const pendingRead = sessions.read(sessionId, { sinceCursor: 1_000_000, waitMs: 5_000 });

      const t0 = performance.now();
      await sessions.closeAll();
      await recorders.finishAll();
      const shutdownMs = performance.now() - t0;
      reportMetric('shutdown_active', {
        shutdownActiveMs: Number(shutdownMs.toFixed(2)),
      });

      const readRes = await pendingRead.catch(() => undefined);
      expect(readRes).toBeDefined();
      expect(shutdownMs).toBeLessThanOrEqual(PERF_THRESHOLDS.shutdownActiveMs);
    } finally {
      if (timer) clearInterval(timer);
      await sessions.closeAll().catch(() => undefined);
      await recorders.finishAll().catch(() => undefined);
      await fs.rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });
});
