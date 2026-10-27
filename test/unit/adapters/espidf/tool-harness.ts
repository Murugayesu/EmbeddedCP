/**
 * The shared world for the esp_* tool tests: a real project and build on disk,
 * stub executables the locator accepts through configuration overrides, and a
 * harness whose install lives in memory under host-style paths.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { buildOsInfo } from '../../../../src/core/os/platform.js';
import { FakeProcessRunner } from '../../../helpers/fake-runner.js';
import type { Harness, HarnessOptions, InstallLayout } from './helpers.js';
import {
  createHarness,
  esptoolFixture,
  fakeEnumerator,
  hostEimLayout,
  MemoryFs,
  makeBuild,
  makeProject,
  makeStub,
  recordingPorts,
  tempDir,
} from './helpers.js';

export interface ToolWorld {
  root: string;
  stubs: string;
  python: string;
  esptool: string;
  project: string;
  build: string;
}

export async function createWorld(prefix: string): Promise<ToolWorld> {
  const root = await tempDir(`${prefix}root-`);
  const stubs = await tempDir(`${prefix}stubs-`);
  const project = await makeProject(root);
  return {
    root,
    stubs,
    python: await makeStub(stubs, 'python.exe'),
    esptool: await makeStub(stubs, 'esptool.exe'),
    project,
    build: await makeBuild(project),
  };
}

export async function destroyWorld(world: ToolWorld): Promise<void> {
  await fs.rm(world.root, { recursive: true, force: true });
  await fs.rm(world.stubs, { recursive: true, force: true });
}

export type SetupOptions = {
  esptoolVersion?: '4.12.0' | '5.0.0';
  runner?: FakeProcessRunner;
  env?: NodeJS.ProcessEnv;
} & Partial<Omit<HarnessOptions, 'runner'>>;

export type ToolHarness = Harness & {
  layout: InstallLayout;
  files: MemoryFs;
  ports: ReturnType<typeof recordingPorts>;
};

const hostOs = () =>
  buildOsInfo(
    process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux',
  );

/**
 * One ESP board on a CP2102 at COM7 unless the test says otherwise, and the
 * version probes answered, so each test scripts only what it asserts on.
 */
export function setupTools(world: ToolWorld, options: SetupOptions = {}): ToolHarness {
  const files = new MemoryFs();
  const layout = hostEimLayout(files, hostOs(), path.join(world.stubs, 'fake-install'));
  const version = options.esptoolVersion ?? '5.0.0';
  const runner = (options.runner ?? new FakeProcessRunner())
    .on(world.python, ['--version'])
    .reply({ stdout: 'Python 3.11.15\n' })
    .on(world.esptool, ['version'])
    .reply({ stdout: esptoolFixture(version, 'version.stdout.txt') });
  const ports = recordingPorts();
  const h = createHarness({
    files,
    runner,
    pythonPath: world.python,
    esptoolPath: world.esptool,
    projectRoots: [world.root],
    env: { IDF_TOOLS_PATH: layout.toolsPath, ...(options.env ?? {}) },
    ports,
    enumerator:
      options.enumerator ?? fakeEnumerator([{ path: 'COM7', vendorId: '10c4', productId: 'ea60' }]),
    ...(options.config ? { config: options.config } : {}),
  });
  return { ...h, layout, files, ports };
}

/** The argv idf.py receives for an action on the world's project. */
export function idfArgsFor(world: ToolWorld, layout: InstallLayout, ...rest: string[]): string[] {
  return [
    path.join(layout.idfPath, 'tools', 'idf.py'),
    '-C',
    world.project,
    '-B',
    world.build,
    ...rest,
  ];
}
