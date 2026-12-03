/**
 * Decides which tarball to check and whether its contents may ship.
 *
 * The smoke test starts as soon as it is loaded and goes on to install the package
 * and run it, so nothing inside it can be tested alone, and a rule that quietly
 * stopped matching would wave a bad tarball through. Here, importing does nothing
 * and npm's output arrives as text, so the rules can be proved with no install, no
 * build and no server.
 */

import fs from 'node:fs';
import path from 'node:path';

// Nothing here belongs on a user's machine. Source maps are excluded because
// they embed the whole source tree and double the download.
export const FORBIDDEN = [
  /^src\//,
  /^test\//,
  /^scripts\//,
  /^\.claude\//,
  /^\.github\//,
  /\.map$/,
  /\.env/,
];
export const REQUIRED = [
  'bin/embedded-mcp.js',
  'dist/index.js',
  'dist/THIRD-PARTY-NOTICES.md',
  'package.json',
  'README.md',
  'LICENSE',
];

function fail(message) {
  throw new Error(message);
}

/** Reads what `npm pack --json` printed, for one package. */
export function parsePackOutput(out) {
  // The build's own output comes first, and its colour codes contain brackets.
  const start = out.search(/^\[\r?$/m);
  if (start === -1) fail('npm pack --json produced no JSON array.');
  const [info] = JSON.parse(out.slice(start));
  return info;
}

/** Returns the listing unchanged, or throws naming what must not ship or is absent. */
export function checkListing(info) {
  const names = info.files.map((file) => file.path);
  const forbidden = names.filter((name) => FORBIDDEN.some((rule) => rule.test(name)));
  if (forbidden.length > 0) fail(`The tarball ships ${forbidden.join(', ')}`);
  const missing = REQUIRED.filter((name) => !names.includes(name));
  if (missing.length > 0) fail(`The tarball is missing ${missing.join(', ')}`);
  return info;
}

/**
 * bash expands `embedded-mcp-*.tgz` and Windows shells do not, so the pattern can
 * arrive as it was written or as several names. Taking the first of several would
 * quietly test a leftover from an earlier run instead of the release.
 *
 * `host` lets a test give it `path.win32`, so Windows paths are proved on any OS.
 */
export function findTarball(args, host = { fs, path }) {
  const found = args.flatMap((arg) => {
    if (!arg.includes('*')) return host.fs.existsSync(arg) ? [host.path.resolve(arg)] : [];
    const folder = host.path.resolve(host.path.dirname(arg));
    const parts = host.path.basename(arg).split('*');
    const pattern = parts.map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
    const matches = host.fs
      .readdirSync(folder)
      .filter((name) => new RegExp(`^${pattern}$`).test(name));
    return matches.map((name) => host.path.join(folder, name));
  });
  if (found.length !== 1) {
    fail(`--tarball needs exactly one file, but [${args.join(', ')}] gave ${found.length}.`);
  }
  return found[0];
}
