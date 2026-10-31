/**
 * Where discovery looks, tested per platform by injecting an OsInfo. Install
 * locations are `[R]`, from probe.rs/docs/getting-started/installation.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { discoverProbe, probeDoctor } from '../../../../src/adapters/probe/doctor.js';
import { probeAdapter } from '../../../../src/adapters/probe/index.js';
import { openocdScripts, PROBE_RS } from '../../../../src/adapters/probe/specs.js';
import { buildOsInfo } from '../../../../src/core/os/platform.js';
import { OPENOCD } from '../../../../src/core/toolchain/candidates.js';
import { baseRunner, createHarness, HOST, probeRsFixture, stubBinary, tempDir } from './helpers.js';

describe('where probe-rs is looked for', () => {
  it('reads the override and config key the server already defines', () => {
    expect(PROBE_RS.id).toBe('probe-rs');
    expect(PROBE_RS.overrideEnv).toBe('PROBE_RS_PATH');
    expect(probeAdapter.toolSpecs).toEqual([PROBE_RS, OPENOCD]);
  });

  it('looks in the Cargo bin directory on Windows', () => {
    const os = buildOsInfo('win32', { homeDir: 'C:\\Users\\alice' });
    expect(PROBE_RS.candidates(os)[0]).toBe('C:\\Users\\alice\\.cargo\\bin\\probe-rs.exe');
  });

  it('honours CARGO_HOME first', () => {
    const os = buildOsInfo('linux', { homeDir: '/home/alice', env: { CARGO_HOME: '/opt/cargo' } });
    expect(PROBE_RS.candidates(os).slice(0, 2)).toEqual([
      '/opt/cargo/bin/probe-rs',
      '/home/alice/.cargo/bin/probe-rs',
    ]);
  });

  it('covers Cargo and both Homebrew prefixes on macOS', () => {
    const found = PROBE_RS.candidates(buildOsInfo('darwin', { homeDir: '/Users/alice' }));
    expect(found).toContain('/Users/alice/.cargo/bin/probe-rs');
    expect(found).toContain('/opt/homebrew/bin/probe-rs');
    expect(found).toContain('/usr/local/bin/probe-rs');
  });

  it('covers Cargo, Linuxbrew and distribution packages on Linux', () => {
    const found = PROBE_RS.candidates(buildOsInfo('linux', { homeDir: '/home/alice' }));
    expect(found).toContain('/home/alice/.cargo/bin/probe-rs');
    expect(found).toContain('/home/linuxbrew/.linuxbrew/bin/probe-rs');
    expect(found).toContain('/usr/bin/probe-rs');
  });
});

describe('where OpenOCD keeps its scripts', () => {
  let root: string;
  const host = buildOsInfo(HOST);

  beforeAll(async () => {
    root = await tempDir('embedded-mcp-probe-specs-');
  });

  afterAll(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('finds the sibling plugin of ST build, which needs -s', async () => {
    const plugins = path.join(root, 'st', 'plugins');
    const bin = path.join(
      plugins,
      'com.st.stm32cube.ide.mcu.externaltools.openocd.win32_2.4.200.1',
      'tools',
      'bin',
    );
    const scripts = path.join(
      plugins,
      'com.st.stm32cube.ide.mcu.debug.openocd_2.3.100.1',
      'resources',
      'openocd',
      'st_scripts',
    );
    await fs.mkdir(bin, { recursive: true });
    await fs.mkdir(scripts, { recursive: true });
    expect(await openocdScripts(path.join(bin, 'openocd.exe'), host)).toEqual({
      dir: scripts,
      stFork: true,
    });
  });

  it('finds share/openocd/scripts beside a normal build', async () => {
    const scripts = path.join(root, 'esp', 'share', 'openocd', 'scripts');
    await fs.mkdir(scripts, { recursive: true });
    expect(await openocdScripts(path.join(root, 'esp', 'bin', 'openocd'), host)).toEqual({
      dir: scripts,
      stFork: false,
    });
  });

  it('finds the xPack layout', async () => {
    const scripts = path.join(root, 'xpack', 'openocd', 'scripts');
    await fs.mkdir(scripts, { recursive: true });
    const found = await openocdScripts(path.join(root, 'xpack', 'bin', 'openocd'), host);
    expect(found.dir).toBe(scripts);
  });

  it('copes with a build whose scripts cannot be found', async () => {
    expect(await openocdScripts(path.join(root, 'none', 'bin', 'openocd'), host)).toEqual({
      stFork: false,
    });
  });
});

describe('discovery and the doctor', () => {
  let root: string;
  let probeRs: string;

  beforeAll(async () => {
    root = await tempDir('embedded-mcp-probe-doctor-');
    probeRs = await stubBinary(root, 'probe-rs');
  });

  afterAll(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('never throws with nothing installed', async () => {
    const h = createHarness();
    const report = await discoverProbe(h.ctx);
    expect(report.adapter).toBe('probe');
    expect(report.missing).toEqual(['probe-rs', 'openocd']);
    const doctor = await probeDoctor(h.ctx);
    expect(doctor.status).toBe('unusable');
    expect(doctor.checks.find((c) => c.id === 'probe-rs')?.remediation?.join(' ')).toContain(
      'PROBE_RS_PATH',
    );
  });

  it('counts no probe attached as a warning, not a failure', async () => {
    const h = createHarness({
      probeRsPath: probeRs,
      projectRoots: [root],
      runner: baseRunner(probeRsFixture('list-none.synthetic.txt')),
    });
    const doctor = await probeDoctor(h.ctx);
    expect(doctor.checks.find((c) => c.id === 'probe-attached')?.status).toBe('warn');
    expect(doctor.checks.find((c) => c.id === 'probe-rs')?.status).toBe('ok');
  });
});
