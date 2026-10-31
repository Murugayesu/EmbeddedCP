/**
 * Proves an installed copy of the server really works.
 *
 * Shared by the npm tarball and MCPB bundle checks, because both fail the same
 * ways. `--doctor` alone is not enough: it deliberately never loads the stdio
 * transport, which lives in its own chunk, so a bundle missing that chunk passes
 * the doctor and then dies in the user's MCP host. The handshake covers that.
 * The serial check matters because the binding is optional: a broken one only
 * degrades the server, so nothing else would notice.
 *
 * These checks run on developers' machines, where a real board may be attached,
 * so they must never reach hardware. Everything here only enumerates ports. Do
 * not add a `tools/call` or open a port: stop at `tools/list`.
 */

import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';

const TIMEOUT_MS = 30_000;

function fail(message) {
  throw new Error(message);
}

/** Runs the doctor and returns the parsed report, proving stdout stayed clean. */
export function runDoctor(entry, cwd, env = process.env) {
  const result = spawnSync(process.execPath, [entry, '--doctor', '--json'], {
    cwd,
    env,
    encoding: 'utf8',
    timeout: TIMEOUT_MS * 4,
    windowsHide: true,
  });
  if (result.status !== 0) fail(`--doctor exited ${result.status}\n${result.stderr}`);
  try {
    return JSON.parse(result.stdout);
  } catch {
    return fail(`--doctor did not print clean JSON:\n${result.stdout.slice(0, 500)}`);
  }
}

export function runVersion(entry, cwd) {
  const result = spawnSync(process.execPath, [entry, '--version'], {
    cwd,
    encoding: 'utf8',
    timeout: TIMEOUT_MS,
    windowsHide: true,
  });
  if (result.status !== 0) fail(`--version exited ${result.status}\n${result.stderr}`);
  return result.stdout.trim();
}

/** Loads serialport the way the server does, from the installed location. */
export function verifySerialBinding(cwd) {
  const script =
    "import('serialport').then((m) => m.SerialPort.list()).then((p) => console.log(p.length))";
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd,
    encoding: 'utf8',
    timeout: TIMEOUT_MS,
    windowsHide: true,
  });
  if (result.status !== 0) fail(`The native serial binding did not load:\n${result.stderr}`);
  return Number(result.stdout.trim());
}

/** Speaks just enough MCP over stdio to reach the tool list. */
export async function mcpHandshake(entry, cwd, env = process.env) {
  const child = spawn(process.execPath, [entry], { cwd, env, windowsHide: true });
  let stderr = '';
  let buffered = '';
  const waiting = new Map();

  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8');
  });
  child.stdout.on('data', (chunk) => {
    buffered += chunk.toString('utf8');
    const lines = buffered.split('\n');
    buffered = lines.pop() ?? '';
    for (const line of lines.filter((text) => text.trim())) {
      const message = JSON.parse(line);
      waiting.get(message.id)?.(message);
    }
  });

  const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
  const request = (id, method, params) => {
    const reply = new Promise((resolve) => waiting.set(id, resolve));
    send({ jsonrpc: '2.0', id, method, params });
    return reply;
  };

  const timer = setTimeout(() => child.kill(), TIMEOUT_MS);
  try {
    const exited = once(child, 'exit').then(() =>
      fail(`The server exited before answering:\n${stderr}`),
    );
    const init = await Promise.race([
      request(1, 'initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'embedded-mcp-release-check', version: '0.0.0' },
      }),
      exited,
    ]);
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    const listed = await Promise.race([request(2, 'tools/list', {}), exited]);
    return {
      serverInfo: init.result?.serverInfo,
      toolCount: listed.result?.tools?.length ?? 0,
    };
  } finally {
    clearTimeout(timer);
    child.stdin.end();
    child.kill();
  }
}
