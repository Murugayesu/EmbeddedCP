/**
 * The process-level guards in the entry point.
 *
 * A fake process stands in for the real one, because emitting these events on
 * `process` itself would also reach the test runner's own handlers.
 */

import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { silentLogger } from '../../src/core/logging.js';
import { closeBeforeShutdown, installCrashGuards } from '../../src/index.js';

function fakeProcess() {
  const emitter = new EventEmitter();
  const exit = vi.fn();
  const proc = {
    on: emitter.on.bind(emitter),
    once: emitter.once.bind(emitter),
    exit,
  } as unknown as Pick<NodeJS.Process, 'on' | 'once' | 'exit'>;
  return { emitter, exit, proc };
}

describe('crash guards', () => {
  it('keeps serving after a rejection nobody awaited, and does not shut down', async () => {
    const { emitter, exit, proc } = fakeProcess();
    const shutdown = vi.fn(async () => undefined);
    installCrashGuards({ shutdown }, silentLogger(), proc);

    emitter.emit('unhandledRejection', new Error('Not connected'), Promise.resolve());
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(shutdown).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
  });

  it('stops serving, then releases ports through shutdown, then exits on an uncaught exception', async () => {
    const { emitter, exit, proc } = fakeProcess();
    const order: string[] = [];
    const shutdown = vi.fn(async () => {
      order.push('shutdown');
    });
    exit.mockImplementation(() => {
      order.push('exit');
    });
    const stopServing = vi.fn(async () => {
      order.push('stop serving');
    });
    installCrashGuards({ shutdown }, silentLogger(), proc, stopServing);

    emitter.emit('uncaughtException', new Error('boom'));
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));

    expect(order).toEqual(['stop serving', 'shutdown', 'exit']);
  });

  it('still shuts down when closing the transport fails', async () => {
    const { emitter, exit, proc } = fakeProcess();
    const shutdown = vi.fn(async () => undefined);
    const stopServing = vi.fn(async () => {
      throw new Error('transport already closed');
    });
    installCrashGuards({ shutdown }, silentLogger(), proc, stopServing);

    emitter.emit('uncaughtException', new Error('boom'));
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));

    expect(shutdown).toHaveBeenCalled();
  });

  it('still exits when shutdown itself fails', async () => {
    const { emitter, exit, proc } = fakeProcess();
    const shutdown = vi.fn(async () => {
      throw new Error('port stuck');
    });
    installCrashGuards({ shutdown }, silentLogger(), proc);

    emitter.emit('uncaughtException', new Error('boom'));
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
  });
});

describe('normal shutdown', () => {
  it('waits for transport close and an in-flight abort before releasing shared state', async () => {
    const order: string[] = [];
    const controller = new AbortController();
    const inFlight = new Promise<void>((resolve) => {
      controller.signal.addEventListener('abort', () => {
        order.push('call aborted');
        resolve();
      });
    });
    const stopServing = vi.fn(async () => {
      order.push('close transport');
      controller.abort();
      await inFlight;
    });
    const shutdown = vi.fn(async () => {
      order.push('release shared state');
    });

    await closeBeforeShutdown(stopServing, shutdown);
    expect(order).toEqual(['close transport', 'call aborted', 'release shared state']);
  });

  it('still releases shared state if closing the transport fails', async () => {
    const shutdown = vi.fn(async () => undefined);
    await expect(
      closeBeforeShutdown(async () => {
        throw new Error('closed');
      }, shutdown),
    ).rejects.toThrow('closed');
    expect(shutdown).toHaveBeenCalledOnce();
  });

  it('bounds a hung transport close and still runs shutdown', async () => {
    const shutdown = vi.fn(async () => undefined);
    await expect(
      closeBeforeShutdown(() => new Promise<void>(() => undefined), shutdown, 20),
    ).rejects.toThrow(/transport close timed out/);
    expect(shutdown).toHaveBeenCalledOnce();
  });

  it('bounds a hung shutdown so normal exit cannot hang forever', async () => {
    const stopServing = vi.fn(async () => undefined);
    await expect(
      closeBeforeShutdown(stopServing, () => new Promise<void>(() => undefined), 20),
    ).rejects.toThrow(/shutdown timed out/);
    expect(stopServing).toHaveBeenCalledOnce();
  });
});
