/** The server factory uses an injected runner for every toolchain path. */

import { describe, expect, it } from 'vitest';
import { ConfigSchema } from '../../src/core/config/schema.js';
import { silentLogger } from '../../src/core/logging.js';
import { buildOsInfo } from '../../src/core/os/platform.js';
import { createContext } from '../../src/server.js';
import { FakeProcessRunner } from '../helpers/fake-runner.js';

describe('createContext runner injection', () => {
  it('shares the supplied runner with adapters and the server context', async () => {
    const runner = Object.assign(new FakeProcessRunner(), {
      spawnLongLived: () => {
        throw new Error('No process should be started by this test.');
      },
    });
    const ctx = createContext({
      os: buildOsInfo('linux', { env: {} }),
      config: ConfigSchema.parse({ adapters: [] }),
      logger: silentLogger(),
      version: 'test',
      runner,
    });
    try {
      expect(ctx.runner).toBe(runner);
      expect(ctx.adapterContext.runner).toBe(runner);
    } finally {
      await ctx.shutdown();
    }
  });

  it('passes the injected os to the serial enumerator', async () => {
    const os = buildOsInfo('linux', { env: { WSL_DISTRO_NAME: 'Ubuntu' } });
    const runner = Object.assign(new FakeProcessRunner(), {
      spawnLongLived: () => {
        throw new Error('No process should be started by this test.');
      },
    });
    const ctx = createContext({
      os,
      config: ConfigSchema.parse({ adapters: [] }),
      logger: silentLogger(),
      version: 'test',
      runner,
    });
    try {
      expect(await ctx.enumerator.emptyListHint()).toContain('usbipd');
    } finally {
      await ctx.shutdown();
    }
  });
});
