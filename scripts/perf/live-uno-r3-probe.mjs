/**
 * Read-only live Arduino UNO R3 MCP performance probe.
 *
 * Strictly read-only: performs zero firmware writes and zero `serial_write`
 * calls. Verifies exact board identity (port, USB VID:PID, USB serial number,
 * and `arduino_list_boards` FQBN) before opening any serial session.
 */

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/** Fixed thresholds declared BEFORE execution. */
export const THRESHOLDS = {
  toolCount: 59,
  startupSingleMs: 5_000,
  listToolsSingleMs: 500,
  portListSingleMs: 2_500,
  boardListSingleMs: 2_500,
  serialOpenP95Ms: 500,
  serialCloseP95Ms: 250,
  shutdownSingleMs: 3_000,
};

function argValue(flag) {
  const idx = process.argv.indexOf(flag);
  if (idx === -1) return undefined;
  const val = process.argv[idx + 1];
  if (!val || val.startsWith('--')) throw new Error(`${flag} requires a value`);
  return val;
}

function printHelp() {
  const help = [
    'Usage: node scripts/perf/live-uno-r3-probe.mjs [options]',
    '',
    'Read-only live UNO R3 MCP performance probe (no firmware writes, no serial_write).',
    'Verifies COM port, USB VID:PID, USB serial number, and FQBN before serial_open/close.',
    '',
    'Options:',
    '  --port <port>       Target serial port (default: COM4)',
    '  --vid <hex>         Expected USB vendorId (default: 2341)',
    '  --pid <hex>         Expected USB productId (default: 0043)',
    '  --serial <str>      Expected USB serialNumber (default: 442383139383515091C2)',
    '  --fqbn <fqbn>       Expected FQBN from arduino_list_boards (default: arduino:avr:uno)',
    '  --baud <rate>       Serial baud rate (default: 115200)',
    '  --samples <n>       Number of serial_open/close samples (default: 10)',
    '  --entry <path>      Built server entry path (default: dist/index.js)',
    '  --report-only       Print JSON and exit 0 even if thresholds are exceeded',
    '  -h, --help          Show this help message and exit',
    '',
    `Declared thresholds: ${JSON.stringify(THRESHOLDS)}`,
    '',
  ].join('\n');
  process.stdout.write(help);
}

if (process.argv.includes('--help') || process.argv.includes('-h')) {
  printHelp();
  process.exit(0);
}

const targetPort = argValue('--port') ?? 'COM4';
const expectedVid = (argValue('--vid') ?? '2341').toLowerCase();
const expectedPid = (argValue('--pid') ?? '0043').toLowerCase();
const expectedSerial = (argValue('--serial') ?? '442383139383515091C2').toLowerCase();
const expectedFqbn = argValue('--fqbn') ?? 'arduino:avr:uno';
const baud = Number(argValue('--baud') ?? '115200');
const serialSamples = Number(argValue('--samples') ?? '10');
const entry = path.resolve(root, argValue('--entry') ?? path.join('dist', 'index.js'));
const enforce = !process.argv.includes('--report-only');

if (!Number.isInteger(baud) || baud <= 0) throw new Error(`Invalid --baud: ${baud}`);
if (!Number.isInteger(serialSamples) || serialSamples < 1) {
  throw new Error(`Invalid --samples: ${serialSamples}`);
}

function normalizePort(p) {
  return p
    .replace(/^\\\\\.\\/, '')
    .trim()
    .toLowerCase();
}

function single(ms) {
  return Number(ms.toFixed(2));
}

function stats(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const percentile = (p) => sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)];
  return {
    n: sorted.length,
    minMs: Number(sorted[0].toFixed(2)),
    p50Ms: Number(percentile(0.5).toFixed(2)),
    p95Ms: Number(percentile(0.95).toFixed(2)),
    maxMs: Number(sorted.at(-1).toFixed(2)),
  };
}

function rssMiB(pid) {
  if (pid == null) return null;
  try {
    if (process.platform === 'linux') {
      const output = execFileSync('cat', [`/proc/${pid}/status`], { encoding: 'utf8' });
      const kib = Number(output.match(/^VmRSS:\s+(\d+) kB/m)?.[1]);
      return Number.isFinite(kib) ? Number((kib / 1024).toFixed(1)) : null;
    }
    if (process.platform === 'darwin') {
      const output = execFileSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8' });
      const kib = Number(output.trim());
      return Number.isFinite(kib) ? Number((kib / 1024).toFixed(1)) : null;
    }
    if (process.platform === 'win32') {
      const output = execFileSync(
        'powershell.exe',
        ['-NoProfile', '-Command', `(Get-Process -Id ${pid}).WorkingSet64`],
        { encoding: 'utf8' },
      );
      const bytes = Number(output.trim());
      return Number.isFinite(bytes) ? Number((bytes / (1024 * 1024)).toFixed(1)) : null;
    }
  } catch {
    return null;
  }
  return null;
}

