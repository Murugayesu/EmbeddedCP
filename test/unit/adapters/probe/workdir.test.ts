/**
 * Where OpenOCD runs. It opens a relative config from its working directory first, so
 * that directory decides what Tcl it runs. [R] from `find_file` in OpenOCD's sources.
 * Every subprocess is a fake: this pins what the adapter asks for, and no OpenOCD runs.
 */

import { existsSync, readdirSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FakeProcessRunner } from '../../../helpers/fake-runner.js';
import { normalElf } from '../../core/firmware/builders.js';
import type { Harness } from './helpers.js';
import {
  baseRunner,
  call,
  createHarness,
  espOpenocdFixture,
  openocdInstall,
  STLINK_SN,
  stubBinary,
  tempDir,
} from './helpers.js';

let root: string;
let firmware: string;
let installed: string;
let scriptsDir: string;
let bare: string;

beforeAll(async () => {
  root = await tempDir('embedded-mcp-probe-workdir-');
  firmware = path.join(root, 'project', 'app.elf');
  await fs.mkdir(path.dirname(firmware), { recursive: true });
  await fs.writeFile(firmware, normalElf());
  installed = await openocdInstall(path.join(root, 'ocd'), ['target/stm32f4x.cfg']);
  scriptsDir = path.join(root, 'ocd', 'share', 'openocd', 'scripts');
  // A binary with no scripts beside it, as a custom build's install can be.
  await fs.mkdir(path.join(root, 'bare', 'bin'), { recursive: true });
  bare = await stubBinary(path.join(root, 'bare', 'bin'), 'openocd');
});

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

function flash(h: Harness) {
  return call(h, 'probe_flash', {
    file: firmware,
    chip: 'STM32F407VGTx',
    openocdInterface: 'stlink',
    probe: STLINK_SN,
    reset: false,
  });
}

function programCall(h: Harness) {
  const found = h.runner.calls.find((c) => c.args.at(-1)?.startsWith('program '));
  if (!found) throw new Error('OpenOCD was not run');
  return found;
}

describe('where OpenOCD runs', () => {
  it('runs in its scripts directory, never the directory the server started in', async () => {
    const h = createHarness({ openocdPath: installed, projectRoots: [root] });
    await flash(h);
    expect(programCall(h).options.cwd).toBe(scriptsDir);
    expect(programCall(h).options.cwd).not.toBe(process.cwd());
  });

  it('passes the scripts directory with -s, which its --help documents', async () => {
    expect(espOpenocdFixture('help.stderr.txt')).toContain('--search     | -s');
    const h = createHarness({ openocdPath: installed, projectRoots: [root] });
    await flash(h);
    expect(programCall(h).args.slice(0, 2)).toEqual(['-s', scriptsDir]);
  });

  it('keeps the firmware path absolute, so moving the directory cannot break it', async () => {
    const h = createHarness({ openocdPath: installed, projectRoots: [root] });
    await flash(h);
    const quoted = /^program \{(.+?)\}/.exec(programCall(h).args.at(-1) ?? '')?.[1];
    const expected = await fs.realpath(firmware);
    expect(quoted).toBe(expected.replaceAll('\\', '/'));
    expect(path.isAbsolute(quoted ?? '')).toBe(true);
  });

  it('uses a new empty directory in temp when the scripts cannot be found', async () => {
    let seen: { cwd: string; held: string[] } | undefined;
    const runner = baseRunner();
    const run = runner.run.bind(runner);
    runner.run = async (cmd, args, options) => {
      if (args.at(-1)?.startsWith('program ') && options?.cwd) {
        seen = { cwd: options.cwd, held: readdirSync(options.cwd) };
      }
      return run(cmd, args, options);
    };
    const h = createHarness({ openocdPath: bare, projectRoots: [root], runner });
    await flash(h);
    if (!seen) throw new Error('OpenOCD was not run in a directory of its own');
    expect(path.dirname(seen.cwd)).toBe(os.tmpdir());
    expect(path.basename(seen.cwd)).toMatch(/^embedded-mcp-openocd-/);
    expect(seen.held).toEqual([]);
    expect(existsSync(seen.cwd)).toBe(false);
    expect(programCall(h).args).not.toContain('-s');
  });

  it('removes that directory when OpenOCD fails too', async () => {
    const runner: FakeProcessRunner = baseRunner().on('openocd', ['-f']).reply({ code: 1 });
    const h = createHarness({ openocdPath: bare, projectRoots: [root], runner });
    const { envelope } = await flash(h);
    expect(envelope.ok).toBe(false);
    expect(existsSync(programCall(h).options.cwd ?? '')).toBe(false);
  });

  it('leaves probe-rs where it was, since it reads no config from there', async () => {
    const probeRs = await stubBinary(root, 'probe-rs');
    const h = createHarness({ probeRsPath: probeRs, projectRoots: [root] });
    await call(h, 'probe_list');
    expect(h.runner.calls.find((c) => c.args[0] === 'list')?.options.cwd).toBeUndefined();
  });
});
