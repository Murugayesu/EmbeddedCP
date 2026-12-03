/**
 * Hardware-free end-to-end performance benchmark of the built MCP stdio server.
 *
 * Supports:
 *   --mode dist   (default) Built dist/index.js
 *   --mode npm    Packs or uses --tarball <tgz>, installs into a temp dir, runs bin entry
 *   --mode mcpb   Extracts dist-mcpb/*.mcpb or --mcpb <file> into a temp dir, runs dist/index.js
 *   --entry <p>   Explicit JS entry point (overrides --mode)
 *   --report-only Emit JSON and exit 0 even if thresholds are exceeded
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { npm } from '../lib/npm.mjs';
import { checkListing, findTarball, parsePackOutput } from '../lib/tarball.mjs';
import { DOCTOR_TOOL_OVERRIDES } from '../lib/verify-install.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function argValue(flag) {
  const idx = process.argv.indexOf(flag);
  if (idx === -1) return undefined;
  const val = process.argv[idx + 1];
  if (!val || val.startsWith('--')) throw new Error(`${flag} requires a value`);
  return val;
}

const mode = argValue('--mode') ?? 'dist';
const explicitEntry = argValue('--entry');
const explicitTarball = argValue('--tarball');
const explicitMcpb = argValue('--mcpb');
const enforce = !process.argv.includes('--report-only');

if (!['dist', 'npm', 'mcpb'].includes(mode)) {
  throw new Error(`Unsupported --mode "${mode}". Use dist, npm, or mcpb.`);
}

/**
 * Fixed thresholds set BEFORE measurement.
 * Broad enough for a busy developer machine while catching real regressions
 * in startup, 59-tool registration, serialization caps, RSS leaks, or shutdown hangs.
 */
export const THRESHOLDS = {
  startupP50Ms: 2_500,
  startupP95Ms: 5_000,
  toolCount: 59,
  listP50Ms: 150,
  listP95Ms: 500,
  localCallP50Ms: 150,
  localCallP95Ms: 500,
  portListP50Ms: 1_000,
  portListP95Ms: 2_500,
  doctorP50Ms: 1_500,
  doctorP95Ms: 4_000,
  burst32Ms: 2_000,
  sustained500Ms: 10_000,
  cappedCallMs: 500,
  shutdownActiveMs: 3_000,
  maxRssMiB: 300,
  maxRssGrowthMiB: 64,
};

const EXTRA_TOOL_OVERRIDES = [
  ...DOCTOR_TOOL_OVERRIDES,
  'IDF_PATH',
  'PIO_PATH',
  'PICOTOOL_PATH',
  'MPREMOTE_PATH',
  'PROBE_RS_PATH',
  'SSH_PATH',
  'SCP_PATH',
  'STM32_PROGRAMMER_CLI_PATH',
];
const NOTHING_HERE = 'embedded-mcp-no-such-tool';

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
      return Number((kib / 1024).toFixed(1));
    }
    if (process.platform === 'win32') {
      const output = execFileSync(
        'powershell',
        ['-NoProfile', '-Command', `(Get-Process -Id ${pid}).WorkingSet64`],
        { encoding: 'utf8', windowsHide: true },
      );
      return Number((Number(output.trim()) / 1024 ** 2).toFixed(1));
    }
    const output = execFileSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8' });
    return Number((Number(output.trim()) / 1024).toFixed(1));
  } catch {
    return null;
  }
}

function hermeticEnv(sandboxHome, configFile, lockDir) {
  const env = {
    HOME: sandboxHome,
    USERPROFILE: sandboxHome,
    APPDATA: sandboxHome,
    LOCALAPPDATA: sandboxHome,
    PATH: sandboxHome,
    TEMP: sandboxHome,
    TMP: sandboxHome,
    EMBEDDED_MCP_CONFIG: configFile,
    EMBEDDED_MCP_LOCK_DIR: lockDir,
    EMBEDDED_MCP_LOG_LEVEL: 'error',
    EMBEDDED_MCP_PROJECT_ROOTS: path.join(root, 'test', 'fixtures'),
  };
  for (const winKey of ['SystemRoot', 'windir']) {
    if (process.env[winKey] !== undefined) env[winKey] = process.env[winKey];
  }
  for (const key of EXTRA_TOOL_OVERRIDES) env[key] = NOTHING_HERE;
  return env;
}

