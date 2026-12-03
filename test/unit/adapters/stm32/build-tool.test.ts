/**
 * stm32_build through the registrar, with the headless builder's real output
 * replayed. What matters most is the workspace handling: the project is
 * imported into a private workspace once, and only built after that, because
 * STM32CubeIDE 1.19.0 refuses (exit 1, nothing built) to import it twice.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runtimeFor } from '../../../../src/adapters/stm32/runtime.js';
import { workspaceFor } from '../../../../src/adapters/stm32/tools/build.js';
import type { HarnessOptions } from './helpers.js';
import { baseRunner, call, createHarness, ideFixture, stubBinary, tempDir } from './helpers.js';

let root: string;
let idePath: string;
let cacheDir: string;
let projectDir: string;

const CPROJECT = `<cproject>
<configuration artifactExtension="elf" artifactName="\${ProjName}" id="d" name="Debug" parent="p">
<configuration artifactExtension="elf" artifactName="\${ProjName}" id="r" name="Release" parent="p">
</cproject>`;

beforeAll(async () => {
  root = await tempDir('embedded-mcp-stm32-build-');
  cacheDir = await tempDir('embedded-mcp-stm32-cache-');
  idePath = await stubBinary(root, 'stm32cubeidec');
  projectDir = path.join(root, 'GPIO_IOToggle');
  await fs.mkdir(path.join(projectDir, 'Debug'), { recursive: true });
  await fs.writeFile(
    path.join(projectDir, '.project'),
    '<projectDescription>\n\t<name>GPIO_IOToggle</name>\n</projectDescription>',
  );
  await fs.writeFile(path.join(projectDir, '.cproject'), CPROJECT);
  await fs.writeFile(path.join(projectDir, 'Debug', 'GPIO_IOToggle.elf'), 'ELF');
});

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
  await fs.rm(cacheDir, { recursive: true, force: true });
});

function harness(
  reply: { code?: number; stdout?: string; stderr?: string },
  extra: HarnessOptions = {},
) {
  const runner = baseRunner().on('stm32cubeidec').reply(reply);
  return createHarness({ idePath, cacheDir, projectRoots: [root], runner, ...extra });
}

function buildArgs(h: ReturnType<typeof harness>): string[][] {
  return h.runner.calls
    .filter((c) => c.command.includes('stm32cubeidec') && !c.args.includes('@none'))
    .map((c) => c.args);
}

describe('stm32_build', () => {
  it('imports into a private workspace on the first build and reports size and the .elf', async () => {
    const h = harness({ stdout: ideFixture('build-ok-first-import.stdout.txt') });
    const { envelope, summary } = await call(h, 'stm32_build', { project: projectDir });
    expect(envelope.ok).toBe(true);
    expect(envelope.data).toMatchObject({
      success: true,
      projectName: 'GPIO_IOToggle',
      configuration: 'Debug',
      errors: 0,
      size: { flashBytes: 5860, ramBytes: 1600 },
      artifacts: [path.join(projectDir, 'Debug', 'GPIO_IOToggle.elf')],
    });
    const [argv] = buildArgs(h);
    expect(argv?.slice(-4)).toEqual(['-import', projectDir, '-build', 'GPIO_IOToggle/Debug']);
    const workspace = argv?.[argv.indexOf('-data') + 1] ?? '';
    expect(workspace.startsWith(path.join(cacheDir, 'stm32cubeide-workspaces'))).toBe(true);
    expect(summary).toContain('Flash it with stm32_flash');
  });

  it('builds without re-importing once the workspace holds the project', async () => {
    const first = harness({ stdout: '' });
    await call(first, 'stm32_build', { project: projectDir });
    const workspace = buildArgs(first)[0]?.[(buildArgs(first)[0]?.indexOf('-data') ?? 0) + 1] ?? '';
    await fs.mkdir(
      path.join(
        workspace,
        '.metadata',
        '.plugins',
        'org.eclipse.core.resources',
        '.projects',
        'GPIO_IOToggle',
      ),
      { recursive: true },
    );

    const h = harness({ stdout: ideFixture('build-ok-first-import.stdout.txt') });
    await call(h, 'stm32_build', { project: projectDir, configuration: 'Release', clean: true });
    const [argv] = buildArgs(h);
    expect(argv).not.toContain('-import');
    expect(argv?.slice(-2)).toEqual(['-cleanBuild', 'GPIO_IOToggle/Release']);
  });

  it('returns a failed build as data with located diagnostics, not as an error', async () => {
    const h = harness({
      code: 1,
      stdout: ideFixture('build-compile-error.stdout.txt'),
      stderr: ideFixture('build-compile-error.stderr.txt'),
    });
    const { envelope, summary } = await call(h, 'stm32_build', { project: projectDir });
    expect(envelope.ok).toBe(true);
    expect(envelope.data).toMatchObject({ success: false, errors: 1, warnings: 1, artifacts: [] });
    const [first] = (envelope.data?.diagnostics ?? []) as Array<Record<string, unknown>>;
    expect(first).toMatchObject({ severity: 'error', line: 49, column: 19 });
    expect(summary).toContain("'undeclared_symbol' undeclared");
  });

  it('treats the builder skipping an unknown project as a failure despite exit 0', async () => {
    const h = harness({ code: 0, stderr: ideFixture('build-no-project.stderr.txt') });
    const { envelope } = await call(h, 'stm32_build', { project: projectDir });
    expect(envelope.error?.code).toBe('BUILD_FAILED');
  });

  it('refuses a configuration the project does not have, before starting the IDE', async () => {
    const h = harness({ stdout: '' });
    const { envelope } = await call(h, 'stm32_build', {
      project: projectDir,
      configuration: 'Fast',
    });
    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
    expect(envelope.error?.remediation?.[0]).toContain('Debug, Release');
    expect(buildArgs(h)).toEqual([]);
  });

  it('says how to get STM32CubeIDE when it is not installed', async () => {
    const h = createHarness({ cacheDir, projectRoots: [root] });
    const { envelope } = await call(h, 'stm32_build', { project: projectDir });
    expect(envelope.error?.code).toBe('TOOLCHAIN_NOT_FOUND');
    expect(envelope.error?.remediation?.join(' ')).toContain('stm32_flash');
  });

  it('keeps the workspace in the per-user cache when the server passes no cache directory', () => {
    const h = harness({ stdout: '' }, { cacheDir: '' });
    const workspace = workspaceFor({ ctx: h.ctx, runtime: runtimeFor(h.ctx) }, projectDir);
    expect(h.ctx.os.path.isAbsolute(workspace)).toBe(true);
    expect(workspace).toContain('embedded-mcp');
  });

  it('refuses a project outside the configured roots', async () => {
    const h = harness({ stdout: '' }, { projectRoots: [path.join(root, 'elsewhere')] });
    await fs.mkdir(path.join(root, 'elsewhere'), { recursive: true });
    const { envelope } = await call(h, 'stm32_build', { project: projectDir });
    expect(envelope.error?.code).toBe('PATH_NOT_ALLOWED');
  });

  it('refuses a .project with a non-single-segment name before invoking the IDE', async () => {
    const badDir = path.join(root, 'BadProj');
    await fs.mkdir(badDir, { recursive: true });
    await fs.writeFile(
      path.join(badDir, '.project'),
      '<projectDescription><name>../../outside</name></projectDescription>',
    );
    await fs.writeFile(path.join(badDir, '.cproject'), CPROJECT);
    const h = harness({ stdout: '' });
    const { envelope } = await call(h, 'stm32_build', { project: badDir });
    expect(envelope.error?.code).toBe('UNSUPPORTED_PROJECT');
    expect(buildArgs(h)).toEqual([]);
  });
});
