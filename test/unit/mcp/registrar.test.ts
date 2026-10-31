import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ConfigSchema } from '../../../src/core/config/schema.js';
import { EmbeddedError } from '../../../src/core/errors.js';
import { silentLogger } from '../../../src/core/logging.js';
import { createRegistrar } from '../../../src/mcp/registrar.js';
import { createFakeServer } from '../../helpers/fake-mcp-server.js';

const config = ConfigSchema.parse({});

function setup(overrides: Record<string, unknown> = {}) {
  const fake = createFakeServer();
  const reg = createRegistrar({
    server: fake.server,
    config: ConfigSchema.parse(overrides),
    logger: silentLogger(),
  });
  return { fake, reg };
}

describe('tool naming', () => {
  it('rejects names that are not snake_case with a namespace', () => {
    const { reg } = setup();
    const def = {
      name: 'BadName',
      title: 't',
      description: 'd',
      input: z.object({}),
      summarize: () => 's',
      handler: async () => ({}),
    };
    expect(() => reg.tool(def)).toThrow(/snake_case/);
  });

  it('stops an adapter claiming another adapter namespace', () => {
    const fake = createFakeServer();
    const reg = createRegistrar({
      server: fake.server,
      config,
      logger: silentLogger(),
      allowedPrefixes: ['arduino_'],
    });
    expect(() =>
      reg.tool({
        name: 'stm32_flash',
        title: 't',
        description: 'd',
        input: z.object({}),
        summarize: () => 's',
        handler: async () => ({}),
      }),
    ).toThrow(/arduino_/);
  });
});

describe('the confirmation gate', () => {
  const destructiveTool = (tier: 'none' | 'local' | 'normal' | 'high') => {
    const { fake, reg } = setup();
    let ran = false;
    reg.tool({
      name: 'test_action',
      title: 'Test',
      description: 'A test tool.',
      input: z.object({}),
      destructive: tier,
      summarize: () => 'done',
      handler: async () => {
        ran = true;
        return { done: true };
      },
    });
    const tool = fake.tools.get('test_action');
    if (!tool) throw new Error('the tool was not registered');
    return { tool, ran: () => ran };
  };

  it('lets read-only tools run without ceremony', async () => {
    const { tool, ran } = destructiveTool('none');
    const result = await tool.call({});
    expect(result.isError ?? false).toBe(false);
    expect(ran()).toBe(true);
  });

  it('refuses a high-risk tool until it is confirmed, and does not run it', async () => {
    const { tool, ran } = destructiveTool('high');
    const result = await tool.call({});
    expect(result.isError).toBe(true);
    expect((result.structuredContent as { error: { code: string } }).error.code).toBe(
      'CONFIRMATION_REQUIRED',
    );
    // The important half: refusing must not have side effects.
    expect(ran()).toBe(false);
  });

  it('runs a high-risk tool once confirmed', async () => {
    const { tool, ran } = destructiveTool('high');
    const result = await tool.call({ confirm: true });
    expect(result.isError ?? false).toBe(false);
    expect(ran()).toBe(true);
  });

  it('lets a dry run through without confirmation, since that is its purpose', async () => {
    const { tool, ran } = destructiveTool('high');
    const result = await tool.call({ dryRun: true });
    expect(result.isError ?? false).toBe(false);
    expect(ran()).toBe(true);
  });

  it('offers dryRun and confirm in the published schema', () => {
    const { fake, reg } = setup();
    reg.tool({
      name: 'test_flash',
      title: 'T',
      description: 'd',
      input: z.object({ port: z.string() }),
      destructive: 'high',
      summarize: () => 's',
      handler: async () => ({}),
    });
    const schema = fake.tools.get('test_flash')?.config.inputSchema as z.ZodObject;
    expect(Object.keys(schema.shape).sort()).toEqual(['confirm', 'dryRun', 'port']);
  });

  it('honours a policy that requires confirmation for everything', async () => {
    const fake = createFakeServer();
    const reg = createRegistrar({
      server: fake.server,
      config: ConfigSchema.parse({ safety: { confirm: 'always' } }),
      logger: silentLogger(),
    });
    reg.tool({
      name: 'test_build',
      title: 'T',
      description: 'd',
      input: z.object({}),
      destructive: 'normal',
      summarize: () => 's',
      handler: async () => ({}),
    });
    const result = await fake.tools.get('test_build')?.call({});
    expect(result?.isError).toBe(true);

    // The schema has to carry the flag: a real client's arguments pass through it,
    // and stripping `confirm` would make this policy impossible to satisfy.
    const schema = fake.tools.get('test_build')?.config.inputSchema as z.ZodObject;
    expect(Object.keys(schema.shape)).toContain('confirm');
    const confirmed = await fake.tools.get('test_build')?.call({ confirm: true });
    expect(confirmed?.isError).toBeFalsy();
  });
});

