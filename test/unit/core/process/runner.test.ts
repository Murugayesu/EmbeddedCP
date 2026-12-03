import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { EmbeddedError } from '../../../../src/core/errors.js';
import { killTree } from '../../../../src/core/process/kill-tree.js';
import {
  displayCommand,
  markResolved,
  RealProcessRunner,
} from '../../../../src/core/process/runner.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtures = path.resolve(here, '../../../fixtures/bin');
const node = markResolved(process.execPath);
const runner = new RealProcessRunner();

const script = (name: string) => path.join(fixtures, name);

describe('RealProcessRunner', () => {
  it('round-trips arguments verbatim, including spaces and shell metacharacters', async () => {
    const tricky = ['a b', 'semi;colon', 'amp&ersand', 'quote"inside', '$HOME', 'ünïcode'];
    const result = await runner.run(node, [script('echo-args.mjs'), ...tricky]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(tricky);
  });

  it('does not let arguments reach a shell', async () => {
    // If a shell were involved, the subshell would execute and the literal
    // text would not survive.
    const result = await runner.run(node, [script('echo-args.mjs'), '$(echo pwned)', '`whoami`']);
    expect(JSON.parse(result.stdout)).toEqual(['$(echo pwned)', '`whoami`']);
  });

  it('captures both streams and the exit code', async () => {
    const result = await runner.run(node, [script('exit-code.mjs'), '3']);
    expect(result.code).toBe(3);
    expect(result.stdout).toContain('out');
    expect(result.stderr).toContain('err');
    expect(result.timedOut).toBe(false);
  });

  it('truncates oversized output but keeps both ends', async () => {
    const result = await runner.run(node, [script('spew.mjs'), '5000'], {
      maxOutputBytes: 4096,
    });
    expect(result.truncated).toBe(true);
    expect(result.stdout).toContain('line 0');
    expect(result.stdout).toContain('bytes omitted');
    expect(result.stdout).toContain('line 4999');
    expect(result.stdout.length).toBeLessThan(8192);
  });

  it('splits carriage-return progress meters into separate lines', async () => {
    const lines: string[] = [];
    await runner.run(node, [script('progress.mjs')], {
      onLine: (line, stream) => {
        if (stream === 'stdout') lines.push(line);
      },
    });
    expect(lines).toEqual(['progress 0%', 'progress 1%', 'progress 2%', 'progress 3%', 'done']);
  });

  it('bounds an unterminated progress line before delivering it', async () => {
    const lines: string[] = [];
    const result = await runner.run(node, ['-e', 'process.stdout.write("x".repeat(200000))'], {
      maxOutputBytes: 1024,
      onLine: (line) => lines.push(line),
    });
    expect(result.code).toBe(0);
    expect(result.truncated).toBe(true);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('bytes omitted');
    expect(lines[0]?.length).toBeLessThan(66_000);
  });

  it('reports a timeout as a structured TIMEOUT error', async () => {
    const err = await runner
      .run(node, [script('slow.mjs')], { timeoutMs: 500 })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EmbeddedError);
    expect((err as EmbeddedError).code).toBe('TIMEOUT');
    expect((err as EmbeddedError).retryable).toBe(true);
  });

  it('kills the whole process tree on timeout, not just the direct child', async () => {
    let grandchildPid: number | undefined;
    await runner
      .run(node, [script('slow.mjs')], {
        timeoutMs: 1500,
        onLine: (line) => {
          const m = /^grandchild (\d+)$/.exec(line);
          if (m) grandchildPid = Number(m[1]);
        },
      })
      .catch(() => undefined);

    expect(grandchildPid).toBeTypeOf('number');
    // Give the OS a moment to reap the tree.
    await new Promise((r) => setTimeout(r, 500));
    expect(isAlive(grandchildPid ?? -1)).toBe(false);
  });

  it('surfaces cancellation through an AbortSignal', async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 300);
    const err = await runner
      .run(node, [script('slow.mjs')], { signal: controller.signal, timeoutMs: 30_000 })
      .catch((e: unknown) => e);
    expect((err as EmbeddedError).code).toBe('CANCELLED');
  });

  it('does not start a process when its signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      runner.run(node, ['-e', 'process.exit(7)'], { signal: controller.signal }),
    ).rejects.toMatchObject({ code: 'CANCELLED' });
  });

  it('maps a missing executable to TOOLCHAIN_NOT_FOUND', async () => {
    const err = await runner
      .run(markResolved(path.join(fixtures, 'definitely-not-here')), [])
      .catch((e: unknown) => e);
    expect((err as EmbeddedError).code).toBe('TOOLCHAIN_NOT_FOUND');
  });

  it('never inherits the parent stdin', async () => {
    // Reading stdin must see EOF immediately rather than blocking on the
    // MCP input channel.
    const result = await runner.run(node, [
      '-e',
      'process.stdin.on("end",()=>process.stdout.write("eof"));process.stdin.resume()',
    ]);
    expect(result.stdout).toBe('eof');
  });

  it.runIf(process.platform === 'win32')(
    'runs and stops .bat files even when PATH, ComSpec, and SystemRoot are stripped',
    async () => {
      const dir = mkdtempSync(path.join(os.tmpdir(), 'emcp-bat-'));
      try {
        const batPath = path.join(dir, 'echo-arg.bat');
        writeFileSync(batPath, '@echo off\r\necho %1\r\n', 'utf8');

        const result = await runner.run(markResolved(batPath), ['hello'], {
          env: { PATH: '' },
        });
        expect(result.code).toBe(0);
        expect(result.stdout.trim()).toBe('hello');

        const longLived = runner.spawnLongLived(markResolved(batPath), ['streamed'], {
          env: { PATH: '' },
        });
        const exit = await new Promise<{ code: number | null }>((resolve) => {
          longLived.onExit((e) => resolve(e));
        });
        expect(exit.code).toBe(0);
        await longLived.stop();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it('handles win32 killTree with stripped env without throwing', async () => {
    const child = new EventEmitter() as EventEmitter & {
      pid: number;
      exitCode: number | null;
      signalCode: NodeJS.Signals | null;
    };
    child.pid = 999_999;
    child.exitCode = null;
    child.signalCode = null;
    await expect(
      killTree(child as unknown as ChildProcess, { platform: 'win32', graceMs: 1, env: {} }),
    ).resolves.toBeUndefined();
  });
});

describe('displayCommand', () => {
  it('quotes only what needs quoting', () => {
    expect(displayCommand('/usr/bin/tool', ['--flag', 'value'])).toBe('/usr/bin/tool --flag value');
    expect(displayCommand('/usr/bin/tool', ['a b'])).toBe('/usr/bin/tool "a b"');
  });
});

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
