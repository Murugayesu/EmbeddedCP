/**
 * Deciding how a flash will run, before anything does.
 *
 * Kept apart from the tool so the two backends' rules can be read side by side.
 * The backend is chosen once and never swapped after a failure, and OpenOCD's
 * extra requirements live here: it cannot list probes, so it needs the interface
 * named, plus the probe's serial or `anyProbe: true` as a stated choice.
 */

import fs from 'node:fs/promises';
import { EmbeddedError } from '../../../core/errors.js';
import type { LocatedTool } from '../../../core/toolchain/locator.js';
import type { FirmwareFormat, Protocol } from '../argv.js';
import { assertSerial, downloadArgv, isSelector, resetArgv, selectorSerial } from '../argv.js';
import type { BackendName } from '../errors.js';
import type { OpenocdInterface } from '../openocd.js';
import {
  assertTargetName,
  effectiveInterface,
  OPENOCD_INTERFACES,
  programArgv,
  targetConfig,
  targetsForChip,
} from '../openocd.js';
import { openocdScripts } from '../specs.js';
import type { ProbeToolDeps, ResolvedProbe } from './common.js';
import { leaseKey, relatedPorts, resolveProbe } from './common.js';

export interface FlashArgs {
  chip: string;
  verify: boolean;
  reset: boolean;
  file: string;
  format: FirmwareFormat;
  address?: string | undefined;
  probe?: string | undefined;
  protocol?: Protocol | undefined;
  speedKHz?: number | undefined;
  connectUnderReset?: boolean | undefined;
  openocdInterface?: OpenocdInterface | undefined;
  openocdTarget?: string | undefined;
  anyProbe?: boolean | undefined;
}

export interface Plan {
  backend: BackendName;
  tool: LocatedTool;
  key: string;
  related: string[];
  args: string[];
  /** OpenOCD only: where it runs, which decides what its relative configs open. */
  cwd?: string;
  /** probe-rs only: `download` cannot be relied on to start the firmware. */
  resetArgs?: string[];
  probe?: string;
  probeSource: ResolvedProbe['source'];
  notes: string[];
}

export async function chooseBackend(
  deps: ProbeToolDeps,
  wanted: 'auto' | BackendName,
  request: FlashArgs,
): Promise<{ name: BackendName; tool: LocatedTool }> {
  if (wanted === 'probe-rs') {
    return { name: 'probe-rs', tool: await deps.runtime.requireProbeRs() };
  }
  const probeRs = wanted === 'auto' ? await deps.runtime.probeRs() : undefined;
  if (probeRs) return { name: 'probe-rs', tool: probeRs };

  const openocd = await deps.runtime.openocd();
  if (openocd && (wanted === 'openocd' || request.openocdInterface !== undefined)) {
    return { name: 'openocd', tool: openocd };
  }
  if (!openocd && wanted === 'openocd') {
    throw new EmbeddedError('TOOLCHAIN_NOT_FOUND', 'OpenOCD was not found on this machine.', {
      remediation: [
        'Install it (brew install open-ocd, apt install openocd, or the xPack build on Windows), or set OPENOCD_PATH.',
        'Or install probe-rs and use backend: "probe-rs".',
      ],
    });
  }
  if (!openocd) return { name: 'probe-rs', tool: await deps.runtime.requireProbeRs() };
  throw new EmbeddedError(
    'INVALID_ARGUMENT',
    'probe-rs is not installed, and OpenOCD needs to be told which kind of probe to use.',
    {
      hint: 'OpenOCD cannot list probes, so this is never guessed.',
      remediation: [
        `Pass openocdInterface: one of ${OPENOCD_INTERFACES.join(', ')}.`,
        'Or install probe-rs, which finds the probe by itself.',
      ],
    },
  );
}

export async function probeRsPlan(
  deps: ProbeToolDeps,
  tool: LocatedTool,
  request: FlashArgs,
  options: { dryRun: boolean; signal: AbortSignal },
): Promise<Plan> {
  const target = await resolveProbe(deps, request.probe, options);
  const attach = {
    chip: request.chip,
    ...(target.selector !== undefined ? { selector: target.selector } : {}),
    ...(request.protocol !== undefined ? { protocol: request.protocol } : {}),
    ...(request.speedKHz !== undefined ? { speedKHz: request.speedKHz } : {}),
    ...(request.connectUnderReset === true ? { connectUnderReset: true } : {}),
  };
  const plan: Plan = {
    backend: 'probe-rs',
    tool,
    key: leaseKey(target.probe ?? {}),
    related: await relatedPorts(deps.ctx, target.probe),
    args: downloadArgv({
      ...attach,
      file: request.file,
      format: request.format,
      verify: request.verify,
      ...(request.address !== undefined ? { address: request.address } : {}),
    }),
    probeSource: target.source,
    notes: [...target.notes],
  };
  if (request.reset) plan.resetArgs = resetArgv(attach);
  if (target.selector !== undefined) plan.probe = target.selector;
  return plan;
}

