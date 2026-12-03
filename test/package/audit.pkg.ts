/**
 * Guards the narrow dependency audit gate in scripts/audit-dependencies.mjs.
 *
 * Proves that only the documented dev-only @anthropic-ai/mcpb -> zod@3 advisory
 * is accepted, while any advisory on bundled runtime dependencies (including
 * root zod) or optional dependencies fails closed.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');
const script = path.join(repoRoot, 'scripts', 'audit-dependencies.mjs');

interface AuditResult {
  ok: boolean;
  blocking: Array<{ name: string }>;
  accepted: Array<{ name: string }>;
}

const { evaluateAudit } = (await import(pathToFileURL(script).href)) as {
  evaluateAudit(report: unknown): AuditResult;
};

const ACCEPTED_ZOD_ENTRY = {
  name: 'zod',
  severity: 'high',
  isDirect: false,
  via: [
    {
      name: 'zod',
      url: 'https://github.com/advisories/GHSA-mrhx-c7xc-m3w5',
      severity: 'high',
      range: '<4.6.6',
    },
  ],
  effects: ['@anthropic-ai/mcpb'],
  nodes: ['node_modules/@anthropic-ai/mcpb/node_modules/zod'],
};

const ACCEPTED_MCPB_ENTRY = {
  name: '@anthropic-ai/mcpb',
  severity: 'high',
  isDirect: true,
  via: ['zod'],
  effects: [],
  nodes: ['node_modules/@anthropic-ai/mcpb'],
};

let tempDir: string | undefined;

afterEach(() => {
  if (tempDir) {
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    tempDir = undefined;
  }
});

describe('dependency audit gate', () => {
  it('passes when no vulnerabilities exist', () => {
    const result = evaluateAudit({ auditReportVersion: 2, vulnerabilities: {} });
    expect(result.ok).toBe(true);
    expect(result.blocking).toEqual([]);
    expect(result.accepted).toEqual([]);
  });

  it('passes when only the dev-only mcpb/zod GHSA-mrhx-c7xc-m3w5 advisory is present', () => {
    const result = evaluateAudit({
      auditReportVersion: 2,
      vulnerabilities: {
        '@anthropic-ai/mcpb': ACCEPTED_MCPB_ENTRY,
        zod: ACCEPTED_ZOD_ENTRY,
      },
    });
    expect(result.ok).toBe(true);
    expect(result.blocking).toEqual([]);
    expect(result.accepted.map((entry) => entry.name)).toEqual(['@anthropic-ai/mcpb', 'zod']);
  });

  it('fails if root zod (bundled runtime) is affected by the same advisory', () => {
    const result = evaluateAudit({
      auditReportVersion: 2,
      vulnerabilities: {
        zod: {
          ...ACCEPTED_ZOD_ENTRY,
          effects: [],
          nodes: ['node_modules/zod', 'node_modules/@anthropic-ai/mcpb/node_modules/zod'],
        },
      },
    });
    expect(result.ok).toBe(false);
    expect(result.blocking.map((entry) => entry.name)).toEqual(['zod']);
  });

  it('fails if a bundled runtime or optional dependency has a high/critical advisory', () => {
    const result = evaluateAudit({
      auditReportVersion: 2,
      vulnerabilities: {
        '@anthropic-ai/mcpb': ACCEPTED_MCPB_ENTRY,
        zod: ACCEPTED_ZOD_ENTRY,
        serialport: {
          name: 'serialport',
          severity: 'high',
          via: [{ url: 'https://github.com/advisories/GHSA-0000-0000-0000' }],
          effects: [],
          nodes: ['node_modules/serialport'],
        },
      },
    });
    expect(result.ok).toBe(false);
    expect(result.blocking.map((entry) => entry.name)).toEqual(['serialport']);
  });

  it('fails if @anthropic-ai/mcpb has an additional unaccepted advisory', () => {
    const result = evaluateAudit({
      auditReportVersion: 2,
      vulnerabilities: {
        '@anthropic-ai/mcpb': {
          ...ACCEPTED_MCPB_ENTRY,
          via: ['zod', 'node-forge'],
        },
        zod: ACCEPTED_ZOD_ENTRY,
      },
    });
    expect(result.ok).toBe(false);
    expect(result.blocking.map((entry) => entry.name)).toEqual(['@anthropic-ai/mcpb']);
  });

  it('throws on malformed audit output rather than failing open', () => {
    expect(() => evaluateAudit({ error: { code: 'ENOTFOUND' } })).toThrow();
  });

  it('exits 0 on accepted-only report and 1 on blocking report via --json-file', () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'embedded-mcp-audit-'));
    const acceptedFile = path.join(tempDir, 'accepted.json');
    fs.writeFileSync(
      acceptedFile,
      JSON.stringify({
        auditReportVersion: 2,
        vulnerabilities: {
          '@anthropic-ai/mcpb': ACCEPTED_MCPB_ENTRY,
          zod: ACCEPTED_ZOD_ENTRY,
        },
      }),
    );
    const okRun = spawnSync(process.execPath, [script, '--json-file', acceptedFile], {
      encoding: 'utf8',
    });
    expect(okRun.status).toBe(0);
    expect(okRun.stdout).toContain('GHSA-mrhx-c7xc-m3w5');

    const blockingFile = path.join(tempDir, 'blocking.json');
    fs.writeFileSync(
      blockingFile,
      JSON.stringify({
        auditReportVersion: 2,
        vulnerabilities: {
          '@modelcontextprotocol/server': {
            name: '@modelcontextprotocol/server',
            severity: 'critical',
            via: [{ url: 'https://github.com/advisories/GHSA-1111-1111-1111' }],
            effects: [],
            nodes: ['node_modules/@modelcontextprotocol/server'],
          },
        },
      }),
    );
    const failRun = spawnSync(process.execPath, [script, '--json-file', blockingFile], {
      encoding: 'utf8',
    });
    expect(failRun.status).toBe(1);
    expect(failRun.stderr).toContain('BLOCKING [critical] @modelcontextprotocol/server');
  });
});