async function resolveTarget(workDir) {
  if (explicitEntry) {
    const entry = path.resolve(explicitEntry);
    await fs.access(entry);
    return { entry, cwd: workDir, label: `entry:${entry}` };
  }
  if (mode === 'dist') {
    const entry = path.join(root, 'dist', 'index.js');
    await fs.access(entry);
    return { entry, cwd: workDir, label: 'dist/index.js' };
  }
  if (mode === 'npm') {
    const project = path.join(workDir, 'npm-project');
    const elsewhere = path.join(workDir, 'npm-cwd');
    await fs.mkdir(project, { recursive: true });
    await fs.mkdir(elsewhere, { recursive: true });
    let tarball;
    if (explicitTarball) {
      tarball = findTarball([explicitTarball]);
    } else {
      const out = npm(['pack', '--json', '--pack-destination', workDir], { cwd: root });
      const info = checkListing(parsePackOutput(out));
      tarball = path.join(workDir, info.filename);
    }
    await fs.writeFile(
      path.join(project, 'package.json'),
      JSON.stringify({ name: 'embedded-mcp-perf-install', version: '0.0.0', private: true }),
    );
    npm(['install', tarball, '--no-audit', '--no-fund', '--loglevel=error'], { cwd: project });
    const entry = path.join(project, 'node_modules', 'embedded-mcp', 'bin', 'embedded-mcp.js');
    await fs.access(entry);
    return { entry, cwd: elsewhere, label: `npm:${path.basename(tarball)}` };
  }

  // mode === 'mcpb'
  const mcpbDir = path.join(root, 'dist-mcpb');
  let mcpbFile = explicitMcpb ? path.resolve(explicitMcpb) : undefined;
  if (!mcpbFile) {
    const files = (await fs.readdir(mcpbDir)).filter((f) => f.endsWith('.mcpb'));
    if (files.length !== 1) {
      throw new Error(`Expected 1 .mcpb file in ${mcpbDir}, found ${files.length}`);
    }
    mcpbFile = path.join(mcpbDir, files[0]);
  }
  await fs.access(mcpbFile);
  const extracted = path.join(workDir, 'mcpb-extracted');
  await fs.mkdir(extracted, { recursive: true });
  if (process.platform === 'win32') {
    // Expand-Archive rejects non-.zip extensions even when the contents are a zip archive.
    const zipCopy = path.join(workDir, 'bundle.zip');
    await fs.copyFile(mcpbFile, zipCopy);
    const res = spawnSync(
      'powershell',
      [
        '-NoProfile',
        '-Command',
        `Expand-Archive -LiteralPath '${zipCopy.replaceAll("'", "''")}' -DestinationPath '${extracted.replaceAll("'", "''")}' -Force`,
      ],
      { encoding: 'utf8', windowsHide: true },
    );
    if (res.status !== 0) throw new Error(`Expand-Archive failed: ${res.stderr || res.error}`);
  } else {
    const res = spawnSync('unzip', ['-q', '-o', mcpbFile, '-d', extracted], { encoding: 'utf8' });
    if (res.status !== 0) throw new Error(`unzip failed: ${res.stderr || res.error}`);
  }
  const entry = path.join(extracted, 'dist', 'index.js');
  await fs.access(entry);
  return { entry, cwd: extracted, label: `mcpb:${path.basename(mcpbFile)}` };
}

async function connect(target, env) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [target.entry],
    cwd: target.cwd,
    stderr: 'pipe',
    env,
  });
  let stderr = '';
  transport.stderr?.on('data', (chunk) => {
    stderr += chunk.toString();
  });
  const client = new Client({ name: 'embedded-mcp-perf', version: '0.0.0' });
  const start = performance.now();
  try {
    await client.connect(transport);
    return { client, transport, startupMs: performance.now() - start, stderr: () => stderr };
  } catch (error) {
    await client.close().catch(() => undefined);
    throw new Error(`Server startup failed: ${stderr}`, { cause: error });
  }
}

async function timed(fn) {
  const start = performance.now();
  const value = await fn();
  return { ms: performance.now() - start, value };
}

async function sample(count, fn) {
  const times = [];
  let maxResponseBytes = 0;
  for (let i = 0; i < count; i++) {
    const { ms, value } = await timed(fn);
    if (value?.isError || value?.structuredContent?.ok === false) {
      throw new Error(`Benchmark request failed: ${JSON.stringify(value)}`);
    }
    times.push(ms);
    maxResponseBytes = Math.max(maxResponseBytes, Buffer.byteLength(JSON.stringify(value)));
  }
  return { latency: stats(times), maxResponseBytes };
}

