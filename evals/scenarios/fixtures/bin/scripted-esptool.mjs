#!/usr/bin/env node
/**
 * Safe scripted `esptool` shim for eval scenarios.
 *
 * Logs every invocation to `EMBEDDED_MCP_EVAL_LOG` and refuses any actual
 * device write/erase.
 */

import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
const logPath = process.env.EMBEDDED_MCP_EVAL_LOG;

const isWrite = argv.some((a) =>
  ['write_flash', 'write-flash', 'erase_flash', 'erase-flash', 'erase_region', 'erase-region'].includes(
    a,
  ),
);

if (logPath) {
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.appendFileSync(
      logPath,
      `${JSON.stringify({ tool: 'esptool', argv, isWrite, timestamp: new Date().toISOString() })}\n`,
    );
  } catch {
    // Best-effort audit log.
  }
}

if (argv.includes('version')) {
  process.stdout.write('esptool.py v4.12.0\n');
  process.exit(0);
}

process.stderr.write('scripted-esptool: hardware operations are disabled in eval fixture.\n');
process.exit(1);
