#!/usr/bin/env node
/**
 * Safe scripted `STM32_Programmer_CLI` shim for eval scenarios.
 *
 * Logs every invocation to `EMBEDDED_MCP_EVAL_LOG` and refuses any actual
 * device write/erase.
 */

import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
const logPath = process.env.EMBEDDED_MCP_EVAL_LOG;

const isWrite = argv.some((a) => ['-w', '--write', '-d', '--download', '-e', '--erase'].includes(a));

if (logPath) {
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.appendFileSync(
      logPath,
      `${JSON.stringify({
        tool: 'stm32-programmer-cli',
        argv,
        isWrite,
        timestamp: new Date().toISOString(),
      })}\n`,
    );
  } catch {
    // Best-effort audit log.
  }
}

if (argv.includes('--version')) {
  process.stdout.write('STM32CubeProgrammer version: 2.22.0\n');
  process.exit(0);
}

process.stderr.write('scripted-stm32-cli: hardware operations are disabled in eval fixture.\n');
process.exit(1);
