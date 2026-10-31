/**
 * Why the PlatformIO tools will or will not work on this machine.
 *
 * Ordered the way a failure cascades: without `pio` nothing past it can be asked.
 * Two checks exist because their failures are slow and confusing when met later.
 * A long Core directory on Windows only fails during a toolchain download, and
 * only after retrying every mirror; verified, it cost about two minutes per attempt
 * and ended in a generic "could not install package". Missing udev rules on Linux
 * surface as a permissions error from whichever uploader ran.
 */

import fs from 'node:fs/promises';
import type { DoctorCheck, DoctorReport } from '../../core/diagnostics.js';
import { check, summarize, timedCheck } from '../../core/diagnostics.js';
import type { AdapterContext, DiscoveryReport } from '../types.js';
import { systemInfoArgv } from './argv.js';
import { jsonFrom } from './config.js';
import { longPathSteps, udevSteps } from './errors.js';
import { installSteps, runtimeFor } from './runtime.js';
import { PIO } from './specs.js';

/**
 * Measured on real packages: framework-arduinoespressif32-esp32-libs 3.3.12 holds
 * a 173-character member, framework-arduino-mbed 4.6.0 one of 167, and unpacking
 * adds `\.cache\tmp\pkg-installing-xxxxxxxx\` (36). That leaves 50 under the 260
 * limit. The usual `C:\Users\name\.platformio` passes; a 78-character folder failed.
 */
const WINDOWS_CORE_DIR_WARN_CHARS = 50;
const SYSTEM_INFO_TIMEOUT_MS = 30_000;

const UDEV_RULE_FILES = [
  '/etc/udev/rules.d/99-platformio-udev.rules',
  '/lib/udev/rules.d/99-platformio-udev.rules',
  '/usr/lib/udev/rules.d/99-platformio-udev.rules',
];

export async function discoverPlatformio(
  ctx: AdapterContext,
  options: { refresh?: boolean } = {},
): Promise<DiscoveryReport> {
  const tool = await runtimeFor(ctx).locate({ refresh: options.refresh ?? false });
  return {
    adapter: 'platformio',
    tools: { [PIO.id]: tool },
    missing: tool ? [] : [PIO.id],
    notes: [
      tool
        ? `PlatformIO Core ${tool.version ?? 'version unknown'} at ${tool.path} (via ${tool.source}).`
        : 'PlatformIO Core was not found; no pio_* tool can run.',
    ],
  };
}

interface SystemInfo {
  coreDir?: string;
  python?: string;
}

/** `pio system info --json-output` wraps each value as `{ title, value }`. Verified on 6.2.0. */
export function parseSystemInfo(stdout: string): SystemInfo {
  const raw = jsonFrom(stdout) as Record<string, { value?: unknown } | undefined>;
  const text = (key: string) => {
    const value = raw[key]?.value;
    return typeof value === 'string' ? value : undefined;
  };
  const info: SystemInfo = {};
  const coreDir = text('core_dir');
  const python = text('python_version');
  if (coreDir) info.coreDir = coreDir;
  if (python) info.python = python;
  return info;
}

export async function platformioDoctor(
  ctx: AdapterContext,
  options: { refresh?: boolean } = {},
): Promise<DoctorReport> {
  const runtime = runtimeFor(ctx);
  const refresh = options.refresh ?? false;
  const checks: DoctorCheck[] = [];

  const tool = await runtime.locate({ refresh });
  if (!tool) {
    const trace = await ctx.locator.explain(PIO, { refresh });
    const nearMisses = trace.attempts.filter((a) => a.outcome !== 'missing');
    checks.push(
      check('pio-core', 'PlatformIO Core', 'fail', 'pio was not found.', {
        detail: [
          `Looked in ${trace.attempts.length} location(s).`,
          ...nearMisses.map((a) => `${a.path}: ${a.outcome}${a.detail ? ` (${a.detail})` : ''}`),
        ].join('\n'),
        remediation: installSteps(ctx.os),
      }),
    );
    return { scope: 'platformio', status: summarize(checks), checks };
  }
  checks.push(
    check(
      'pio-core',
      'PlatformIO Core',
      'ok',
      `${tool.version ?? 'version unknown'} at ${tool.path}`,
      { detail: `Found via ${tool.source}.` },
    ),
  );

  checks.push(
    check(
      'pio-roots',
      'Allowed project directories',
      ctx.config.projectRoots.length === 0 ? 'fail' : 'ok',
      ctx.config.projectRoots.length === 0
        ? 'None configured, so no project may be built or flashed.'
        : ctx.config.projectRoots.join(', '),
      ctx.config.projectRoots.length === 0
        ? {
            remediation: [
              'Set EMBEDDED_MCP_PROJECT_ROOTS to the folder holding your PlatformIO projects, then restart the MCP host.',
            ],
          }
        : {},
    ),
  );

  if (ctx.os.platform === 'win32') {
    checks.push(
      await timedCheck('pio-core-dir', 'Core directory length', async () => {
        const result = await runtime.run(systemInfoArgv(), { timeoutMs: SYSTEM_INFO_TIMEOUT_MS });
        const dir = result.code === 0 ? parseSystemInfo(result.stdout).coreDir : undefined;
        if (!dir)
          return { status: 'skip', summary: 'PlatformIO did not report its Core directory.' };
        return dir.length > WINDOWS_CORE_DIR_WARN_CHARS
          ? {
              status: 'warn',
              summary: `${dir} is ${dir.length} characters; toolchain downloads may fail on the Windows path limit.`,
              remediation: longPathSteps(),
            }
          : { status: 'ok', summary: dir };
      }),
    );
  }

  if (ctx.os.platform === 'linux') {
    checks.push(await udevCheck());
  }

  return { scope: 'platformio', status: summarize(checks), checks };
}

/** `[R]` Not run on Linux: no Linux machine has been available. */
async function udevCheck(): Promise<DoctorCheck> {
  for (const file of UDEV_RULE_FILES) {
    try {
      await fs.access(file);
      return check('pio-udev', 'PlatformIO udev rules', 'ok', file);
    } catch {
      // Not installed here; the other locations may have it.
    }
  }
  return check(
    'pio-udev',
    'PlatformIO udev rules',
    'warn',
    '99-platformio-udev.rules is not installed.',
    {
      detail: 'Without it, uploads and probes fail with a permissions error.',
      remediation: udevSteps(),
    },
  );
}
