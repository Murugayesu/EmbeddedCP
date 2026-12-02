/**
 * Read-only facts about a Raspberry Pi computer, on this machine or over SSH.
 *
 * A Pi 4 is a Linux computer, so there are two real cases: the server runs on the
 * Pi, or on a PC reaching one over the network. Both run the same fixed script
 * through `sh -s`. Over SSH the script travels on stdin, so `host` and `port` are
 * the only tool inputs involved, and neither reaches the remote command line.
 */

import { z } from 'zod';
import { EmbeddedError, isEmbeddedError } from '../../../core/errors.js';
import type { RunResult } from '../../../core/process/runner.js';
import { displayCommand } from '../../../core/process/runner.js';
import type { ToolRegistrar } from '../../../mcp/registrar.js';
import { assertDestination, sshArgv } from '../argv.js';
import { sshFailure } from '../errors.js';
import { RPI_INFO_SCRIPT } from '../info-script.js';
import type {
  DiskFacts,
  InterfaceFacts,
  MemoryFacts,
  OsRelease,
  PiFamily,
  ThrottleState,
} from '../parse.js';
import {
  parseDisk,
  parseInterfaces,
  parseMemory,
  parseOsRelease,
  parseSections,
  parseTemperature,
  parseThrottled,
  piFamily,
} from '../parse.js';
import type { RpiRuntime } from '../runtime.js';
import { hostField, portField } from './common.js';

/** ConnectTimeout plus the script, which only reads files. */
const INFO_TIMEOUT_MS = 30_000;
/** The script's output is a few KB; a remote that sends more is not running it. */
const MAX_OUTPUT_BYTES = 256 * 1024;

interface InfoData {
  target: 'local' | 'remote';
  host?: string;
  model?: string;
  family: PiFamily;
  os: OsRelease;
  kernel?: string;
  architecture?: string;
  temperatureC?: number;
  throttling?: ThrottleState;
  memory: MemoryFacts;
  disk?: DiskFacts;
  interfaces: InterfaceFacts;
  notes: string[];
}

export function registerInfoTool(reg: ToolRegistrar, runtime: RpiRuntime): void {
  reg.tool({
    name: 'rpi_info',
    title: 'Read facts about a Raspberry Pi computer',
    output: z.object({
      target: z.enum(['local', 'remote']),
      host: z.string().optional(),
      model: z.string().optional(),
      family: z.enum(['Pi 5', 'Pi 4', 'Pi 3', 'Pi Zero 2 W', 'other Raspberry Pi', 'not a Pi']),
      os: z.object({
        prettyName: z.string().optional(),
        id: z.string().optional(),
        versionId: z.string().optional(),
        codename: z.string().optional(),
      }),
      kernel: z.string().optional(),
      architecture: z.string().optional(),
      temperatureC: z.number().optional(),
      throttling: z
        .object({
          raw: z.string(),
          healthy: z.boolean(),
          now: z.array(z.string()),
          sinceBoot: z.array(z.string()),
        })
        .optional(),
      memory: z.object({ totalKb: z.number().optional(), availableKb: z.number().optional() }),
      disk: z
        .object({
          totalKb: z.number(),
          usedKb: z.number(),
          availableKb: z.number(),
          usedPercent: z.number(),
        })
        .optional(),
      interfaces: z.object({
        uart: z.object({ enabled: z.boolean(), configured: z.boolean().nullable() }),
        i2c: z.object({ enabled: z.boolean(), configured: z.boolean().nullable() }),
        spi: z.object({ enabled: z.boolean(), configured: z.boolean().nullable() }),
      }),
      notes: z.array(z.string()),
    }),
    description:
      'Reports the model, OS, kernel, architecture, temperature, throttling state, memory, disk ' +
      'and whether UART, I2C and SPI are enabled on a Raspberry Pi. Omit `host` when this server ' +
      'runs on the Pi itself. Read-only: it runs one fixed script over SSH and changes nothing. ' +
      'Key-based login is required, because this server cannot answer a password prompt.',
    input: z.object({ host: hostField, port: portField }),
    annotations: { openWorldHint: true },
    summarize: (data: InfoData) => summarizeInfo(data),
    handler: async (args, tool): Promise<InfoData> => {
      const result =
        args.host === undefined
          ? await runLocal(runtime, tool.signal)
          : await runRemote(runtime, args.host, args.port, tool.signal);
      return describe(result.stdout, args.host);
    },
  });
}

