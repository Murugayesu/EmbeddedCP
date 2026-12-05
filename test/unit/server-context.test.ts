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

describe('eval serial inventory', () => {
  const makeContext = (env: Record<string, string>) =>
    createContext({
      os: buildOsInfo('win32', { env }),
      config: ConfigSchema.parse({ adapters: [] }),
      logger: silentLogger(),
      version: 'test',
    });

  it('shows the declared port only when eval mode is explicit', async () => {
    const ctx = makeContext({
      EMBEDDED_MCP_EVAL_MODE: '1',
      EMBEDDED_MCP_EVAL_PORTS: JSON.stringify([
        { path: 'COM11', vendorId: '2341', productId: '0043' },
      ]),
    });
    try {
      expect((await ctx.enumerator.list()).map((port) => port.path)).toEqual(['COM11']);
    } finally {
      await ctx.shutdown();
    }
  });

  it('rejects an inventory without the explicit eval mode', () => {
    expect(() =>
      makeContext({
        EMBEDDED_MCP_EVAL_PORTS: JSON.stringify([{ path: 'COM11', vendorId: '2341' }]),
      }),
    ).toThrow('requires EMBEDDED_MCP_EVAL_MODE=1');
  });

  it.each([
    'not-json',
    JSON.stringify([{ path: '../COM11', vendorId: '2341' }]),
    JSON.stringify([
      { path: 'COM11', vendorId: '2341' },
      { path: 'com11', vendorId: '2341' },
    ]),
  ])('rejects a malformed inventory: %s', (value) => {
    expect(() =>
      makeContext({ EMBEDDED_MCP_EVAL_MODE: '1', EMBEDDED_MCP_EVAL_PORTS: value }),
    ).toThrow();
  });
});
