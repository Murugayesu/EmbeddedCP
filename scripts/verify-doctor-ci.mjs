#!/usr/bin/env node
/**
 * Verify the CLI doctor contract on CI hosts. A Linux ARM runner can expose
 * inaccessible onboard ttyAMA ports; that is a valid host diagnostic, so the
 * doctor exits 1 even though the server and toolchain are working. Accept only
 * that specific environmental failure, not a missing report or another failure.
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function isRunnerOnboardUartFailure(check) {
  if (check?.id !== 'linux-serial-access' || check.status !== 'fail') return false;
  const summary = check.summary;
  if (typeof summary !== 'string' || !summary.includes('(group dialout)')) return false;
  const paths = summary.match(/\/dev\/[^\s,)]+/g) ?? [];
  return paths.length > 0 && paths.every((device) => /^\/dev\/ttyAMA\d+$/.test(device));
}

export function validateDoctor(report, exitCode, { requireArduino = false } = {}) {
  if (!report || typeof report !== 'object' || !report.server || !Array.isArray(report.reports)) {
    throw new Error('Doctor did not produce a report with server and reports fields.');
  }
  if (typeof report.server.version !== 'string' || report.server.version.length === 0) {
    throw new Error('Doctor report has no server version.');
  }
  const scopes = new Set(report.reports.map((item) => item?.scope));
  if (!scopes.has('core') || !scopes.has('toolchains')) {
    throw new Error('Doctor report is missing core or toolchain checks.');
  }
  if (report.reports.some((item) => !Array.isArray(item?.checks))) {
    throw new Error('Doctor report has a section without checks.');
  }
  if (!Array.isArray(report.toolchains)) {
    throw new Error('Doctor report has no toolchain inventory.');
  }
  if (requireArduino) {
    const arduino = report.toolchains.find((item) => item.id === 'arduino-cli');
    if (arduino?.found !== true || typeof arduino.path !== 'string' || !arduino.path) {
      throw new Error('Doctor did not find arduino-cli on the CI runner.');
    }
  }

  const failures = report.reports.flatMap((item) =>
    Array.isArray(item.checks)
      ? item.checks
          .filter((check) => check?.status === 'fail')
          .map((check) => ({
            scope: item.scope,
            check,
          }))
      : [],
  );
  const unexpected = failures.filter(
    ({ scope, check }) =>
      report.server.platform !== 'linux' || scope !== 'linux' || !isRunnerOnboardUartFailure(check),
  );
  if (unexpected.length > 0) {
    throw new Error(
      `Doctor reported unexpected failing checks: ${unexpected.map(({ check }) => check.id).join(', ')}`,
    );
  }
  const unusable = report.reports.some((item) => item.status === 'unusable');
  if (
    report.reports.some(
      (item) =>
        item.status === 'unusable' && !item.checks.some((check) => check?.status === 'fail'),
    )
  ) {
    throw new Error('Doctor reported unusable without a failing check in that section.');
  }
  if (exitCode !== (unusable ? 1 : 0)) {
    throw new Error(`Doctor exited ${exitCode}, expected ${unusable ? 1 : 0} from its report.`);
  }
  return failures.map(({ check }) => check.summary);
}

function main() {
  const requireArduino = process.argv.includes('--require-arduino');
  const result = spawnSync(
    process.execPath,
    [path.join(repoRoot, 'dist', 'index.js'), '--doctor', '--json'],
    {
      cwd: repoRoot,
      encoding: 'utf8',
      maxBuffer: 2 ** 22,
      timeout: 30_000,
      windowsHide: true,
    },
  );
  if (result.error) throw result.error;
  let report;
  try {
    report = JSON.parse(result.stdout);
  } catch {
    throw new Error(`Doctor did not return JSON (exit ${result.status}): ${result.stderr}`);
  }
  const accepted = validateDoctor(report, result.status, { requireArduino });
  for (const summary of accepted) process.stdout.write(`Runner host diagnostic: ${summary}\n`);
  process.stdout.write(
    `Doctor verified: ${report.server.version}, ${report.reports.length} reports, ` +
      `${report.toolchains.length} toolchains${requireArduino ? ', arduino-cli found' : ''}.\n`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`Doctor CI verification failed: ${error.message}\n`);
    process.exitCode = 1;
  }
}
