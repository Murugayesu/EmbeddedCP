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

/** The tools `--doctor` probes. A path that does not exist stops the search for each. */
export const DOCTOR_TOOL_OVERRIDES = ['ARDUINO_CLI_PATH', 'ESPTOOL_PATH', 'OPENOCD_PATH'];
const NOTHING_HERE = 'embedded-mcp-no-such-tool';
/** Windows cannot start a process without these, whatever the process does. */
const WINDOWS_ESSENTIALS = ['SystemRoot', 'windir'];

function fail(message) {
  throw new Error(message);
}

/**
 * An environment in which the doctor can find no toolchain.
 *
 * What matters here is that the installed server starts and prints clean JSON,
 * and whatever a developer has installed says nothing about that. Finding it
 * would make the result depend on the machine, and would run each tool's version
 * probe, esptool's included, beside a board someone may be using. So the search
 * has an empty home directory, a path that does not exist for each tool, which the
 * locator treats as a hard stop before its fixed install locations, and a PATH that
 * names only that empty directory.
 *
 * PATH and the temp variables are set rather than left out because on Windows libuv
 * copies PATH, TEMP and a few others from the parent into any environment that lacks
 * them, so leaving PATH out handed the child the developer's whole PATH. An empty
 * string would not do instead: on POSIX an empty PATH entry means the current
 * directory.
 */
export function doctorEnv(home, base = process.env) {
  const env = {
    HOME: home,
    USERPROFILE: home,
    APPDATA: home,
    LOCALAPPDATA: home,
    PATH: home,
    TEMP: home,
    TMP: home,
  };
  for (const name of WINDOWS_ESSENTIALS) {
    if (base[name] !== undefined) env[name] = base[name];
  }
  for (const name of DOCTOR_TOOL_OVERRIDES) env[name] = NOTHING_HERE;
  return env;
}

/** Runs the doctor and returns the parsed report, proving stdout stayed clean. */
export function runDoctor(entry, cwd, env = doctorEnv(cwd)) {
  const result = spawnSync(process.execPath, [entry, '--doctor', '--json'], {
    cwd,
    env,
    encoding: 'utf8',
    timeout: TIMEOUT_MS * 4,
    windowsHide: true,
  });
  let report;
  try {
    report = JSON.parse(result.stdout);
  } catch {
    return fail(
      `--doctor did not print clean JSON (exit ${result.status}):\n${result.stdout?.slice(0, 500) ?? result.stderr}`,
    );
  }
  const unusable =
    Array.isArray(report?.reports) && report.reports.some((item) => item?.status === 'unusable');
  if (result.status !== 0 && !(result.status === 1 && unusable)) {
    fail(`--doctor exited ${result.status}\n${result.stderr}`);
  }
  if (result.status === 0 && unusable) fail('--doctor reported unusable setup but exited 0');
  return report;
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
    // The caller deletes `cwd` next, and Windows refuses to delete a folder that
    // a live process has as its working directory, so wait for the exit itself.
    if (child.exitCode === null && child.signalCode === null) {
      const gone = once(child, 'exit').catch(() => undefined);
      child.kill();
      await Promise.race([gone, new Promise((resolve) => setTimeout(resolve, 5_000).unref())]);
    }
  }
}
