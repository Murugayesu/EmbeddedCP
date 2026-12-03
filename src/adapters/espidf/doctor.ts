/**
 * Why the ESP tools will or will not work on this machine.
 *
 * Ordered the way a failure cascades: no installation means no Python, no
 * Python means no environment, and only a captured environment can prove
 * `idf.py` actually runs. esptool and the board are independent of all that,
 * because flashing and chip identification need only esptool.
 */

import type { DoctorCheck, DoctorReport } from '../../core/diagnostics.js';
import { check, summarize, timedCheck } from '../../core/diagnostics.js';
import { ESPTOOL } from '../../core/toolchain/candidates.js';
import type { AdapterContext } from '../types.js';
import { MSYS_VARIABLES } from './env.js';
import type { IdfFs } from './files.js';
import { ESP_USB_VENDORS, isEspBridge } from './ports.js';
import type { IdfRuntime } from './runtime.js';
import { idfPythonSpec } from './specs.js';

const IDF_VERSION_TIMEOUT_MS = 60_000;

export async function espidfDoctor(
  ctx: AdapterContext,
  runtime: IdfRuntime,
  files: IdfFs,
  options: { refresh?: boolean } = {},
): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];
  const probe = await runtime.probe({ refresh: options.refresh ?? false });
  const { install, python, env, setup, search } = probe;

  if (!install) {
    checks.push(
      check(
        'espidf-install',
        'ESP-IDF installation',
        'fail',
        'No ESP-IDF installation was found.',
        {
          detail: search.steps
            .map((s) => `${s.where}: ${s.outcome}${s.detail ? ` (${s.detail})` : ''}`)
            .join('\n'),
          remediation: probe.problem?.remediation ?? [],
        },
      ),
    );
  } else {
    const others = search.installs
      .filter((i) => i !== install)
      .map((i) => `${i.name} (${i.idfPath})`);
    checks.push(
      check(
        'espidf-install',
        'ESP-IDF installation',
        'ok',
        `ESP-IDF ${install.version ?? install.name} at ${install.idfPath} (from ${install.source}${install.registry ? `: ${install.registry}` : ''}).`,
        others.length > 0 ? { detail: `Also installed, not used: ${others.join(', ')}` } : {},
      ),
    );

    if (python) {
      checks.push(
        check(
          'espidf-python',
          'ESP-IDF Python',
          'ok',
          `Python ${python.version ?? '?'} at ${python.path}`,
        ),
      );
    } else {
      const trace = await ctx.locator.explain(idfPythonSpec(install.python));
      checks.push(
        check(
          'espidf-python',
          'ESP-IDF Python',
          'fail',
          'The installation has no usable Python environment.',
          {
            detail: trace.attempts
              .filter((a) => a.outcome !== 'missing')
              .map((a) => `${a.path}: ${a.outcome}${a.detail ? ` (${a.detail})` : ''}`)
              .join('\n'),
            remediation: probe.problem?.remediation ?? [],
          },
        ),
      );
    }

    if (python && !env) {
      checks.push(
        check(
          'espidf-env',
          'ESP-IDF environment',
          'fail',
          probe.problem?.message ?? 'Not captured.',
          {
            ...(probe.problem?.stderrTail ? { detail: probe.problem.stderrTail } : {}),
            remediation: probe.problem?.remediation ?? [],
          },
        ),
      );
    }
    if (env) {
      const missing: string[] = [];
      for (const tool of ['cmake', 'ninja']) {
        const name = ctx.os.platform === 'win32' ? `${tool}.exe` : tool;
        const found = await anyExists(
          files,
          env.pathEntries.map((d) => ctx.os.path.join(d, name)),
        );
        if (!found) missing.push(tool);
      }
      const hostMsys = MSYS_VARIABLES.filter((v) => ctx.os.env[v] !== undefined);
      const notes = [
        `Captured from ${env.sourceFile} (${env.source}), ${env.pathEntries.length} PATH entries.`,
        ...env.warnings,
        ...(hostMsys.length > 0
          ? [
              `This server was started from an MSYS/Git Bash shell (${hostMsys.join(', ')}); those variables are removed for ESP-IDF, which otherwise silently does nothing.`,
            ]
          : []),
      ];
      checks.push(
        check(
          'espidf-env',
          'ESP-IDF environment',
          missing.length > 0 ? 'fail' : 'ok',
          missing.length > 0
            ? `The captured PATH has no ${missing.join(' or ')}, so builds cannot run.`
            : 'Captured; cmake and ninja are on the build PATH.',
          {
            detail: notes.join('\n'),
            ...(missing.length > 0
              ? {
                  remediation: [
                    'Repair the installation with EIM so its tools are installed, then call esp_doctor with refresh: true.',
                  ],
                }
              : {}),
          },
        ),
      );
    }

    if (setup) {
      checks.push(
        await timedCheck('espidf-run', 'idf.py runs', async () => {
          const run = await runtime.runIdf(setup, ['--version'], {
            timeoutMs: IDF_VERSION_TIMEOUT_MS,
          });
          const version = /ESP-IDF\s+(\S+)/.exec(run.stdout)?.[1];
          if (run.code === 0 && version)
            return { status: 'ok', summary: `idf.py --version: ${version}` };
          return {
            status: 'fail',
            summary: `idf.py --version exited with code ${run.code}.`,
            detail: `${run.stderr}\n${run.stdout}`.trim().slice(-1500),
            remediation: [
              ctx.os.platform === 'win32'
                ? 'Open an ESP-IDF terminal from the Start menu and run idf.py --version; repair with EIM if it fails there too.'
                : 'Source the activation script or export.sh in a terminal and run idf.py --version; repair the installation if it fails there too.',
            ],
          };
        }),
      );
    }
  }

  checks.push(
    await timedCheck('esptool', 'esptool', async () => {
      const tool = await ctx.locator.locate(ESPTOOL, { refresh: options.refresh ?? false });
      if (!tool) {
        const trace = await ctx.locator.explain(ESPTOOL);
        return {
          status: 'fail',
          summary: 'Not found, so no board can be flashed, erased or identified.',
          detail: `Looked in ${trace.attempts.length} location(s).`,
          remediation: [
            'ESP-IDF (EIM) and the Arduino ESP32 core both install it; or set ESPTOOL_PATH to an esptool executable.',
          ],
        };
      }
      const esptool = await runtime.esptool();
      return {
        status: 'ok',
        summary: `esptool ${tool.version ?? '?'} at ${tool.path} (${esptool.dialect} command spelling).`,
      };
    }),
  );

  checks.push(
    check(
      'espidf-roots',
      'Allowed project directories',
      ctx.config.projectRoots.length === 0 ? 'fail' : 'ok',
      ctx.config.projectRoots.length === 0
        ? 'None configured, so no project may be built or flashed.'
        : `${ctx.config.projectRoots.length} configured: ${ctx.config.projectRoots.join(', ')}`,
      ctx.config.projectRoots.length === 0
        ? {
            remediation: [
              'Set EMBEDDED_MCP_PROJECT_ROOTS to the folder holding your ESP-IDF projects, then restart the MCP host.',
            ],
          }
        : {},
    ),
  );

  checks.push(
    await timedCheck('esp-boards', 'Connected ESP boards', async () => {
      const ports = (
        await ctx.enumerator.list({ refresh: options.refresh ?? false, includeAll: true })
      ).filter(isEspBridge);
      if (ports.length > 0) {
        const probeIssue = ctx.enumerator.probeIssue?.();
        return {
          status: probeIssue ? 'warn' : 'ok',
          summary: `${ports.map((p) => `${p.path} (${p.friendlyName})`).join(', ')}${probeIssue ? '; OS USB probing is unavailable, so other boards may be missing.' : ''}`,
          ...(ports.length > 1 || probeIssue
            ? {
                detail: [
                  ...(ports.length > 1
                    ? ['More than one: device tools will need an explicit `port`.']
                    : []),
                  ...(probeIssue ? [probeIssue] : []),
                ].join('\n'),
              }
            : {}),
        };
      }
      // list() already refreshed the probe when requested. Reuse its result (or
      // short failure cache) rather than paying a second OS process timeout.
      const stranded = (await ctx.enumerator.devicesWithoutPorts()).filter(
        (d) => d.vendorId !== undefined && d.vendorId.toLowerCase() in ESP_USB_VENDORS,
      );
      const first = stranded[0];
      if (first) {
        return {
          status: 'fail',
          summary: `${first.description} is plugged in but has no serial port: ${first.reason}`,
          remediation: first.remediation,
        };
      }
      const probeIssue = ctx.enumerator.probeIssue?.();
      if (probeIssue) {
        return {
          status: 'warn',
          summary: 'The OS USB probe is unavailable, so connected ESP boards may be missing.',
          detail: probeIssue,
          remediation: [
            'Retry esp_doctor with refresh: true after checking OS device permissions.',
          ],
        };
      }
      return {
        status: 'warn',
        summary: 'No ESP board is connected.',
        remediation: [
          `Connect the board with a data-capable USB cable. Recognised USB bridges: ${Object.values(ESP_USB_VENDORS).join(', ')}.`,
        ],
      };
    }),
  );

  return { scope: 'espidf', status: summarize(checks), checks };
}

async function anyExists(files: IdfFs, paths: string[]): Promise<boolean> {
  for (const p of paths) {
    if ((await files.stat(p))?.isFile) return true;
  }
  return false;
}
