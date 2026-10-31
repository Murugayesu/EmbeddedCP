/**
 * A missing toolchain is a report with per-OS steps, never a crash, and the two
 * setup problems that only surface much later are named up front.
 */

import fs from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { platformioAdapter } from '../../../../src/adapters/platformio/index.js';
import { pioNotFound } from '../../../../src/adapters/platformio/runtime.js';
import type { PlatformId } from '../../../../src/core/os/platform.js';
import { buildOsInfo } from '../../../../src/core/os/platform.js';
import { FakeProcessRunner } from '../../../helpers/fake-runner.js';
import { baseRunner, createHarness, fixture, stubPio, tempDir } from './helpers.js';

let root: string;
let pioPath: string;

beforeAll(async () => {
  root = await tempDir('embedded-mcp-pio-doctor-');
  pioPath = await stubPio(root);
});

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

function steps(platform: PlatformId): string {
  return (pioNotFound(buildOsInfo(platform)).remediation ?? []).join('\n');
}

describe('install guidance', () => {
  it('gives steps for each operating system', () => {
    expect(steps('win32')).toContain('pipx install platformio');
    expect(steps('darwin')).toContain('brew install platformio');
    expect(steps('linux')).toContain('pipx install platformio');
    for (const platform of ['win32', 'darwin', 'linux'] as const) {
      expect(steps(platform)).toContain('VS Code');
      expect(steps(platform)).toContain('PIO_PATH');
    }
  });

  it("names PlatformIO's udev rules only on Linux", () => {
    expect(steps('linux')).toContain('99-platformio-udev.rules');
    expect(steps('win32')).not.toContain('udev');
    expect(steps('darwin')).not.toContain('udev');
  });
});

describe('doctor and discovery', () => {
  it('reports a missing PlatformIO as a failed check, without throwing', async () => {
    const h = createHarness({ runner: new FakeProcessRunner() });

    const report = await platformioAdapter.doctor(h.ctx);
    expect(report.status).toBe('unusable');
    expect(report.checks[0]?.id).toBe('pio-core');
    expect(report.checks[0]?.remediation?.length).toBeGreaterThan(0);

    const discovery = await platformioAdapter.discover(h.ctx);
    expect(discovery.missing).toEqual(['pio']);
  });

  it('fails when no project directory is configured', async () => {
    const h = createHarness({ pioPath, runner: baseRunner() });
    const report = await platformioAdapter.doctor(h.ctx);
    expect(report.checks.find((c) => c.id === 'pio-roots')?.status).toBe('fail');
  });

  it('warns about a long Core directory before a download fails on it', async () => {
    const longDir = `C:\\${'x'.repeat(70)}\\core`;
    const info = fixture('system-info.stdout.json').replace(
      /"core_dir": \{"title": "[^"]*", "value": "[^"]*"\}/,
      `"core_dir": {"title": "t", "value": ${JSON.stringify(longDir)}}`,
    );
    const runner = baseRunner().on('pio', ['system', 'info']).reply({ stdout: info });
    const h = createHarness({
      pioPath: await stubPio(root, 'win32'),
      projectRoots: [root],
      runner,
      platform: 'win32',
    });

    const report = await platformioAdapter.doctor(h.ctx);
    const core = report.checks.find((c) => c.id === 'pio-core-dir');
    expect(core?.status).toBe('warn');
    expect(core?.remediation?.join(' ')).toContain('PLATFORMIO_CORE_DIR');
  });

  it('accepts a normal Core directory', async () => {
    const runner = baseRunner()
      .on('pio', ['system', 'info'])
      .reply({ stdout: fixture('system-info.stdout.json') });
    const h = createHarness({
      pioPath: await stubPio(root, 'win32'),
      projectRoots: [root],
      runner,
      platform: 'win32',
    });
    const report = await platformioAdapter.doctor(h.ctx);
    expect(report.checks.find((c) => c.id === 'pio-core-dir')?.status).toBe('ok');
  });
});
