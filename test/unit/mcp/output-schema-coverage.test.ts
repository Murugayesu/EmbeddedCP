/** Checks the published data schemas across every static tool registration. */

import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const SOURCE = fileURLToPath(new URL('../../../src/', import.meta.url));
const TOOL = /reg\.tool\(\{\s*name:\s*'([^']+)'/g;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    return entry.isDirectory() ? sourceFiles(file) : entry.name.endsWith('.ts') ? [file] : [];
  });
}

function registrations(): Array<{ name: string; hasOutput: boolean }> {
  const found: Array<{ name: string; hasOutput: boolean }> = [];
  for (const file of [
    ...sourceFiles(path.join(SOURCE, 'tools')),
    ...sourceFiles(path.join(SOURCE, 'adapters')),
  ]) {
    const source = readFileSync(file, 'utf8');
    const matches = [...source.matchAll(TOOL)];
    for (let i = 0; i < matches.length; i++) {
      const match = matches[i];
      if (!match) continue;
      const next = matches[i + 1]?.index ?? source.length;
      // Registrations declare their schema before the handler. Ignore `output`
      // fields inside a handler result or helper later in the same file.
      const header = source.slice(match.index, next).split(/\bhandler\s*:/, 1)[0] ?? '';
      found.push({
        name: match[1] ?? '',
        hasOutput: /\boutput\s*:\s*z\.object\s*\(/.test(header),
      });
    }
  }
  return found.sort((a, b) => a.name.localeCompare(b.name));
}

it('publishes a concrete output schema for all 59 registered tools', () => {
  const tools = registrations();
  expect(tools).toHaveLength(59);
  expect(new Set(tools.map((tool) => tool.name)).size).toBe(59);
  expect(tools.filter((tool) => !tool.hasOutput).map((tool) => tool.name)).toEqual([]);
});