async function exists(file: string): Promise<boolean> {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}

async function chooseTarget(
  deps: ProbeToolDeps,
  request: FlashArgs,
  scriptsDir: string | undefined,
): Promise<string> {
  const names =
    request.openocdTarget !== undefined
      ? [assertTargetName(request.openocdTarget)]
      : targetsForChip(request.chip);
  const first = names[0];
  if (!first) {
    throw new EmbeddedError(
      'INVALID_ARGUMENT',
      `There is no known OpenOCD config for ${request.chip}.`,
      { remediation: ['Pass openocdTarget with the bare name of a config, e.g. stm32f4x.'] },
    );
  }
  if (scriptsDir === undefined) return targetConfig(first);
  const available = new Set<string>();
  for (const name of names) {
    for (const relative of [`target/nordic/${name}.cfg`, `target/${name}.cfg`]) {
      if (await exists(deps.ctx.os.path.join(scriptsDir, relative))) available.add(relative);
    }
  }
  for (const name of names) {
    const file = targetConfig(name, (relative) => available.has(relative));
    if (available.has(file)) return file;
  }
  throw new EmbeddedError(
    'INVALID_ARGUMENT',
    `This OpenOCD has no config for ${request.openocdTarget ?? request.chip}.`,
    {
      hint: `Looked for ${names.join(', ')} in ${scriptsDir}.`,
      remediation: ['Pass openocdTarget with a name from its target directory.'],
    },
  );
}

export async function openocdPlan(
  deps: ProbeToolDeps,
  tool: LocatedTool,
  request: FlashArgs,
): Promise<Plan> {
  if (!request.openocdInterface) {
    throw new EmbeddedError('INVALID_ARGUMENT', 'OpenOCD needs `openocdInterface`.', {
      remediation: [`Pass one of ${OPENOCD_INTERFACES.join(', ')}.`],
    });
  }
  if (request.protocol !== undefined || request.connectUnderReset === true) {
    throw new EmbeddedError(
      'INVALID_ARGUMENT',
      '`protocol` and `connectUnderReset` apply only to probe-rs.',
      { remediation: ['Drop them for OpenOCD, which uses SWD through a fixed template.'] },
    );
  }
  const serial = serialOf(request.probe);
  if (serial === undefined && request.anyProbe !== true) {
    throw new EmbeddedError(
      'PORT_AMBIGUOUS',
      'OpenOCD cannot list probes, so it would write through the first one it opens.',
      {
        hint: 'With more than one board attached, that may not be the one you mean.',
        remediation: [
          'Pass `probe` with the serial number, printed on J-Link labels and shown by stm32_list_probes for an ST-Link.',
          'If exactly one board is attached, pass anyProbe: true to accept that.',
        ],
      },
    );
  }
  const scripts = await openocdScripts(tool.path, deps.ctx.os);
  const interfaceName = effectiveInterface(request.openocdInterface, scripts.stFork);
  const notes: string[] = [];
  if (interfaceName !== request.openocdInterface) {
    notes.push(`Using ${interfaceName}: ST's OpenOCD cannot use ${request.openocdInterface}.`);
  }
  if (serial === undefined) {
    notes.push('anyProbe is set: OpenOCD will use the first matching probe it opens.');
  }
  const targetFile = await chooseTarget(deps, request, scripts.dir);
  const vendorId = interfaceName.startsWith('stlink') ? '0483' : undefined;
  const key = leaseKey({
    ...(vendorId ? { vendorId } : { vendorId: interfaceName }),
    ...(serial !== undefined ? { serial } : {}),
  });
  const plan: Plan = {
    backend: 'openocd',
    tool,
    key,
    related: serial ? await serialPortsOf(deps, serial) : [],
    args: programArgv(
      {
        interfaceName,
        targetFile,
        file: request.file,
        verify: request.verify,
        reset: request.reset,
        ...(request.address !== undefined ? { address: request.address } : {}),
        ...(serial !== undefined ? { serial } : {}),
        ...(request.speedKHz !== undefined ? { speedKHz: request.speedKHz } : {}),
        ...(scripts.dir ? { searchPath: scripts.dir } : {}),
      },
      deps.ctx.os,
    ),
    probeSource: serial === undefined ? 'unresolved' : 'argument',
    notes,
  };
  if (serial !== undefined) plan.probe = serial;
  if (scripts.dir) plan.cwd = scripts.dir;
  return plan;
}

/** A selector may name only VID:PID, which says nothing about which probe it is. */
function serialOf(probe: string | undefined): string | undefined {
  if (probe === undefined) return undefined;
  if (!isSelector(probe)) return assertSerial(probe);
  return selectorSerial(probe);
}

function serialPortsOf(deps: ProbeToolDeps, serial: string): Promise<string[]> {
  return relatedPorts(deps.ctx, { serial, vendorId: '', productId: '' });
}