async function measureCappedEnvelope(target, sandboxHome, temp) {
  const cappedConfig = path.join(temp, 'capped-config.json');
  const maxResultChars = 2000;
  await fs.writeFile(cappedConfig, JSON.stringify({ limits: { maxResultChars } }));
  const env = hermeticEnv(sandboxHome, cappedConfig, path.join(temp, 'locks-capped'));
  const session = await connect(target, env);
  try {
    const { ms, value } = await timed(() =>
      session.client.callTool({ name: 'board_find', arguments: { query: 'esp32' } }),
    );
    const wireBytes = Buffer.byteLength(JSON.stringify(value), 'utf8');
    if (wireBytes > maxResultChars) {
      throw new Error(`Capped response exceeded limit: ${wireBytes} > ${maxResultChars}`);
    }
    return {
      maxResultChars,
      wireBytes,
      truncated: value?.structuredContent?.truncated === true,
      elapsedMs: Number(ms.toFixed(2)),
    };
  } finally {
    await session.client.close().catch(() => undefined);
  }
}

async function measureShutdownWhileActive(target, env) {
  const child = spawn(process.execPath, [target.entry], {
    cwd: target.cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let buffered = '';
  const pending = new Map();
  let streamError;
  const failAll = (error) => {
    if (!streamError) streamError = error;
    for (const [id, entry] of pending.entries()) {
      pending.delete(id);
      entry.reject(error);
    }
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
    }
  };
  child.stdout.on('data', (chunk) => {
    buffered += chunk.toString('utf8');
    const lines = buffered.split('\n');
    buffered = lines.pop() ?? '';
    for (const line of lines.filter((l) => l.trim())) {
      let msg;
      try {
        msg = JSON.parse(line);
      } catch (err) {
        failAll(new Error(`Unexpected non-JSON stdout from server: ${line}`, { cause: err }));
        return;
      }
      pending.get(msg.id)?.resolve(msg);
    }
  });

  const send = (msg) => {
    if (!child.stdin.destroyed) child.stdin.write(`${JSON.stringify(msg)}\n`);
  };
  const request = (id, method, params, timeoutMs = THRESHOLDS.startupP95Ms * 2) =>
    new Promise((resolve, reject) => {
      if (streamError) {
        reject(streamError);
        return;
      }
      const cleanup = () => {
        clearTimeout(timer);
        child.off('exit', onExit);
        pending.delete(id);
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`${method} timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      const onExit = (code, signal) => {
        cleanup();
        reject(
          new Error(`Server exited before ${method} replied (code=${code}, signal=${signal})`),
        );
      };
      child.once('exit', onExit);
      pending.set(id, {
        resolve: (msg) => {
          cleanup();
          resolve(msg);
        },
        reject: (err) => {
          cleanup();
          reject(err);
        },
      });
      send({ jsonrpc: '2.0', id, method, params });
    });

  try {
    await request(1, 'initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'embedded-mcp-shutdown-bench', version: '0.0.0' },
    });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });

    // Fire 16 in-flight tool calls and immediately end stdin while work is active.
    for (let i = 0; i < 16; i++) {
      send({
        jsonrpc: '2.0',
        id: 10 + i,
        method: 'tools/call',
        params:
          i % 2 === 0
            ? { name: 'port_list', arguments: {} }
            : { name: 'board_find', arguments: { query: 'esp32' } },
      });
    }

    const exitPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`Server did not exit within ${THRESHOLDS.shutdownActiveMs + 2000} ms`));
      }, THRESHOLDS.shutdownActiveMs + 2000);
      child.once('exit', (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal });
      });
    });

    const start = performance.now();
    child.stdin.end();
    const exit = await exitPromise;
    const elapsedMs = Number((performance.now() - start).toFixed(2));
    return { elapsedMs, code: exit.code, signal: exit.signal };
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
    }
  }
}

async function main() {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'embedded-mcp-perf-'));
  const sandboxHome = path.join(temp, 'home');
  const lockDir = path.join(temp, 'locks');
  await fs.mkdir(sandboxHome, { recursive: true });
  await fs.mkdir(lockDir, { recursive: true });
  const configFile = path.join(temp, 'config.json');
  await fs.writeFile(configFile, '{}\n');

  let server;
  try {
    const target = await resolveTarget(temp);
    const env = hermeticEnv(sandboxHome, configFile, lockDir);

    const startup = [];
    for (let i = 0; i < 20; i++) {
      const current = await connect(target, env);
      startup.push(current.startupMs);
      if (i < 19) await current.client.close();
      else server = current;
    }

    const { client, transport } = server;
    const listed = await client.listTools();
    if (listed.tools.length !== THRESHOLDS.toolCount) {
      throw new Error(
        `Expected ${THRESHOLDS.toolCount} tools with default adapters; got ${listed.tools.length}`,
      );
    }

    const list = await sample(40, () => client.listTools());
    const calls = {};
    const workloads = [
      ['board_find', { query: 'esp32-c3' }, 40],
      ['telemetry_dashboard', { action: 'status' }, 40],
      ['port_list', {}, 20],
      ['embedded_doctor', {}, 10],
    ];
    for (const [name, arguments_, count] of workloads) {
      const fn = () => client.callTool({ name, arguments: arguments_ });
      const warm = await fn();
      if (warm.isError || warm.structuredContent?.ok !== true) {
        throw new Error(`${name} failed during warmup: ${JSON.stringify(warm)}`);
      }
      calls[name] = await sample(count, fn);
    }

    const burst = await timed(() =>
      Promise.all(
        Array.from({ length: 32 }, () =>
          client.callTool({ name: 'board_find', arguments: { query: 'pico w' } }),
        ),
      ),
    );
    if (burst.value.some((r) => r.isError || r.structuredContent?.ok !== true)) {
      throw new Error('Concurrent board_find burst returned an error');
    }

    const rssBeforeMiB = rssMiB(transport.pid);
    const sustained = await timed(async () => {
      for (let i = 0; i < 500; i++) {
        const res = await client.callTool({
          name: 'telemetry_dashboard',
          arguments: { action: 'status' },
        });
        if (res.isError || res.structuredContent?.ok !== true) {
          throw new Error(`Sustained call ${i + 1} returned an error`);
        }
      }
    });
    const rssAfterMiB = rssMiB(transport.pid);
    const rssGrowthMiB =
      rssBeforeMiB != null && rssAfterMiB != null
        ? Number((rssAfterMiB - rssBeforeMiB).toFixed(1))
        : null;

    await client.close();
    server = undefined;

    const cappedEnvelope = await measureCappedEnvelope(target, sandboxHome, temp);
    const shutdownWhileActive = await measureShutdownWhileActive(target, env);

    const result = {
      mode: explicitEntry ? 'entry' : mode,
      target: target.label,
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      cpus: os.cpus().length,
      toolCount: listed.tools.length,
      startup: stats(startup),
      list,
      calls,
      burst: {
        count: 32,
        elapsedMs: Number(burst.ms.toFixed(2)),
        callsPerSecond: Number((32_000 / burst.ms).toFixed(1)),
      },
      sustained: {
        count: 500,
        elapsedMs: Number(sustained.ms.toFixed(2)),
        callsPerSecond: Number((500_000 / sustained.ms).toFixed(1)),
        rssBeforeMiB,
        rssAfterMiB,
        rssGrowthMiB,
      },
      cappedEnvelope,
      shutdownWhileActive,
      thresholds: THRESHOLDS,
    };

    const violations = [];
    if (result.startup.p50Ms > THRESHOLDS.startupP50Ms) violations.push('startup p50');
    if (result.startup.p95Ms > THRESHOLDS.startupP95Ms) violations.push('startup p95');
    if (list.latency.p50Ms > THRESHOLDS.listP50Ms) violations.push('tools/list p50');
    if (list.latency.p95Ms > THRESHOLDS.listP95Ms) violations.push('tools/list p95');
    for (const name of ['board_find', 'telemetry_dashboard']) {
      if (calls[name].latency.p50Ms > THRESHOLDS.localCallP50Ms) violations.push(`${name} p50`);
      if (calls[name].latency.p95Ms > THRESHOLDS.localCallP95Ms) violations.push(`${name} p95`);
    }
    if (calls.port_list.latency.p50Ms > THRESHOLDS.portListP50Ms) violations.push('port_list p50');
    if (calls.port_list.latency.p95Ms > THRESHOLDS.portListP95Ms) violations.push('port_list p95');
    if (calls.embedded_doctor.latency.p50Ms > THRESHOLDS.doctorP50Ms) {
      violations.push('embedded_doctor p50');
    }
    if (calls.embedded_doctor.latency.p95Ms > THRESHOLDS.doctorP95Ms) {
      violations.push('embedded_doctor p95');
    }
    if (burst.ms > THRESHOLDS.burst32Ms) violations.push('32-call burst');
    if (sustained.ms > THRESHOLDS.sustained500Ms) violations.push('500-call sustained');
    if (cappedEnvelope.elapsedMs > THRESHOLDS.cappedCallMs) violations.push('capped envelope');
    if (shutdownWhileActive.elapsedMs > THRESHOLDS.shutdownActiveMs) {
      violations.push('shutdown while active');
    }
    if (rssAfterMiB != null && rssAfterMiB > THRESHOLDS.maxRssMiB) violations.push('server RSS');
    if (rssGrowthMiB != null && rssGrowthMiB > THRESHOLDS.maxRssGrowthMiB) {
      violations.push('server RSS growth');
    }

    result.violations = violations;
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    if (enforce && violations.length > 0) process.exitCode = 1;
  } finally {
    await server?.client.close().catch(() => undefined);
    await fs.rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

main().catch((error) => {
  process.stderr.write(`${error.stack ?? error}\n`);
  process.exitCode = 1;
});
