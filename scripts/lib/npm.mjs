/**
 * Runs npm from a script without a shell.
 *
 * On Windows `npm` is a .cmd file, which Node refuses to spawn directly, and
 * going through a shell would mean quoting paths that contain spaces. Running
 * npm's own JavaScript entry point with this Node avoids both.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

function npmEntry(file) {
  const fromLifecycle = process.env.npm_execpath;
  const candidates = [
    fromLifecycle?.endsWith(`${file === 'npm-cli.js' ? 'npm-cli' : 'npx-cli'}.js`)
      ? fromLifecycle
      : undefined,
    path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', file),
    path.join(path.dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', file),
  ];
  const entry = candidates.find((candidate) => candidate && fs.existsSync(candidate));
  if (!entry) throw new Error(`Cannot find ${file} next to ${process.execPath}.`);
  return entry;
}

function run(entry, args, options) {
  const result = spawnSync(process.execPath, [entry, ...args], {
    encoding: 'utf8',
    maxBuffer: 2 ** 28,
    windowsHide: true,
    ...options,
  });
  if (result.status !== 0) {
    throw new Error(
      `npm ${args.join(' ')} failed with ${result.status}\n${result.stdout}\n${result.stderr}`,
    );
  }
  return result.stdout;
}

export const npm = (args, options) => run(npmEntry('npm-cli.js'), args, options);
export const npx = (args, options) => run(npmEntry('npx-cli.js'), args, options);
