import { describe, expect, it, vi } from 'vitest';
import type { Logger } from '../../../../src/core/logging.js';
import type {
  LongLivedProcess,
  LongLivedRunner,
  ResolvedExecutable,
} from '../../../../src/core/process/runner.js';
import { CliMonitorBackend } from '../../../../src/core/serial/backends/cli-monitor.js';

const NOOP_LOGGER: Logger = {
  level: 'silent',
  trace: () => {},
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => NOOP_LOGGER,
};

const DUMMY_RUNNER = {} as LongLivedRunner;

describe('CliMonitorBackend lazy resolution', () => {
  it('stays compatible with an upfront injected arduinoCli', async () => {
    const cli = '/usr/bin/arduino-cli' as ResolvedExecutable;
    const resolver = vi.fn(async () => undefined);
    const backend = new CliMonitorBackend({
      runner: DUMMY_RUNNER,
      arduinoCli: cli,
      resolveArduinoCli: resolver,
      logger: NOOP_LOGGER,
    });

    expect(await backend.isAvailable()).toBe(true);
    expect(resolver).not.toHaveBeenCalled();
  });

  it('uses resolveArduinoCli when arduinoCli is not injected upfront', async () => {
    const cli = '/opt/bin/arduino-cli' as ResolvedExecutable;
    const resolver = vi.fn(async () => cli);
    const backend = new CliMonitorBackend({
      runner: DUMMY_RUNNER,
      resolveArduinoCli: resolver,
      logger: NOOP_LOGGER,
    });

    expect(await backend.isAvailable()).toBe(true);
    expect(resolver).toHaveBeenCalledTimes(1);
  });

  it('reports unavailable when neither arduinoCli nor resolver finds a binary', async () => {
    const backend = new CliMonitorBackend({
      runner: DUMMY_RUNNER,
      resolveArduinoCli: async () => undefined,
      logger: NOOP_LOGGER,
    });

    expect(await backend.isAvailable()).toBe(false);
    await expect(backend.open('COM11', { baud: 115200 })).rejects.toThrow(
      /arduino-cli monitor fallback needs arduino-cli/,
    );
  });

  it('replays monitor bytes emitted before the serial session subscribes', async () => {
    let stdout: ((chunk: Buffer) => void) | undefined;
    const process = {
      display: 'arduino-cli monitor',
      onStdout: (handler: (chunk: Buffer) => void) => {
        stdout = handler;
      },
      onStderr: () => {},
      onExit: () => {},
      write: async () => {},
      stop: async () => {},
    } as LongLivedProcess;
    const runner = { spawnLongLived: () => process } as LongLivedRunner;
    const backend = new CliMonitorBackend({
      runner,
      arduinoCli: 'arduino-cli' as ResolvedExecutable,
      logger: NOOP_LOGGER,
    });
    const pending = backend.open('COM11', { baud: 115200 });
    await Promise.resolve();
    stdout?.(Buffer.from('[BOOT] sensor-node v1.2 init\n'));
    const connection = await pending;
    const received: string[] = [];
    connection.onData((chunk) => received.push(chunk.toString('utf8')));
    stdout?.(Buffer.from('temp:22.4C\n'));
    expect(received).toEqual(['[BOOT] sensor-node v1.2 init\n', 'temp:22.4C\n']);
    await connection.close();
  });
});
