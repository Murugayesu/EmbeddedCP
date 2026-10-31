#!/usr/bin/env node
/**
 * Builds the one-click MCPB bundle for desktop MCP hosts.
 *
 * Unlike an npm install, nothing resolves dependencies on the user's machine,
 * so a single file has to carry every platform's native serial binding. That
 * works because `@serialport/bindings-cpp` publishes all of its N-API prebuilds
 * inside one package: installing on any host fetches all of them, so the bundle
 * built on one OS runs on the others. The script refuses to finish if a platform
 * is missing rather than ship a bundle that fails on someone else's machine.
 *
 *   node scripts/build-mcpb.mjs                build, bundle, verify
 *   node scripts/build-mcpb.mjs --skip-build   reuse the existing dist/
 *
 * Output: dist-mcpb/embedded-mcp-<version>.mcpb, and dist-mcpb/SHA256SUMS beside it
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { npm } from './lib/npm.mjs';
import { mcpHandshake, runDoctor, runVersion, verifySerialBinding } from './lib/verify-install.mjs';

const MCPB_PACKAGE = ['@anthropic-ai', 'mcpb'];
const CHECKSUMS = 'SHA256SUMS';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'dist-mcpb');
const stage = path.join(outDir, 'stage');
const PREBUILDS = 'node_modules/@serialport/bindings-cpp/prebuilds';

// The desktop platforms the bundle promises in manifest.json.
const REQUIRED_PREBUILDS = [
  'darwin-x64+arm64',
  'linux-arm64',
  'linux-x64',
  'win32-arm64',
  'win32-x64',
];

const log = (text) => process.stdout.write(`${text}\n`);

function fail(message) {
  throw new Error(message);
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/**
 * The file a package's "bin" field points at. A package with one command may
 * write it as a plain string, which is what this one ships, even though npm's
 * registry and lockfile show the same field as an object.
 */
export function binTarget(bin, command) {
  const target = typeof bin === 'string' ? bin : bin?.[command];
  if (!target) fail(`The package declares no "${command}" command.`);
  return target;
}

/**
 * Runs the CLI from node_modules, so this tool, which writes what users install,
 * is the version and dependency tree the lockfile pinned. npx would download
 * whatever it was missing. The entry point is read from the package because
 * `.bin/mcpb` is a .cmd on Windows, and scripts/lib/npm.mjs explains why those are
 * avoided. The path is built by hand because the package's "exports" stops
 * `require.resolve` from reaching its package.json.
 */
function mcpb(args) {
  const installed = path.join(root, 'node_modules', ...MCPB_PACKAGE);
  const manifest = path.join(installed, 'package.json');
  if (!fs.existsSync(manifest)) fail(`${MCPB_PACKAGE.join('/')} is missing: run npm ci.`);
  const entry = path.join(installed, binTarget(readJson(manifest).bin, 'mcpb'));
  const result = spawnSync(process.execPath, [entry, ...args], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 2 ** 28,
    windowsHide: true,
  });
  if (result.status !== 0) {
    fail(
      `mcpb ${args.join(' ')} failed with ${result.status}\n${result.stdout}\n` +
        `${result.stderr || result.error}`,
    );
  }
}

/**
 * The file `sha256sum -c` reads. The name carries no folder, so the check works
 * wherever the two files were downloaded to.
 */
export function checksumLine(sha256, file) {
  return `${sha256}  ${path.basename(file)}\n`;
}

/**
 * Keeps the bundle at dist/index.js rather than the conventional server/. The
 * entry point only starts itself when its path ends in dist/index.js, so anywhere
 * else it would load, do nothing and exit 0 inside the user's host.
 */
function copyServer() {
  const dist = path.join(root, 'dist');
  if (!fs.existsSync(path.join(dist, 'index.js'))) fail('dist/index.js is missing: build first.');
  fs.mkdirSync(path.join(stage, 'dist'), { recursive: true });
  for (const file of fs.readdirSync(dist)) {
    if (!file.endsWith('.map')) {
      fs.copyFileSync(path.join(dist, file), path.join(stage, 'dist', file));
    }
  }
  for (const file of ['LICENSE', 'README.md']) {
    fs.copyFileSync(path.join(root, file), path.join(stage, file));
  }
  fs.copyFileSync(
    path.join(root, 'packaging', 'mcpb', 'manifest.json'),
    path.join(stage, 'manifest.json'),
  );
}