async function runLocal(runtime: RpiRuntime, signal: AbortSignal): Promise<RunResult> {
  if ((await runtime.localModel()) === undefined) {
    throw new EmbeddedError('INVALID_ARGUMENT', 'This computer is not a Raspberry Pi.', {
      remediation: ['Pass `host`, such as pi@raspberrypi.local, to read a Pi over SSH.'],
    });
  }
  const shell = await runtime.ctx.locator.locate(runtime.localShell);
  if (!shell) {
    throw new EmbeddedError('TOOLCHAIN_NOT_FOUND', 'No POSIX shell was found at /bin/sh.', {
      remediation: ['Check this Linux installation: every distribution provides /bin/sh.'],
    });
  }
  const result = await runtime.ctx.runner.run(shell.path, ['-s'], {
    stdin: RPI_INFO_SCRIPT,
    timeoutMs: INFO_TIMEOUT_MS,
    maxOutputBytes: MAX_OUTPUT_BYTES,
    signal,
  });
  if (result.code !== 0) {
    throw new EmbeddedError('TOOL_FAILED', 'The local Raspberry Pi information query failed.', {
      stderrTail: result.stderr,
      details: { code: result.code },
    });
  }
  return result;
}

async function runRemote(
  runtime: RpiRuntime,
  host: string,
  port: number | undefined,
  signal: AbortSignal,
): Promise<RunResult> {
  const destination = assertDestination(host);
  const ssh = await runtime.requireSsh();
  const argv = sshArgv({ destination, ...(port !== undefined ? { port } : {}) });
  let result: RunResult;
  try {
    result = await runtime.ctx.runner.run(ssh.path, argv, {
      stdin: RPI_INFO_SCRIPT,
      timeoutMs: INFO_TIMEOUT_MS,
      maxOutputBytes: MAX_OUTPUT_BYTES,
      signal,
    });
  } catch (err) {
    if (isEmbeddedError(err, 'TIMEOUT')) {
      throw new EmbeddedError('TIMEOUT', `${destination.target} did not answer in time.`, {
        remediation: ['Check the Pi is on and reachable, then try again.'],
        details: { display: displayCommand(ssh.path, argv) },
        retryable: true,
        cause: err,
      });
    }
    throw err;
  }
  if (result.code === 0) return result;
  throw sshFailure(result.stderr, {
    operation: 'info query',
    target: destination.target,
    tool: 'ssh',
    code: result.code,
  });
}

function describe(stdout: string, host: string | undefined): InfoData {
  const sections = parseSections(stdout);
  const section = (name: string) => sections.get(name) ?? [];
  const model = section('model')[0]?.trim();
  const family = piFamily(model);

  const notes: string[] = [];
  if (family === 'not a Pi') notes.push('This does not report itself as a Raspberry Pi.');
  if (!sections.has('end'))
    notes.push('The script output was cut short; some facts may be missing.');
  const temperature = parseTemperature(section('temp'));
  const throttling = parseThrottled(section('throttled'));
  if (temperature === undefined || throttling === undefined) {
    notes.push(
      'vcgencmd gave no answer, so temperature or throttling is missing. It may not be installed, or this user may need to join the video group.',
    );
  }

  const data: InfoData = {
    target: host === undefined ? 'local' : 'remote',
    family,
    os: parseOsRelease(section('os')),
    memory: parseMemory(section('mem')),
    interfaces: parseInterfaces(section('devices'), section('config')),
    notes,
  };
  const kernel = section('kernel')[0];
  const architecture = section('arch')[0];
  const disk = parseDisk(section('disk'));
  if (host !== undefined) data.host = host;
  if (model) data.model = model;
  if (kernel) data.kernel = kernel;
  if (architecture) data.architecture = architecture;
  if (temperature !== undefined) data.temperatureC = temperature;
  if (throttling) data.throttling = throttling;
  if (disk) data.disk = disk;
  return data;
}

function interfaceLine(data: InfoData): string {
  const word = (name: string, state: InterfaceFacts['uart']) => {
    if (state.enabled) return `${name} on`;
    return state.configured ? `${name} on after a reboot` : `${name} off`;
  };
  const { uart, i2c, spi } = data.interfaces;
  return `${word('UART', uart)}, ${word('I2C', i2c)}, ${word('SPI', spi)}.`;
}

function summarizeInfo(data: InfoData): string {
  const t = data.throttling;
  return [
    `${data.model ?? 'Unknown model'} (${data.host ?? 'this computer'}).`,
    [data.os.prettyName, data.kernel, data.architecture].filter(Boolean).join(', '),
    data.temperatureC !== undefined ? `Temperature ${data.temperatureC} C.` : '',
    t
      ? t.healthy
        ? 'No under-voltage or throttling since boot.'
        : `Power or thermal trouble. Now: ${t.now.join(', ') || 'none'}. Since boot: ${t.sinceBoot.join(', ') || 'none'}.`
      : '',
    data.disk ? `Disk ${data.disk.usedPercent}% used.` : '',
    interfaceLine(data),
    ...data.notes,
  ]
    .filter((line) => line.length > 0)
    .join('\n');
}
