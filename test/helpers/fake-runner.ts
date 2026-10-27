/**
 * A ProcessRunner that answers from a script instead of spawning anything.
 *
 * Lets adapter logic be tested against recorded tool output, so a parser can be
 * exercised for a toolchain that is not installed on the machine running the
 * tests, and so the exact argument vector a tool builds can be asserted.
 */

import type {
  ProcessRunner,
  ResolvedExecutable,
  RunOptions,
  RunResult,
} from '../../src/core/process/runner.js';

export interface FakeReply {
  code?: number;
  stdout?: string;
  stderr?: string;
  delayMs?: number;
  throws?: Error;
}

export interface FakeCall {
  command: string;
  args: string[];
  options: RunOptions;
}

interface Rule {
  match: (command: string, args: string[]) => boolean;
  reply: FakeReply;
}

export class FakeProcessRunner implements ProcessRunner {
  readonly calls: FakeCall[] = [];
  private readonly rules: Rule[] = [];
  private fallback: FakeReply = { code: 127, stderr: 'command not found' };

  /** Matches on a command substring and, optionally, a leading argument prefix. */
  on(
    command: string | RegExp,
    argPrefix?: string[],
  ): { reply(reply: FakeReply): FakeProcessRunner } {
    return {
      reply: (reply: FakeReply) => {
        this.rules.push({
          match: (cmd, args) => {
            const cmdOk = typeof command === 'string' ? cmd.includes(command) : command.test(cmd);
            if (!cmdOk) return false;
            if (!argPrefix) return true;
            return argPrefix.every((a, i) => args[i] === a);
          },
          reply,
        });
        return this;
      },
    };
  }

  default(reply: FakeReply): this {
    this.fallback = reply;
    return this;
  }

  async run(
    cmd: ResolvedExecutable,
    args: readonly string[],
    options: RunOptions = {},
  ): Promise<RunResult> {
    this.calls.push({ command: cmd, args: [...args], options });
    const rule = this.rules.find((r) => r.match(cmd, [...args]));
    const reply = rule?.reply ?? this.fallback;

    if (reply.delayMs) await new Promise((r) => setTimeout(r, reply.delayMs));
    if (reply.throws) throw reply.throws;

    return {
      code: reply.code ?? 0,
      signal: null,
      stdout: reply.stdout ?? '',
      stderr: reply.stderr ?? '',
      truncated: false,
      durationMs: 1,
      timedOut: false,
      cancelled: false,
      command: cmd,
      args: [...args],
      display: [cmd, ...args].join(' '),
    };
  }

  /** The argument vector of the last call, for asserting how a command was built. */
  lastArgs(): string[] {
    return this.calls[this.calls.length - 1]?.args ?? [];
  }
}