/** Installs from the lockfile, so the bundle holds exactly what was tested. */
function installRuntimeDependencies(pkg) {
  for (const file of ['package.json', 'package-lock.json', '.npmrc']) {
    fs.copyFileSync(path.join(root, file), path.join(stage, file));
  }
  // --ignore-scripts because the bindings' install script only looks for a
  // prebuild for this host, and the prebuilds are already in the package.
  npm(['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error'], {
    cwd: stage,
  });

  fs.rmSync(path.join(stage, 'package-lock.json'));
  fs.rmSync(path.join(stage, '.npmrc'));
  fs.rmSync(path.join(stage, 'node_modules', '.bin'), { recursive: true, force: true });
  fs.rmSync(path.join(stage, 'node_modules', '.package-lock.json'), { force: true });

  // The server reads its version from here. "type" must survive or Node parses
  // the ESM bundle as CommonJS and every launch fails at the first import.
  fs.writeFileSync(
    path.join(stage, 'package.json'),
    `${JSON.stringify(
      {
        name: pkg.name,
        version: pkg.version,
        description: pkg.description,
        license: pkg.license,
        type: pkg.type,
      },
      null,
      2,
    )}\n`,
  );
}

function pruneAndCheckPrebuilds() {
  const prebuilds = path.join(stage, ...PREBUILDS.split('/'));
  const found = fs.readdirSync(prebuilds);
  // No desktop MCP host runs on Android, so these are only weight.
  for (const entry of found.filter((name) => name.startsWith('android-'))) {
    fs.rmSync(path.join(prebuilds, entry), { recursive: true });
  }
  const missing = REQUIRED_PREBUILDS.filter((name) => !found.includes(name));
  if (missing.length > 0) fail(`The bundle would lack serial prebuilds for ${missing.join(', ')}`);
  return fs.readdirSync(prebuilds);
}

async function verifyBundle(bundle, expectedVersion) {
  const unpacked = fs.mkdtempSync(path.join(os.tmpdir(), 'embedded-mcp-mcpb-'));
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'embedded-mcp-mcpb-cwd-'));
  try {
    mcpb(['unpack', bundle, unpacked]);
    const entry = path.join(unpacked, 'dist', 'index.js');
    const version = runVersion(entry, elsewhere);
    if (version !== expectedVersion) {
      fail(`The bundled server printed "${version}", expected ${expectedVersion}.`);
    }
    const doctor = runDoctor(entry, elsewhere);
    const ports = verifySerialBinding(unpacked);
    const { toolCount } = await mcpHandshake(entry, elsewhere);
    if (toolCount === 0) fail('The bundled server advertised no tools.');
    log(
      `verified from the packed bundle: version ${version}, ` +
        `${doctor.reports?.length ?? 0} doctor reports, serial binding loaded ` +
        `(${ports} ports), ${toolCount} tools over MCP`,
    );
  } finally {
    fs.rmSync(unpacked, { recursive: true, force: true, maxRetries: 3 });
    fs.rmSync(elsewhere, { recursive: true, force: true, maxRetries: 3 });
  }
}

async function main() {
  const pkg = readJson(path.join(root, 'package.json'));
  const manifest = readJson(path.join(root, 'packaging', 'mcpb', 'manifest.json'));
  if (manifest.version !== pkg.version) {
    fail(`manifest.json says ${manifest.version}, package.json says ${pkg.version}.`);
  }

  if (!process.argv.includes('--skip-build')) npm(['run', 'build'], { cwd: root });

  fs.rmSync(outDir, { recursive: true, force: true, maxRetries: 3 });
  fs.mkdirSync(stage, { recursive: true });
  copyServer();
  installRuntimeDependencies(pkg);
  const prebuilds = pruneAndCheckPrebuilds();

  mcpb(['validate', path.join(stage, 'manifest.json')]);
  const bundle = path.join(outDir, `${pkg.name}-${pkg.version}.mcpb`);
  mcpb(['pack', stage, bundle]);
  fs.rmSync(stage, { recursive: true, force: true, maxRetries: 3 });

  const bytes = fs.readFileSync(bundle);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  log(`built ${path.relative(root, bundle)}: ${bytes.length} bytes`);
  log(`sha256 ${sha256}`);
  log(`serial prebuilds: ${prebuilds.join(', ')}`);
  await verifyBundle(bundle, pkg.version);
  // Last, so a checksum beside a bundle means that bundle passed everything above.
  fs.writeFileSync(path.join(outDir, CHECKSUMS), checksumLine(sha256, bundle));
  log(`wrote ${path.relative(root, path.join(outDir, CHECKSUMS))}`);
}

// The packaging tests import this file, and importing must not start a build. This
// compares real paths because Node's module URL is one: through a symlinked checkout
// a plain comparison would fail and the script would exit 0 having built nothing.
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
