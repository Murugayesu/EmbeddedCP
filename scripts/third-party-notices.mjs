#!/usr/bin/env node
/**
 * Writes the licences of everything bundled into dist/.
 *
 * The SDK and its dependencies are compiled into our bundle, so they reach users
 * as part of our package with no node_modules/ copy of their licence beside them,
 * and minification drops the headers. MIT and BSD both require that notice to
 * travel with the code. The list comes from the source maps, so it is exactly
 * what the bundler pulled in and cannot drift from a hand-kept copy.
 *
 * Some of it is not installed at all: the SDK compiles ajv, fast-uri and others
 * into its own dist and ships none of their licences, so those texts are kept in
 * scripts/third-party-licenses/. A package with no licence on file stops the
 * build, so an SDK upgrade that vendors something new cannot slip through.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');
const OUTPUT = 'THIRD-PARTY-NOTICES.md';
const VENDORED_LICENSES = path.join(root, 'scripts', 'third-party-licenses');
const SDK_SCOPE = '@modelcontextprotocol/';
const MARKER = 'node_modules/';

/** The package a bundled source file came from, by its last node_modules/ segment. */
function packageName(source) {
  const normal = source.replaceAll('\\', '/');
  const index = normal.lastIndexOf(MARKER);
  if (index === -1) return undefined;
  const parts = normal.slice(index + MARKER.length).split('/');
  return (parts[0]?.startsWith('@') ? parts.slice(0, 2) : parts.slice(0, 1)).join('/');
}

function bundledPackages() {
  const names = new Set();
  for (const file of fs.readdirSync(dist).filter((name) => name.endsWith('.map'))) {
    const { sources } = JSON.parse(fs.readFileSync(path.join(dist, file), 'utf8'));
    for (const source of sources) {
      const name = packageName(source);
      if (name) names.add(name);
    }
  }
  return [...names].sort();
}

function installed(name) {
  const dir = path.join(root, 'node_modules', ...name.split('/'));
  const manifest = path.join(dir, 'package.json');
  if (!fs.existsSync(manifest)) return undefined;
  const { version, license } = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  const file = fs.readdirSync(dir).find((entry) => /^licen[cs]e/i.test(entry));
  if (!file) throw new Error(`${name} has no licence file: it cannot ship.`);
  return {
    heading: `${name} ${version} (${license})`,
    text: fs.readFileSync(path.join(dir, file), 'utf8').trim(),
  };
}

function section(name) {
  const found = installed(name);
  if (found) return `## ${found.heading}\n\n${found.text}\n`;
  // The SDK's internal workspace packages are published under its own licence.
  if (name.startsWith(SDK_SCOPE)) return undefined;
  const file = path.join(VENDORED_LICENSES, `${name.replaceAll('/', '-')}.txt`);
  if (!fs.existsSync(file)) {
    throw new Error(
      `${name} is bundled but neither installed nor in scripts/third-party-licenses/. ` +
        'Add its licence text there: it cannot ship without one.',
    );
  }
  const text = fs.readFileSync(file, 'utf8').trim();
  return `## ${name} (vendored in @modelcontextprotocol/server)\n\n${text}\n`;
}

const sections = bundledPackages()
  .map((name) => ({ name, text: section(name) }))
  .filter((entry) => entry.text !== undefined);
if (sections.length === 0) throw new Error('No bundled packages found: are source maps on?');

const body = sections.map((entry) => entry.text).join('\n');
fs.writeFileSync(
  path.join(dist, OUTPUT),
  `# Third-party notices\n\nThis package bundles the following software.\n\n${body}`,
);
process.stdout.write(`${OUTPUT}: ${sections.map((entry) => entry.name).join(', ')}\n`);
