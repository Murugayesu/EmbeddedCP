#!/usr/bin/env node
/**
 * Installs the packed tarball the way a user would, and proves it runs.
 *
 * Everything else in the test suite runs inside the repository, where
 * node_modules quietly supplies whatever the package forgot to ship. This is the
 * check that catches a missing file or an undeclared dependency, so it installs
 * into an empty directory and runs from a second one.
 *
 *   node scripts/smoke-tarball.mjs                     pack, then check
 *   node scripts/smoke-tarball.mjs --tarball file.tgz  check an existing tarball
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { npm } from './lib/npm.mjs';
import { mcpHandshake, runDoctor, runVersion, verifySerialBinding } from './lib/verify-install.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

// Nothing here belongs on a user's machine. Source maps are excluded because
// they embed the whole source tree and double the download.
const FORBIDDEN = [
  /^src\//,
  /^test\//,
  /^scripts\//,
  /^\.claude\//,
  /^\.github\//,
  /\.map$/,
  /\.env/,
];
const REQUIRED = [
  'bin/embedded-mcp.js',
  'dist/index.js',
  'dist/THIRD-PARTY-NOTICES.md',
  'package.json',
  'README.md',
  'LICENSE',
];

const log = (text) => process.stdout.write(`${text}\n`);

function fail(message) {
  throw new Error(message);
}

function checkFiles(out) {
  // The build's own output comes first, and its colour codes contain brackets.
  const [info] = JSON.parse(out.slice(out.search(/^\[$/m)));
  const names = info.files.map((file) => file.path);
  const forbidden = names.filter((name) => FORBIDDEN.some((rule) => rule.test(name)));
  if (forbidden.length > 0) fail(`The tarball ships ${forbidden.join(', ')}`);
  const missing = REQUIRED.filter((name) => !names.includes(name));
  if (missing.length > 0) fail(`The tarball is missing ${missing.join(', ')}`);
  log(`tarball holds ${names.length} files, ${info.size} bytes, ${info.unpackedSize} unpacked`);
  return info;
}

function pack(destination) {
  const out = npm(['pack', '--json', '--pack-destination', destination], { cwd: root });
  return path.join(destination, checkFiles(out).filename);
}

/**
 * bash expands `embedded-mcp-*.tgz` and Windows shells do not, so the pattern can
 * arrive as it was written or as several names. Taking the first of several would
 * quietly test a leftover from an earlier run instead of the release.
 */
function findTarball(args) {
  const found = args.flatMap((arg) => {
    if (!arg.includes('*')) return fs.existsSync(arg) ? [path.resolve(arg)] : [];
    const folder = path.resolve(path.dirname(arg));
    const parts = path.basename(arg).split('*');
    const pattern = parts.map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
    const matches = fs.readdirSync(folder).filter((name) => new RegExp(`^${pattern}$`).test(name));
    return matches.map((name) => path.join(folder, name));
  });
  if (found.length !== 1) {
    fail(`--tarball needs exactly one file, but [${args.join(', ')}] gave ${found.length}.`);
  }
  return found[0];
}

/**
 * Naming the file makes npm read that tarball rather than pack the working tree,
 * so these are the bytes being released. Asking npm rather than `tar` also avoids
 * GNU tar reading the colon in `D:\...` as a remote host, and bsdtar on Windows
 * lacking the flag that turns that off.
 */
function checkTarball(tarball) {
  checkFiles(npm(['pack', tarball, '--dry-run', '--json', '--ignore-scripts'], { cwd: root }));
  return tarball;
}

/** The bin link is what `npx embedded-mcp` runs, shebang and exec bit included. */
function runBinLink(project, cwd) {
  const link = path.join(project, 'node_modules', '.bin', 'embedded-mcp');
  const windows = process.platform === 'win32';
  const result = windows
    ? // Explicit .\ because NoDefaultCurrentDirectoryInExePath stops cmd searching here.
      spawnSync('cmd.exe', ['/d', '/c', '.\\embedded-mcp.cmd', '--version'], {
        cwd: path.dirname(link),
        encoding: 'utf8',
        windowsHide: true,
      })
    : spawnSync(link, ['--version'], { cwd, encoding: 'utf8' });
  if (result.status !== 0) fail(`The bin link failed: ${result.stderr || result.error}`);
  return result.stdout.trim();
}

async function verify(project, elsewhere) {
  const installed = path.join(project, 'node_modules');
  const entry = path.join(installed, 'embedded-mcp', 'bin', 'embedded-mcp.js');

  // Proves the SDK and zod are really inside the bundle and not just left over.
  for (const name of ['zod', '@modelcontextprotocol']) {
    if (fs.existsSync(path.join(installed, name))) fail(`${name} was installed as a dependency`);
  }
  if (!fs.existsSync(path.join(installed, 'serialport'))) {
    fail('The optional serialport dependency was not installed.');
  }

  const version = runVersion(entry, elsewhere);
  if (version !== pkg.version) fail(`--version printed ${version}, expected ${pkg.version}`);
  if (runBinLink(project, elsewhere) !== pkg.version) fail('The bin link printed a wrong version.');

  const doctor = runDoctor(entry, elsewhere);
  if (doctor.server?.version !== pkg.version) fail('--doctor reported the wrong version.');
  log(`doctor ran from an empty directory, ${doctor.reports?.length ?? 0} toolchain reports`);

  const ports = verifySerialBinding(project);
  log(`native serial binding loaded on ${process.platform}-${process.arch}, ${ports} ports`);

  const { serverInfo, toolCount } = await mcpHandshake(entry, elsewhere);
  if (toolCount === 0) fail('The server advertised no tools.');
  log(`MCP handshake ok: ${serverInfo?.name} ${serverInfo?.version}, ${toolCount} tools`);
}

async function main() {
  const flag = process.argv.indexOf('--tarball');
  const given = flag === -1 ? undefined : process.argv.slice(flag + 1);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'embedded-mcp-smoke-'));
  const project = path.join(work, 'project');
  const elsewhere = path.join(work, 'elsewhere');
  fs.mkdirSync(project);
  fs.mkdirSync(elsewhere);

  try {
    const tarball = given ? checkTarball(findTarball(given)) : pack(work);
    fs.writeFileSync(
      path.join(project, 'package.json'),
      JSON.stringify({ name: 'smoke', version: '0.0.0', private: true }),
    );
    npm(['install', tarball, '--no-audit', '--no-fund', '--loglevel=error'], { cwd: project });
    await verify(project, elsewhere);
    log('tarball smoke test passed');
  } finally {
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 3 });
  }
}

await main();
