#!/usr/bin/env node
/**
 * Audits the full dependency tree (including devDependencies, where bundled
 * runtime dependencies live) without masking production or bundled runtime risk.
 *
 * `@anthropic-ai/mcpb@2.1.2` is a dev-only build tool (`npm run build:mcpb`) that
 * depends on `zod@^3.25.67`, triggering GHSA-mrhx-c7xc-m3w5 (`zod <4.6.6`).
 * Root `zod` (bundled into `dist/index.js`) is `4.6.7` (patched). No patched
 * `@anthropic-ai/mcpb` exists on npm as of 2.1.2, so this gate narrowly records
 * that exact dev-only build-tool advisory while failing on any other high or
 * critical advisory anywhere in the tree.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BLOCKING_SEVERITIES = new Set(['high', 'critical']);
const ACCEPTED_ADVISORY_URL = 'https://github.com/advisories/GHSA-mrhx-c7xc-m3w5';
const ACCEPTED_ZOD_NODE = 'node_modules/@anthropic-ai/mcpb/node_modules/zod';
const ACCEPTED_MCPB_NODE = 'node_modules/@anthropic-ai/mcpb';

function exactStrings(value, expected) {
  return (
    Array.isArray(value) &&
    value.length === expected.length &&
    value.every((item, index) => item === expected[index])
  );
}

function isAcceptedMcpbZod(entry) {
  return (
    entry?.name === 'zod' &&
    exactStrings(entry.nodes, [ACCEPTED_ZOD_NODE]) &&
    exactStrings(entry.effects, ['@anthropic-ai/mcpb']) &&
    Array.isArray(entry.via) &&
    entry.via.length > 0 &&
    entry.via.every(
      (via) => typeof via === 'object' && via !== null && via.url === ACCEPTED_ADVISORY_URL,
    )
  );
}

function isAcceptedMcpbWrapper(entry, zodAccepted) {
  return (
    zodAccepted &&
    entry?.name === '@anthropic-ai/mcpb' &&
    exactStrings(entry.nodes, [ACCEPTED_MCPB_NODE]) &&
    exactStrings(entry.effects, []) &&
    exactStrings(entry.via, ['zod'])
  );
}

/**
 * Evaluates an `npm audit --json` report (auditReportVersion 2).
 * Returns `{ ok, blocking, accepted }` where `blocking` lists any high/critical
 * vulnerabilities outside the narrow dev-only mcpb/Zod 3 build-tool exception.
 */
export function evaluateAudit(report) {
  if (report?.auditReportVersion !== 2 || typeof report.vulnerabilities !== 'object') {
    throw new Error('npm audit --json did not return a valid auditReportVersion 2 report.');
  }

  const entries = Object.values(report.vulnerabilities);
  const zodAccepted = entries.some((entry) => isAcceptedMcpbZod(entry));
  const blocking = [];
  const accepted = [];

  for (const entry of entries) {
    if (!BLOCKING_SEVERITIES.has(entry?.severity)) continue;
    if (isAcceptedMcpbZod(entry) || isAcceptedMcpbWrapper(entry, zodAccepted)) {
      accepted.push(entry);
    } else {
      blocking.push(entry);
    }
  }

  return { ok: blocking.length === 0, blocking, accepted };
}

function npmCliEntry() {
  const fromLifecycle = process.env.npm_execpath;
  const candidates = [
    fromLifecycle?.endsWith('npm-cli.js') ? fromLifecycle : undefined,
    path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(
      path.dirname(process.execPath),
      '..',
      'lib',
      'node_modules',
      'npm',
      'bin',
      'npm-cli.js',
    ),
  ];
  const entry = candidates.find((candidate) => candidate && fs.existsSync(candidate));
  if (!entry) throw new Error(`Cannot find npm-cli.js next to ${process.execPath}.`);
  return entry;
}

function runNpmAuditJson() {
  const result = spawnSync(process.execPath, [npmCliEntry(), 'audit', '--json'], {
    encoding: 'utf8',
    maxBuffer: 2 ** 26,
    windowsHide: true,
  });
  if (result.error) throw result.error;
  if (!result.stdout?.trim()) {
    throw new Error(`npm audit --json produced no output: ${result.stderr || result.status}`);
  }
  const parsed = JSON.parse(result.stdout);
  if (parsed.error) {
    throw new Error(`npm audit failed: ${parsed.error.summary || parsed.error.code}`);
  }
  return parsed;
}

function main() {
  const fileFlag = process.argv.indexOf('--json-file');
  const report =
    fileFlag !== -1
      ? JSON.parse(fs.readFileSync(path.resolve(process.argv[fileFlag + 1]), 'utf8'))
      : runNpmAuditJson();

  const { ok, blocking, accepted } = evaluateAudit(report);
  if (accepted.length > 0) {
    process.stdout.write(
      `Accepted dev-only build-tool limit: ${ACCEPTED_ADVISORY_URL} in ${ACCEPTED_ZOD_NODE} (affects @anthropic-ai/mcpb only; bundled runtime zod is unaffected).\n`,
    );
  }
  if (!ok) {
    for (const entry of blocking) {
      process.stderr.write(
        `BLOCKING [${entry.severity}] ${entry.name} (${(entry.nodes ?? []).join(', ')})\n`,
      );
    }
    return 1;
  }
  process.stdout.write('Dependency audit passed (no unaccepted high/critical advisories).\n');
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