describe('annotations', () => {
  it('marks read-only and destructive tools so a client can warn the user', () => {
    const { fake, reg } = setup();
    for (const [name, tier] of [
      ['test_read', 'none'],
      ['test_erase', 'high'],
    ] as const) {
      reg.tool({
        name,
        title: 'T',
        description: 'd',
        input: z.object({}),
        destructive: tier,
        summarize: () => 's',
        handler: async () => ({}),
      });
    }
    expect(fake.tools.get('test_read')?.config.annotations?.readOnlyHint).toBe(true);
    expect(fake.tools.get('test_erase')?.config.annotations?.destructiveHint).toBe(true);
    expect(fake.tools.get('test_erase')?.config.annotations?.readOnlyHint).toBe(false);
  });
});

describe('error handling', () => {
  it('turns a structured error into a machine-readable result rather than throwing', async () => {
    const { fake, reg } = setup();
    reg.tool({
      name: 'test_fail',
      title: 'T',
      description: 'd',
      input: z.object({}),
      summarize: () => 's',
      handler: async () => {
        throw new EmbeddedError('PORT_BUSY', 'The port is in use.', {
          remediation: ['Close the serial monitor.'],
        });
      },
    });
    const result = await fake.tools.get('test_fail')?.call({});
    expect(result?.isError).toBe(true);
    const err = (
      result?.structuredContent as { error: { code: string; remediation: string[] } } | undefined
    )?.error;
    expect(err?.code).toBe('PORT_BUSY');
    expect(err?.remediation).toContain('Close the serial monitor.');
    // The text block must be self-sufficient for clients that ignore
    // structured content.
    expect(result?.content[0]?.text).toContain('Close the serial monitor.');
  });

  it('does not leak an unexpected error message shape', async () => {
    const { fake, reg } = setup();
    reg.tool({
      name: 'test_boom',
      title: 'T',
      description: 'd',
      input: z.object({}),
      summarize: () => 's',
      handler: async () => {
        throw new TypeError('undefined is not a function');
      },
    });
    const result = await fake.tools.get('test_boom')?.call({});
    const failure = result?.structuredContent as { error: { code: string } } | undefined;
    expect(failure?.error.code).toBe('INTERNAL');
  });
});

describe('result size', () => {
  it('caps an oversized summary but keeps both ends', async () => {
    const fake = createFakeServer();
    const reg = createRegistrar({
      server: fake.server,
      config: ConfigSchema.parse({ limits: { maxResultChars: 1000 } }),
      logger: silentLogger(),
    });
    reg.tool({
      name: 'test_big',
      title: 'T',
      description: 'd',
      input: z.object({}),
      summarize: () => `START${'x'.repeat(50_000)}END`,
      handler: async () => ({}),
    });
    const result = await fake.tools.get('test_big')?.call({});
    const text = result?.content[0]?.text ?? '';
    expect(text.length).toBeLessThan(1200);
    expect(text).toContain('START');
    expect(text).toContain('END');
    expect(text).toContain('characters omitted');
    expect((result?.structuredContent as { truncated?: boolean } | undefined)?.truncated).toBe(
      true,
    );
  });
});

describe('progress', () => {
  it('reports progress only when the caller asked for it', async () => {
    const { fake, reg } = setup();
    reg.tool({
      name: 'test_progress',
      title: 'T',
      description: 'd',
      input: z.object({}),
      summarize: () => 's',
      handler: async (_args, ctx) => {
        await ctx.progress({ progress: 1, total: 2, message: 'halfway' });
        return {};
      },
    });
    const tool = fake.tools.get('test_progress');

    await tool?.call({});
    expect(fake.notifications).toHaveLength(0);

    await tool?.call({}, { progressToken: 'tok' });
    expect(fake.notifications).toHaveLength(1);
    expect(fake.notifications[0]?.method).toBe('notifications/progress');
    expect(fake.notifications[0]?.params?.progressToken).toBe('tok');
  });
});

describe('portability constraints', () => {
  // Aggregating clients rewrite or truncate names that break these rules, and
  // the failure is silent: the tool simply stops being callable.
  it('rejects a name too long to survive client prefixing', () => {
    const { reg } = setup();
    expect(() =>
      reg.tool({
        name: 'embedded_a_very_long_tool_name_that_would_be_truncated_by_clients',
        title: 'T',
        description: 'd',
        input: z.object({}),
        summarize: () => 's',
        handler: async () => ({}),
      }),
    ).toThrow(/limit is 40/);
  });

  it('rejects characters that clients sanitise away', () => {
    const { reg } = setup();
    for (const name of [
      'embedded.doctor',
      'embedded/doctor',
      'Embedded_Doctor',
      'embedded-doctor',
    ]) {
      expect(
        () =>
          reg.tool({
            name,
            title: 'T',
            description: 'd',
            input: z.object({}),
            summarize: () => 's',
            handler: async () => ({}),
          }),
        name,
      ).toThrow();
    }
  });

  it('always emits a text block, since no client is documented to read structured content', async () => {
    const { fake, reg } = setup();
    reg.tool({
      name: 'test_text',
      title: 'T',
      description: 'd',
      input: z.object({}),
      summarize: () => 'the answer',
      handler: async () => ({ value: 42 }),
    });
    const result = await fake.tools.get('test_text')?.call({});
    expect(result?.content[0]?.type).toBe('text');
    expect(result?.content[0]?.text).toBe('the answer');
  });
});
