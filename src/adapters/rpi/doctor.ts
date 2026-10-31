/**
 * Why the rpi_* tools will or will not work on this machine.
 *
 * Without OpenSSH a remote Pi cannot be reached, but a server running on the Pi
 * can still read its own facts, so a missing client only warns there.
 */

import type { DoctorCheck, DoctorReport } from '../../core/diagnostics.js';
import { check, summarize } from '../../core/diagnostics.js';
import type { ToolSpec } from '../../core/toolchain/locator.js';
import type { AdapterContext, DiscoveryReport } from '../types.js';
import type { RpiRuntime } from './runtime.js';
import { installSteps, SCP, SSH } from './specs.js';

export async function discoverRpi(
  ctx: AdapterContext,
  options: { refresh?: boolean } = {},
): Promise<DiscoveryReport> {
  const ssh = await ctx.locator.locate(SSH, options);
  const scp = await ctx.locator.locate(SCP, options);
  return {
    adapter: 'rpi',
    tools: { [SSH.id]: ssh, [SCP.id]: scp },
    missing: [...(ssh ? [] : [SSH.id]), ...(scp ? [] : [SCP.id])],
    notes: [
      ssh
        ? `OpenSSH ${ssh.version ?? 'version unknown'} at ${ssh.path}.`
        : 'ssh was not found; a remote Raspberry Pi cannot be reached.',
    ],
  };
}

async function toolCheck(
  ctx: AdapterContext,
  spec: ToolSpec,
  refresh: boolean,
  onPi: boolean,
): Promise<DoctorCheck> {
  const tool = await ctx.locator.locate(spec, { refresh });
  if (tool) {
    return check(spec.id, spec.id, 'ok', `${tool.version ?? 'found'} at ${tool.path}`);
  }
  return check(spec.id, spec.id, onPi ? 'warn' : 'fail', `${spec.id} was not found.`, {
    remediation: installSteps(ctx.os),
  });
}

export async function rpiDoctor(
  runtime: RpiRuntime,
  options: { refresh?: boolean } = {},
): Promise<DoctorReport> {
  const { ctx } = runtime;
  const refresh = options.refresh ?? false;
  const model = await runtime.localModel();
  const onPi = model !== undefined;

  const checks: DoctorCheck[] = [
    await toolCheck(ctx, SSH, refresh, onPi),
    await toolCheck(ctx, SCP, refresh, onPi),
    check(
      'rpi-local',
      'This computer',
      'ok',
      onPi ? `Running on ${model}.` : 'Not a Raspberry Pi; a Pi is reached over SSH.',
    ),
    check(
      'rpi-key-login',
      'Key-based login',
      'skip',
      'Checked per host. rpi_info reports what a host refuses.',
      {
        detail:
          'Set it up once with `ssh-copy-id user@host`, then connect by hand to accept the host key.',
      },
    ),
  ];
  return { scope: 'rpi', status: summarize(checks), checks };
}
