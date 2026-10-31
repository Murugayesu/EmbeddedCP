/**
 * Wiring for the Raspberry Pi adapter tests.
 *
 * Every subprocess is fake, including ssh and scp, so no test reaches a network.
 * ssh failure text comes from real captures under `test/fixtures/ssh/`.
 */

import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerRpiTools } from '../../../../src/adapters/rpi/index.js';
import type { RpiOptions } from '../../../../src/adapters/rpi/runtime.js';
import type { AdapterContext } from '../../../../src/adapters/types.js';
import { ConfigSchema } from '../../../../src/core/config/schema.js';
import { silentLogger } from '../../../../src/core/logging.js';
import type { PlatformId } from '../../../../src/core/os/platform.js';
import { buildOsInfo } from '../../../../src/core/os/platform.js';
import type { SerialPortEnumerator } from '../../../../src/core/serial/enumerator.js';
import type { SerialSessionManager } from '../../../../src/core/serial/types.js';
import { ToolchainLocator } from '../../../../src/core/toolchain/locator.js';
import { createRegistrar } from '../../../../src/mcp/registrar.js';
import type { CapturedTool } from '../../../helpers/fake-mcp-server.js';
import { createFakeServer } from '../../../helpers/fake-mcp-server.js';
import { FakeProcessRunner } from '../../../helpers/fake-runner.js';
import { HOST, RecordingCoordinator } from '../stm32/helpers.js';

export type { Envelope } from '../micropython/helpers.js';
export { call } from '../micropython/helpers.js';
export { HOST, stubBinary, tempDir } from '../stm32/helpers.js';

const FIXTURES = new URL('../../../fixtures/ssh/', import.meta.url);

export function fixture(name: string): string {
  return readFileSync(new URL(name, FIXTURES), 'utf8');
}

export const GIT = (name: string) => fixture(`9.7p1-git/win32/${name}.stderr.txt`);
export const WIN = (name: string) => fixture(`9.5p1-windows/win32/${name}.stderr.txt`);

/** Matches on the file name, since a temporary directory's name could contain anything. */
export const SSH_BIN = /[\\/]ssh(\.exe)?$/;
export const SCP_BIN = /[\\/]scp(\.exe)?$/;

export function baseRunner(usage = GIT('scp-usage')): FakeProcessRunner {
  return new FakeProcessRunner()
    .on(SSH_BIN, ['-V'])
    .reply({ stderr: GIT('version') })
    .on(SCP_BIN, ['-s'])
    .reply({ stdout: '' })
    .on(SCP_BIN, ['-r'])
    .reply({ stdout: '' })
    .on(SCP_BIN, ['-o'])
    .reply({ stdout: '' })
    .on(SCP_BIN)
    .reply({ code: 1, stderr: usage });
}

export interface Harness {
  tools: Map<string, CapturedTool>;
  runner: FakeProcessRunner;
  ctx: AdapterContext;
  ports: RecordingCoordinator;
}

export interface HarnessOptions extends RpiOptions {
  sshPath?: string;
  scpPath?: string;
  projectRoots?: string[];
  runner?: FakeProcessRunner;
  platform?: PlatformId;
}

export function createHarness(options: HarnessOptions = {}): Harness {
  const runner = options.runner ?? baseRunner();
  const config = ConfigSchema.parse({ projectRoots: options.projectRoots ?? [] });
  const logger = silentLogger();
  const env: Record<string, string> = {
    PATH: '',
    SSH_PATH: options.sshPath ?? path.join(os.tmpdir(), 'no-such-ssh.exe'),
    SCP_PATH: options.scpPath ?? path.join(os.tmpdir(), 'no-such-scp.exe'),
  };
  const osInfo = { ...buildOsInfo(HOST, { env }), platform: options.platform ?? HOST };
  const ports = new RecordingCoordinator();
  const ctx: AdapterContext = {
    os: osInfo,
    config,
    logger,
    runner,
    locator: new ToolchainLocator({ os: buildOsInfo(HOST, { env }), runner, logger }),
    enumerator: {} as SerialPortEnumerator,
    serial: { list: () => [] } as unknown as SerialSessionManager,
    ports,
    cacheDir: path.join(os.tmpdir(), 'emcp-rpi-test-cache'),
  };
  const fake = createFakeServer();
  const reg = createRegistrar({ server: fake.server, config, logger, allowedPrefixes: ['rpi_'] });
  registerRpiTools(reg, ctx, {
    ...(options.readText ? { readText: options.readText } : {}),
    ...(options.localShell ? { localShell: options.localShell } : {}),
  });
  return { tools: fake.tools, runner, ctx, ports };
}

/** Calls that reached ssh or scp, the locator's probes and the usage check excluded. */
export function remoteCalls(
  h: Harness,
): Array<{ command: string; args: string[]; stdin?: string }> {
  return h.runner.calls
    .filter((c) => c.args.length > 0 && c.args[0] !== '-V')
    .map((c) => ({
      command: c.command,
      args: c.args,
      ...(c.options.stdin !== undefined ? { stdin: c.options.stdin } : {}),
    }));
}
