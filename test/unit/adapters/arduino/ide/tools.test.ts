/**
 * `arduino_ide_status` and `arduino_sketch_write` as a client sees them:
 * registered through the real registrar (so the confirmation gate and result
 * envelope are the shipped ones), with only subprocesses and the GUI launch
 * replaced.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sha256 } from '../../../../../src/adapters/arduino/ide/sketch-files.js';
import { registerIdeTools } from '../../../../../src/adapters/arduino/tools/ide.js';
import type { AdapterContext } from '../../../../../src/adapters/types.js';
import { ConfigSchema } from '../../../../../src/core/config/schema.js';
import { silentLogger } from '../../../../../src/core/logging.js';
import type { DetachedLaunch, DetachedLauncher } from '../../../../../src/core/process/detached.js';
import type { ResolvedExecutable } from '../../../../../src/core/process/runner.js';
import { createRegistrar, MAX_TOOL_NAME_LENGTH } from '../../../../../src/mcp/registrar.js';
import type { CapturedTool } from '../../../../helpers/fake-mcp-server.js';
import { createFakeServer } from '../../../../helpers/fake-mcp-server.js';
import {
  ideFixture,
  ideRunner,
  isWindowsHost,
  makeContext,
  makeFakeIdeInstall,
  makeFakeSystemRoot,
  sandboxOs,
  tempDir,
} from './helpers.js';

let tmp: string;
let root: string;
let home: string;
let ideExe: string;
let systemRoot: string;

beforeAll(async () => {
  tmp = await tempDir('embedded-mcp-ide-tools-');
  root = path.join(tmp, 'Arduino');
  home = path.join(tmp, 'home');
  await fs.mkdir(root);
  await fs.mkdir(path.join(home, '.arduinoIDE'), { recursive: true });
  await fs.writeFile(path.join(home, '.arduinoIDE', 'settings.json'), ideFixture('settings.json'));
  ideExe = await makeFakeIdeInstall(path.join(tmp, 'ide'));
  systemRoot = await makeFakeSystemRoot(path.join(tmp, 'Windows'));
});
afterAll(() => fs.rm(tmp, { recursive: true, force: true }));

class FakeLauncher implements DetachedLauncher {
  readonly launches: Array<{ cmd: string; args: readonly string[] }> = [];
  async launchDetached(cmd: ResolvedExecutable, args: readonly string[]): Promise<DetachedLaunch> {
    this.launches.push({ cmd, args });
    return { pid: 999, display: `${cmd} ${args.join(' ')}` };
  }
}

interface Setup {
  tools: Map<string, CapturedTool>;
  launcher: FakeLauncher;
  ctx: AdapterContext;
}

function setup(runner = ideRunner(), now = Date.now, env: NodeJS.ProcessEnv = {}): Setup {
  const os = sandboxOs(home, { ARDUINO_IDE_PATH: ideExe, SystemRoot: systemRoot, ...env });
  const ctx = makeContext({ os, runner, projectRoots: [root], cacheDir: path.join(tmp, 'cache') });
  const fake = createFakeServer();
  const reg = createRegistrar({
    server: fake.server,
    config: ConfigSchema.parse({ projectRoots: [root] }),
    logger: silentLogger(),
    allowedPrefixes: ['arduino_'],
  });
  const launcher = new FakeLauncher();
  registerIdeTools(reg, { ctx, launcher, now });
  return { tools: fake.tools, launcher, ctx };
}

interface Envelope {
  ok: boolean;
  data?: Record<string, unknown> & {
    files?: Array<Record<string, unknown>>;
    warnings?: string[];
    opened?: Record<string, unknown>;
    sketch?: Record<string, unknown> & { files?: Array<Record<string, unknown>> };
    hints?: string[];
  };
  error?: {
    code: string;
    message: string;
    remediation?: string[];
    details?: Record<string, unknown>;
  };
}

async function call(s: Setup, name: string, args: Record<string, unknown>) {
  const tool = s.tools.get(name);
  if (!tool) throw new Error(`${name} not registered`);
  const result = await tool.call(args);
  return {
    envelope: result.structuredContent as unknown as Envelope,
    text: result.content[0]?.text ?? '',
  };
}

const BLINK =
  'void setup() { pinMode(13, OUTPUT); }\nvoid loop() { digitalWrite(13, !digitalRead(13)); delay(500); }\n';

describe('registration', () => {
  it('adds exactly two tools, within the naming rules, with the right tiers', () => {
    const s = setup();
    expect([...s.tools.keys()]).toEqual(['arduino_ide_status', 'arduino_sketch_write']);
    for (const name of s.tools.keys()) {
      expect(name).toMatch(/^arduino_[a-z0-9_]+$/);
      expect(name.length).toBeLessThanOrEqual(MAX_TOOL_NAME_LENGTH);
    }
    expect(s.tools.get('arduino_ide_status')?.config.annotations).toMatchObject({
      readOnlyHint: true,
    });
    expect(s.tools.get('arduino_sketch_write')?.config.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
    });
  });
});

describe('arduino_sketch_write', () => {
  it('refuses to run without confirm: true and writes nothing', async () => {
    const s = setup();
    const dir = path.join(root, 'unconfirmed');
    const { envelope } = await call(s, 'arduino_sketch_write', {
      sketch: dir,
      files: [{ name: 'unconfirmed.ino', content: BLINK }],
    });
    expect(envelope.error?.code).toBe('CONFIRMATION_REQUIRED');
    await expect(fs.access(dir)).rejects.toThrow();
  });

  it('creates a new sketch and reports each file with its sha256', async () => {
    const s = setup();
    const dir = path.join(root, 'blinky');
    const { envelope, text } = await call(s, 'arduino_sketch_write', {
      sketch: dir,
      files: [
        { name: 'blinky.ino', content: BLINK },
        { name: 'pins.h', content: '#define LED 13\n' },
      ],
      confirm: true,
    });
    expect(envelope.ok).toBe(true);
    expect(envelope.data?.folderCreated).toBe(true);
    expect(envelope.data?.files?.map((f) => [f.name, f.action, f.sha256])).toEqual([
      ['blinky.ino', 'created', sha256(BLINK)],
      ['pins.h', 'created', sha256('#define LED 13\n')],
    ]);
    expect(await fs.readFile(path.join(dir, 'blinky.ino'), 'utf8')).toBe(BLINK);
    expect(text).toContain('+ blinky.ino');
    expect(text).toContain('arduino_compile');
    expect(s.launcher.launches).toEqual([]);
  });

  it('explains an overwrite refusal in the text block, not only in structured data', async () => {
    const s = setup();
    const { envelope, text } = await call(s, 'arduino_sketch_write', {
      sketch: path.join(root, 'blinky'),
      files: [{ name: 'blinky.ino', content: 'changed' }],
      confirm: true,
    });
    expect(envelope.ok).toBe(false);
    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
    expect(text).toContain('overwrite: true');
  });

  it('reports bytes and a line diff for an overwrite it can verify', async () => {
    const s = setup();
    const before = await fs.readFile(path.join(root, 'blinky', 'blinky.ino'), 'utf8');
    const after = before.replace('delay(500)', 'delay(100)');
    const { envelope, text } = await call(s, 'arduino_sketch_write', {
      sketch: path.join(root, 'blinky'),
      files: [{ name: 'blinky.ino', content: after, expectedSha256: sha256(before) }],
      overwrite: true,
      confirm: true,
    });
    expect(envelope.ok).toBe(true);
    expect(envelope.data?.files?.[0]).toMatchObject({
      action: 'overwritten',
      bytesBefore: Buffer.byteLength(before),
      previousSha256: sha256(before),
      lines: { added: 1, removed: 1, approximate: false },
    });
    expect(text).toContain('+1/-1 lines');
  });

  it('rejects a call with no files unless it only opens the sketch', async () => {
    const s = setup();
    const { envelope } = await call(s, 'arduino_sketch_write', {
      sketch: path.join(root, 'blinky'),
      files: [],
      confirm: true,
    });
    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
  });

  it('opens an existing sketch in the IDE without writing when files is empty', async () => {
    const s = setup();
    const { envelope, text } = await call(s, 'arduino_sketch_write', {
      sketch: path.join(root, 'blinky'),
      files: [],
      openInIde: true,
      confirm: true,
    });
    expect(envelope.ok).toBe(true);
    expect(envelope.data?.opened).toMatchObject({ launched: true, pid: 999, ideVersion: '2.3.10' });
    expect(s.launcher.launches).toEqual([
      { cmd: ideExe, args: [path.join(root, 'blinky', 'blinky.ino')] },
    ]);
    expect(text).toContain('Opened in Arduino IDE 2.3.10');
  });

  it('writes the files even when the IDE cannot be found, and says why it did not open', async () => {
    // No override and every install root in the sandbox: nothing to find.
    const s = setup(ideRunner(), Date.now, { ARDUINO_IDE_PATH: undefined });
    const { envelope, text } = await call(s, 'arduino_sketch_write', {
      sketch: path.join(root, 'noide'),
      files: [{ name: 'noide.ino', content: BLINK }],
      openInIde: true,
      confirm: true,
    });
    expect(envelope.ok).toBe(true);
    expect(envelope.data?.opened).toMatchObject({ launched: false });
    expect(text).toContain('Arduino IDE 2.x was not found');
    expect(s.launcher.launches).toEqual([]);
    expect(await fs.readFile(path.join(root, 'noide', 'noide.ino'), 'utf8')).toBe(BLINK);
  });

  it.runIf(isWindowsHost)(
    'warns about auto save and does not open a duplicate window when the IDE shows the sketch',
    async () => {
      const name = 'demo_display_uno';
      const dir = path.join(root, name);
      await fs.mkdir(dir, { recursive: true });
      const old = new Date(Date.now() - 60_000);
      await fs.writeFile(path.join(dir, `${name}.ino`), 'old\n');
      await fs.utimes(path.join(dir, `${name}.ino`), old, old);
      const s = setup(
        ideRunner({
          ide: ideFixture('tasklist-v-ide-running.stdout.csv'),
          all: ideFixture('tasklist-v-serial-monitor-running.stdout.csv'),
        }),
      );
      const { envelope, text } = await call(s, 'arduino_sketch_write', {
        sketch: dir,
        files: [{ name: `${name}.ino`, content: 'new\n' }],
        overwrite: true,
        openInIde: true,
        confirm: true,
      });
      expect(envelope.ok).toBe(true);
      expect(envelope.data?.ide).toBe('shown-in-ide');
      expect(envelope.data?.opened).toMatchObject({ launched: false });
      expect(s.launcher.launches).toEqual([]);
      expect(text).toContain('auto-saves (afterDelay, 1000 ms)');
      expect(text).toContain('content had not been read through this server');
      expect(text).toContain('Serial Monitor');
    },
  );
});

describe('arduino_ide_status', () => {
  it('describes a sketch with its files, hashes and content in the text block', async () => {
    const s = setup();
    const dir = path.join(root, 'blinky');
    await fs.writeFile(path.join(dir, 'sketch.yaml'), ideFixture('board-attach.sketch.yaml'));
    const { envelope, text } = await call(s, 'arduino_ide_status', {
      sketch: dir,
      includeContent: true,
    });
    expect(envelope.ok).toBe(true);
    const sketch = envelope.data?.sketch;
    expect(sketch).toMatchObject({
      name: 'blinky',
      source: 'argument',
      exists: true,
      mainInoPresent: true,
      sketchYaml: { default_fqbn: 'arduino:avr:uno', default_port: 'COM99' },
      defaultPortConnected: false,
    });
    expect(sketch?.files?.map((f) => f.name)).toEqual(['blinky.ino', 'pins.h']);
    const main = await fs.readFile(path.join(dir, 'blinky.ino'), 'utf8');
    expect(sketch?.files?.[0]?.sha256).toBe(sha256(main));
    expect(text).toContain(`blinky.ino (sha256 ${sha256(main)})`);
    expect(text).toContain('delay(100)');
    expect(text).toContain('default_port COM99, which is not connected');
    expect(text).toContain('Arduino IDE 2.3.10');
  });

  it('omits content when not asked for it', async () => {
    const s = setup();
    const { envelope, text } = await call(s, 'arduino_ide_status', {
      sketch: path.join(root, 'blinky'),
    });
    expect(envelope.data?.sketch?.files?.[0]?.content).toBeUndefined();
    expect(text).not.toContain('```');
  });

  it('refuses to describe a sketch outside the project roots', async () => {
    const s = setup();
    const { envelope } = await call(s, 'arduino_ide_status', { sketch: path.join(tmp, 'home') });
    expect(envelope.error?.code).toBe('PATH_NOT_ALLOWED');
  });

  it.runIf(isWindowsHost)(
    'reports the running IDE, its window and the Serial Monitor with an actionable hint',
    async () => {
      const s = setup(
        ideRunner({
          ide: ideFixture('tasklist-v-ide-running.stdout.csv'),
          all: ideFixture('tasklist-v-serial-monitor-running.stdout.csv'),
        }),
      );
      const { envelope, text } = await call(s, 'arduino_ide_status', {});
      expect(envelope.data).toMatchObject({
        running: true,
        serialMonitorRunning: true,
        windows: [{ sketchName: 'demo_display_uno', ideVersion: '2.3.10' }],
      });
      expect(text).toContain('Serial Monitor is RUNNING');
      expect(text).toContain('close the Arduino IDE Serial Monitor');
    },
  );
});
