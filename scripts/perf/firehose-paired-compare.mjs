/**
 * Bounded serial-only paired comparison: alternates MCP server serial and
 * direct serialport samples (MCP -> direct -> MCP -> direct, 8s each) after
 * settling post-open DTR reset/FIFO noise, without ever opening both clients
 * concurrently or uploading/mutating firmware.
 *
 * The caller must load the Firehose sketch at the matching baud rate and
 * handle board identity verification and original-flash restore in an outer
 * HIL wrapper.
 *
 * Usage:
 *   node scripts/perf/firehose-paired-compare.mjs --port COM4 [--baud 1000000] [--duration-ms 8000] [--settle-ms 2000] [--rounds 2] [--entry dist/index.js]
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import {
  createFirehoseAccumulator,
  normalizePortKey,
  parseIntOption,
  summarizeFirehoseRun,
  tallyFirehoseLines,
} from './firehose-lib.mjs';
import { runDirectSerialSample } from './firehose-serialport-control.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');

function argValue(flag) {
  const idx = process.argv.indexOf(flag);
  if (idx === -1) return undefined;
  const val = process.argv[idx + 1];
  if (!val || val.startsWith('--')) throw new Error(`${flag} requires a value`);
  return val;
}

function usage() {
  process.stdout.write(
    'Usage: node scripts/perf/firehose-paired-compare.mjs --port <PORT> [--vid 2341] [--pid 0043] [--serial 442383139383515091C2] [--fqbn arduino:avr:uno] [--baud 1000000] [--duration-ms 8000] [--settle-ms 2000] [--rounds 2] [--entry dist/index.js]\n',
  );
}

async function verifyPortIdentity(entry, port, expected) {
  return withMcpClient(entry, repoRoot, async (client) => {
    const portList = await callOk(client, 'port_list', { refresh: true });
    const boardList = await callOk(client, 'arduino_list_boards', {});
    const wanted = normalizePortKey(port);

    const ports = Array.isArray(portList.ports) ? portList.ports : [];
    const boards = Array.isArray(boardList.boards) ? boardList.boards : [];
    const matchedPort = ports.find((p) => normalizePortKey(p.path) === wanted);
    const matchedBoard = boards.find((b) => normalizePortKey(b.port) === wanted);

    const reasons = [];
    if (!matchedPort) {
      reasons.push(`port ${port} not found in port_list`);
    } else {
      const vid = String(matchedPort.vendorId ?? '').toLowerCase();
      const pid = String(matchedPort.productId ?? '').toLowerCase();
      const serial = String(matchedPort.serialNumber ?? '').toLowerCase();
      if (vid !== expected.vid.toLowerCase() || pid !== expected.pid.toLowerCase()) {
        reasons.push(
          `USB ID mismatch on ${port}: expected ${expected.vid}:${expected.pid}, got ${vid || '?'}:${pid || '?'}`,
        );
      }
      if (serial !== expected.serial.toLowerCase()) {
        reasons.push(
          `USB serial mismatch on ${port}: expected ${expected.serial}, got ${serial || '?'}`,
        );
      }
    }

    const fqbn = String(matchedBoard?.fqbn ?? '');
    if (fqbn !== expected.fqbn) {
      reasons.push(`FQBN mismatch on ${port}: expected ${expected.fqbn}, got ${fqbn || '?'}`);
    }

    if (reasons.length > 0) {
      throw new Error(`Identity gate refused ${port}: ${reasons.join('; ')}`);
    }

    return {
      port,
      vid: expected.vid.toLowerCase(),
      pid: expected.pid.toLowerCase(),
      serial: expected.serial.toLowerCase(),
      fqbn,
    };
  });
}

async function callOk(client, name, args) {
  const res = await client.callTool({ name, arguments: args });
  const sc = res.structuredContent;
  if (res.isError || !sc || sc.ok !== true) {
    const text = res.content?.map((c) => c.text ?? '').join('\n') ?? '';
    throw new Error(`${name} failed: ${text}`);
  }
  return sc.data;
}

async function withMcpClient(entry, projectRoots, fn) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entry],
    stderr: 'pipe',
    env: {
      ...process.env,
      EMBEDDED_MCP_LOG_LEVEL: 'error',
      EMBEDDED_MCP_PROJECT_ROOTS: projectRoots,
    },
  });
  const client = new Client({ name: 'firehose-paired-compare', version: '0.1.0' });
  await client.connect(transport);
  try {
    return await fn(client);
  } finally {
    await client.close().catch(() => undefined);
  }
}

async function runMcpSerialSample(entry, port, baud, durationMs, settleMs) {
  return withMcpClient(entry, repoRoot, async (client) => {
    const opened = await callOk(client, 'serial_open', { port, baud });
    const sessionId = opened.session?.sessionId;
    if (!sessionId) throw new Error('serial_open returned no sessionId');

    const acc = createFirehoseAccumulator();
    try {
      if (settleMs > 0) {
        await new Promise((r) => setTimeout(r, settleMs));
      }
      // Advance cursor past all pre-settle bytes before starting the timed window.
      let { cursor } = await callOk(client, 'serial_read', { sessionId });
      const started = Date.now();
      while (Date.now() - started < durationMs) {
        const read = await callOk(client, 'serial_read', {
          sessionId,
          sinceCursor: cursor,
          maxBytes: 200_000,
        });
        cursor = read.cursor;
        acc.dropped += read.dropped ?? 0;
        tallyFirehoseLines(acc, read.lines ?? []);
        if ((read.lines ?? []).length === 0) {
          await new Promise((r) => setTimeout(r, 20));
        }
      }
    } finally {
      await client
        .callTool({ name: 'serial_close', arguments: { sessionId } })
        .catch(() => undefined);
    }

    return summarizeFirehoseRun(acc, durationMs, {
      mode: 'mcp',
      port,
      baudRate: baud,
      settleMs,
    });
  });
}

async function main() {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    usage();
    return;
  }

  const port = argValue('--port');
  if (!port) {
    usage();
    throw new Error('--port is required');
  }
  const vid = argValue('--vid') ?? '2341';
  const pid = argValue('--pid') ?? '0043';
  const serial = argValue('--serial') ?? '442383139383515091C2';
  const fqbn = argValue('--fqbn') ?? 'arduino:avr:uno';
  const baud = parseIntOption('--baud', argValue('--baud'), 1_000_000, {
    min: 300,
    max: 4_000_000,
  });
  const durationMs = parseIntOption('--duration-ms', argValue('--duration-ms'), 8_000, {
    min: 500,
    max: 30_000,
  });
  const settleMs = parseIntOption('--settle-ms', argValue('--settle-ms'), 2_000, {
    min: 0,
    max: 15_000,
  });
  const rounds = parseIntOption('--rounds', argValue('--rounds'), 2, { min: 1, max: 5 });
  const entry = path.resolve(argValue('--entry') ?? path.join(repoRoot, 'dist', 'index.js'));

  const identity = await verifyPortIdentity(entry, port, { vid, pid, serial, fqbn });

  const phases = [];
  for (let round = 1; round <= rounds; round++) {
    const mcpResult = await runMcpSerialSample(entry, port, baud, durationMs, settleMs);
    phases.push({ round, ...mcpResult });
    await new Promise((r) => setTimeout(r, 250));

    const directResult = await runDirectSerialSample(port, baud, durationMs, settleMs);
    phases.push({ round, ...directResult });
    await new Promise((r) => setTimeout(r, 250));
  }

  const allPassed = phases.every((p) => p.passed);
  const report = {
    port,
    identity,
    baud,
    durationMs,
    settleMs,
    rounds,
    allPassed,
    phases,
  };
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);

  if (!allPassed) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