function serverEnv(dir) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (k.toUpperCase().startsWith('EMBEDDED_MCP_')) continue;
    env[k] = v;
  }
  env.EMBEDDED_MCP_CONFIG = path.join(dir, 'empty-config.json');
  env.EMBEDDED_MCP_LOCK_DIR = path.join(dir, 'locks');
  env.EMBEDDED_MCP_LOG_LEVEL = 'error';
  return env;
}

async function main() {
  if (!existsSync(entry)) {
    throw new Error(`Built server entry not found at ${entry}. Run "npm run build" first.`);
  }

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'uno-r3-perf-probe-'));
  await fs.writeFile(path.join(tmpDir, 'empty-config.json'), '{}\n');

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entry],
    stderr: 'pipe',
    env: serverEnv(tmpDir),
  });
  const client = new Client({ name: 'live-uno-r3-perf-probe', version: '0.0.0' });

  const callTool = async (name, args = {}) => {
    const t0 = performance.now();
    const res = await client.callTool({ name, arguments: args }, { timeout: 30_000 });
    const ms = performance.now() - t0;
    const structured = res.structuredContent ?? {};
    return {
      ms,
      ok: structured.ok === true,
      data: structured.data ?? {},
      error: structured.error,
    };
  };

  try {
    const tStart = performance.now();
    await client.connect(transport);
    const startupMs = performance.now() - tStart;

    const tList = performance.now();
    const { tools } = await client.listTools();
    const listToolsMs = performance.now() - tList;

    const boardFind = await callTool('board_find', { query: 'Arduino Uno' });
    const portList = await callTool('port_list', { refresh: true });
    const boardList = await callTool('arduino_list_boards', {});
    const doctor = await callTool('embedded_doctor', {});

    const ports = Array.isArray(portList.data.ports) ? portList.data.ports : [];
    const boards = Array.isArray(boardList.data.boards) ? boardList.data.boards : [];
    const wantedPort = normalizePort(targetPort);

    const matchedPort = ports.find((p) => normalizePort(String(p.path ?? '')) === wantedPort);
    const matchedBoard = boards.find((b) => normalizePort(String(b.port ?? '')) === wantedPort);

    const actualVid = String(matchedPort?.vendorId ?? '').toLowerCase();
    const actualPid = String(matchedPort?.productId ?? '').toLowerCase();
    const actualSerial = String(matchedPort?.serialNumber ?? '').toLowerCase();
    const actualFqbn = String(matchedBoard?.fqbn ?? '');

    const identityReasons = [];
    if (!matchedPort) identityReasons.push(`port ${targetPort} not found in port_list`);
    if (actualVid !== expectedVid || actualPid !== expectedPid) {
      identityReasons.push(
        `USB ID mismatch: expected ${expectedVid}:${expectedPid}, got ${actualVid || '?'}:${actualPid || '?'}`,
      );
    }
    if (actualSerial !== expectedSerial) {
      identityReasons.push(
        `USB serial mismatch: expected ${expectedSerial}, got ${actualSerial || '?'}`,
      );
    }
    if (actualFqbn !== expectedFqbn) {
      identityReasons.push(
        `FQBN mismatch on ${targetPort}: expected ${expectedFqbn}, got ${actualFqbn || '?'}`,
      );
    }

    const serverRssBeforeSerialMiB = rssMiB(transport.pid);
    const openTimes = [];
    const closeTimes = [];

    if (identityReasons.length === 0) {
      for (let i = 0; i < serialSamples; i++) {
        const opened = await callTool('serial_open', { port: targetPort, baud });
        openTimes.push(opened.ms);
        const sessionId = opened.data?.session?.sessionId;
        if (!opened.ok || !sessionId) {
          throw new Error(
            `serial_open failed on sample ${i + 1}: ${JSON.stringify(opened.error ?? opened)}`,
          );
        }
        let closeFailure;
        try {
          // Read-only probe: no serial_write.
        } finally {
          const closed = await callTool('serial_close', { sessionId });
          closeTimes.push(closed.ms);
          if (!closed.ok) {
            closeFailure = `serial_close failed on sample ${i + 1}: ${JSON.stringify(closed.error ?? closed)}`;
          }
        }
        if (closeFailure) throw new Error(closeFailure);
      }
    }

    const serverRssAfterSerialMiB = rssMiB(transport.pid);
    const tShutdown = performance.now();
    await client.close();
    const shutdownMs = performance.now() - tShutdown;

    const metrics = {
      startup: { singleMs: single(startupMs) },
      listTools: { count: tools.length, singleMs: single(listToolsMs) },
      boardFind: { ok: boardFind.ok, singleMs: single(boardFind.ms) },
      portList: { ok: portList.ok, singleMs: single(portList.ms) },
      boardList: { ok: boardList.ok, singleMs: single(boardList.ms) },
      doctor: { ok: doctor.ok, singleMs: single(doctor.ms) },
      serialOpen: openTimes.length > 0 ? stats(openTimes) : null,
      serialClose: closeTimes.length > 0 ? stats(closeTimes) : null,
      shutdown: { singleMs: single(shutdownMs) },
    };

    const violations = [];
    if (identityReasons.length > 0) {
      violations.push(`identity_gate: ${identityReasons.join('; ')}`);
    }
    if (tools.length !== THRESHOLDS.toolCount) {
      violations.push(`toolCount: expected ${THRESHOLDS.toolCount}, got ${tools.length}`);
    }
    if (!boardFind.ok) violations.push('boardFind.ok is false');
    if (!portList.ok) violations.push('portList.ok is false');
    if (!boardList.ok) violations.push('boardList.ok is false');
    if (!doctor.ok) violations.push('doctor.ok is false');
    if (metrics.startup.singleMs > THRESHOLDS.startupSingleMs) {
      violations.push(
        `startup.singleMs ${metrics.startup.singleMs} > ${THRESHOLDS.startupSingleMs}`,
      );
    }
    if (metrics.listTools.singleMs > THRESHOLDS.listToolsSingleMs) {
      violations.push(
        `listTools.singleMs ${metrics.listTools.singleMs} > ${THRESHOLDS.listToolsSingleMs}`,
      );
    }
    if (metrics.portList.singleMs > THRESHOLDS.portListSingleMs) {
      violations.push(
        `portList.singleMs ${metrics.portList.singleMs} > ${THRESHOLDS.portListSingleMs}`,
      );
    }
    if (metrics.boardList.singleMs > THRESHOLDS.boardListSingleMs) {
      violations.push(
        `boardList.singleMs ${metrics.boardList.singleMs} > ${THRESHOLDS.boardListSingleMs}`,
      );
    }
    if (metrics.serialOpen && metrics.serialOpen.p95Ms > THRESHOLDS.serialOpenP95Ms) {
      violations.push(
        `serialOpen.p95Ms ${metrics.serialOpen.p95Ms} > ${THRESHOLDS.serialOpenP95Ms}`,
      );
    }
    if (metrics.serialClose && metrics.serialClose.p95Ms > THRESHOLDS.serialCloseP95Ms) {
      violations.push(
        `serialClose.p95Ms ${metrics.serialClose.p95Ms} > ${THRESHOLDS.serialCloseP95Ms}`,
      );
    }
    if (metrics.shutdown.singleMs > THRESHOLDS.shutdownSingleMs) {
      violations.push(
        `shutdown.singleMs ${metrics.shutdown.singleMs} > ${THRESHOLDS.shutdownSingleMs}`,
      );
    }

    const report = {
      ok: violations.length === 0,
      thresholds: THRESHOLDS,
      identity: {
        passed: identityReasons.length === 0,
        port: targetPort,
        expected: {
          vid: expectedVid,
          pid: expectedPid,
          serialNumber: expectedSerial,
          fqbn: expectedFqbn,
        },
        observed: {
          vid: actualVid || null,
          pid: actualPid || null,
          serialNumber: actualSerial || null,
          fqbn: actualFqbn || null,
        },
        reasons: identityReasons,
      },
      rssMiB: {
        probe: Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(1)),
        serverBeforeSerial: serverRssBeforeSerialMiB,
        serverAfterSerial: serverRssAfterSerialMiB,
      },
      metrics,
      violations,
    };

    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    if (identityReasons.length > 0 || (enforce && violations.length > 0)) {
      process.exitCode = 1;
    }
  } finally {
    try {
      await client.close();
    } catch {
      // Already closed.
    }
    await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

await main();
