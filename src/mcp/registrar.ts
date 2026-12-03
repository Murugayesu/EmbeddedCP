/**
 * The seam between this server and the MCP SDK.
 *
 * Every SDK type and call lives in this directory. Adapters register tools
 * through `ToolRegistrar` and receive our own `ToolContext`, so an SDK upgrade
 * (or a fallback to the previous major line) touches four files instead of
 * every tool in the project.
 *
 * The registrar also enforces the invariants that would otherwise be restated,
 * and occasionally forgotten, in each tool: name prefixes, result size caps,
 * uniform error mapping, and the confirmation gate on destructive operations.
 */

import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { Config } from '../core/config/schema.js';
import { asEmbeddedError, EmbeddedError } from '../core/errors.js';
import type { Logger } from '../core/logging.js';
import type { CallToolResultShape } from './result.js';
import { errorResult, okResult } from './result.js';

/**
 * How much damage a tool can do.
 *
 * `none`   - reads only.
 * `local`  - writes files or installs software, but touches no hardware.
 * `normal` - writes firmware the user asked to build. Supports `dryRun`.
 * `high`   - erases, unlocks, or writes raw images. Requires `confirm: true`.
 */
export type DestructiveTier = 'none' | 'local' | 'normal' | 'high';

export interface ToolAnnotationHints {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface ToolContext {
  signal: AbortSignal;
  /** No-op unless the caller supplied a progress token. */
  progress(update: { progress: number; total?: number; message?: string }): Promise<void>;
  logger: Logger;
  requestId: string;
}

export interface ToolDefinition<TInput extends z.ZodObject, TData> {
  name: string;
  title: string;
  description: string;
  input: TInput;
  /**
   * Schema for the `data` field. Optional, but supplying it makes the SDK
   * validate what the tool returns before it reaches the wire, which catches a
   * drifting parser during tests rather than in front of a user.
   */
  output?: z.ZodType<NoInfer<TData>>;
  destructive?: DestructiveTier;
  /**
   * The tier the confirmation gate applies to one call. `destructive` still
   * decides the schema and annotations; this exists for a tool whose actions
   * differ in risk, such as a status query that shares a name with a start.
   */
  tierForCall?: (args: z.infer<TInput>) => DestructiveTier;
  /** Replaces the default hint in CONFIRMATION_REQUIRED when that one would be untrue. */
  confirmHint?: string;
  annotations?: ToolAnnotationHints;
  maxResultChars?: number;
  /**
   * Renders the human-facing summary. Keep it short; the model quotes it.
   *
   * Annotate the parameter (`(data: MyData) => ...`). TypeScript infers `TData`
   * from every mention at once, and this one sits in a contravariant position,
   * so leaving it bare collapses the inference to `unknown`.
   */
  summarize: (data: TData) => string;
  handler: (args: z.infer<TInput>, ctx: ToolContext) => Promise<TData>;
}

export interface ToolRegistrar {
  tool<TInput extends z.ZodObject, TData>(def: ToolDefinition<TInput, TData>): void;
  /** Names registered so far, for tests and generated documentation. */
  registered(): string[];
}

/**
 * Default ceiling on a tool result, in characters.
 *
 * Clients differ in how much they will accept: some truncate silently, some
 * error, some pass everything through to a model with a small context window.
 * Roughly 10k tokens is the point where the strictest mainstream clients start
 * to complain, so the cap is enforced here rather than hoping the client copes.
 * Configurable through `limits.maxResultChars`.
 */
const DEFAULT_MAX_RESULT_CHARS = 40_000;

/**
 * Tool naming rules, set by what clients do to these names rather than by taste.
 *
 * Aggregating clients prefix tool names with a server identifier: Claude Code
 * builds `mcp__<server>__<tool>`, Gemini CLI builds `mcp_<server>_<tool>` and
 * truncates the result at 63 characters. The Anthropic API rejects anything
 * over 64. With a server key of `embedded-mcp` the prefix alone costs 19
 * characters, so a 40-character ceiling here leaves room for a user who renames
 * the server to something longer.
 *
 * Lowercase, digits and underscores only: that is the intersection of the
 * current specification, the older SEP that also permitted `/`, and the
 * sanitising some clients apply. A character outside it gets rewritten, which
 * silently breaks any allowlist a user has configured.
 */
const TOOL_NAME = /^[a-z][a-z0-9]*(_[a-z0-9]+)+$/;
export const MAX_TOOL_NAME_LENGTH = 40;

/**
 * The declared shape of every tool result.
 *
 * One envelope covers success and failure so the model can branch on `ok`
 * without knowing which tool it called. The root stays a plain object, which
 * keeps the protocol's structured-result wrapping rule from engaging.
 */
const ERROR_SHAPE = z.object({
  code: z.string(),
  message: z.string(),
  hint: z.string().optional(),
  remediation: z.array(z.string()).optional(),
  stderrTail: z.string().optional(),
  details: z.record(z.string(), z.unknown()).optional(),
  retryable: z.boolean().optional(),
});

const OK_FIELD = z.boolean().describe('False when the tool failed; read `error` in that case.');
const UNKNOWN_DATA_FIELD = z.unknown().optional();
const WARNINGS_FIELD = z.array(z.string()).optional();
const TRUNCATED_FIELD = z.boolean().optional();
const LOG_RESOURCE_FIELD = z.string().optional();
const ERROR_FIELD = ERROR_SHAPE.optional();

function envelopeSchema(dataSchema?: z.ZodType): z.ZodObject {
  return z.object({
    ok: OK_FIELD,
    data: dataSchema ? dataSchema.optional() : UNKNOWN_DATA_FIELD,
    warnings: WARNINGS_FIELD,
    truncated: TRUNCATED_FIELD,
    logResource: LOG_RESOURCE_FIELD,
    error: ERROR_FIELD,
  });
}

export interface RegistrarOptions {
  server: McpServer;
  config: Config;
  logger: Logger;
  /** Restricts which prefixes an adapter may claim; omitted for core tools. */
  allowedPrefixes?: readonly string[];
}

export function createRegistrar(options: RegistrarOptions): ToolRegistrar {
  const { server, config, logger } = options;
  const names: string[] = [];

  return {
    registered: () => [...names],

    tool<TInput extends z.ZodObject, TData>(def: ToolDefinition<TInput, TData>): void {
      assertName(def.name, options.allowedPrefixes);
      names.push(def.name);

      const tier = def.destructive ?? 'none';
      const maxChars =
        def.maxResultChars ?? config.limits.maxResultChars ?? DEFAULT_MAX_RESULT_CHARS;
      // Strict, so an unknown key is refused rather than stripped. Stripping turned a
      // misspelled `dry_run` into a real device write: the preview flag vanished
      // before the handler saw it, and `normal`-tier tools need no `confirm`.
      const inputSchema = extendForTier(def.input, tier, def.confirmHint).strict();
      const outputSchema = envelopeSchema(def.output);
      const annotations = annotationsFor(tier, def.annotations);

      server.registerTool(
        def.name,
        {
          title: def.title,
          description: def.description,
          inputSchema,
          outputSchema,
          annotations,
          // An optional per-client hint. Clients that do not recognise the key
          // ignore it, and the cap above is applied server-side regardless, so
          // no client depends on understanding this.
          _meta: { 'anthropic/maxResultSizeChars': Math.min(maxChars * 2, 500_000) },
        },
        async (rawArgs: unknown, sdkCtx): Promise<CallToolResultShape> => {
          const args = rawArgs as z.infer<TInput> & { confirm?: boolean; dryRun?: boolean };
          const requestId = String(sdkCtx.mcpReq.id);
          const toolLogger = logger.child({ tool: def.name, requestId });
          const started = Date.now();

          const ctx: ToolContext = {
            signal: sdkCtx.mcpReq.signal,
            logger: toolLogger,
            requestId,
            progress: async (update) => {
              const token = sdkCtx.mcpReq._meta?.progressToken;
              if (token === undefined) return;
              // Progress is advisory, and builds fire it without awaiting. Once the
              // client disconnects the SDK rejects every notify, and an unhandled
              // rejection there ended the process mid-build, before shutdown could
              // release a port lease or finish a recording.
              try {
                await sdkCtx.mcpReq.notify({
                  method: 'notifications/progress',
                  params: { progressToken: token, ...update },
                });
              } catch (err) {
                toolLogger.debug('progress not delivered', {
                  error: asEmbeddedError(err).message,
                });
              }
            },
          };

          try {
            requireConfirmation(
              def.name,
              def.tierForCall ? def.tierForCall(args) : tier,
              config,
              args,
              def.confirmHint,
            );
            const data = await def.handler(args, ctx);
            toolLogger.debug('tool completed', { durationMs: Date.now() - started });
            return okResult(def.summarize(data), data, { maxChars });
          } catch (err) {
            const embedded = asEmbeddedError(err);
            // Only genuine bugs deserve a stack; expected failures are data.
            if (embedded.code === 'INTERNAL') {
              toolLogger.error('tool failed unexpectedly', {
                error: embedded.message,
                stack: embedded.stack,
              });
            } else {
              toolLogger.debug('tool returned an error', { code: embedded.code });
            }
            return errorResult(embedded.toStructured(), maxChars);
          }
        },
      );
    },
  };
}

function assertName(name: string, allowedPrefixes?: readonly string[]): void {
  if (!TOOL_NAME.test(name)) {
    throw new Error(
      `Tool name "${name}" must be lowercase snake_case with at least two segments, ` +
        'using only a-z, 0-9 and underscore.',
    );
  }
  if (name.length > MAX_TOOL_NAME_LENGTH) {
    throw new Error(
      `Tool name "${name}" is ${name.length} characters; the limit is ${MAX_TOOL_NAME_LENGTH}. ` +
        'Clients prefix tool names with a server identifier and cap the total at 64.',
    );
  }
  if (allowedPrefixes && !allowedPrefixes.some((p) => name.startsWith(p))) {
    throw new Error(
      `Tool name "${name}" must start with one of: ${allowedPrefixes.join(', ')}. ` +
        'Adapters may only claim their own namespace.',
    );
  }
}

const DRY_RUN_FIELD = z
  .boolean()
  .optional()
  .describe('Resolve and validate everything, report the exact command, but do not run it.');
const CONFIRM_LOCAL_DEFAULT_FIELD = z
  .boolean()
  .optional()
  .describe('Must be true to proceed. This changes installed software or project files.');
const CONFIRM_NORMAL_FIELD = z
  .boolean()
  .optional()
  .describe(
    'Needed when the server runs with EMBEDDED_MCP_CONFIRM=always, or when the tool says so.',
  );
const CONFIRM_HIGH_FIELD = z
  .boolean()
  .optional()
  .describe('Must be true to proceed. This operation erases or overwrites device memory.');

/**
 * Adds the safety parameters a tier needs.
 *
 * Doing this centrally means a new destructive tool cannot forget to offer a
 * dry run, and that the confirmation flag is spelled the same everywhere.
 */
function extendForTier<T extends z.ZodObject>(
  schema: T,
  tier: DestructiveTier,
  confirmHint?: string,
): z.ZodObject {
  if (tier === 'none') return schema;
  if (tier === 'local') {
    return schema.extend({
      confirm:
        confirmHint === undefined
          ? CONFIRM_LOCAL_DEFAULT_FIELD
          : z.boolean().optional().describe(`Must be true to proceed. ${confirmHint}`),
    });
  }
  if (tier === 'normal') {
    // Without this field the `always` policy could never be satisfied: the schema
    // would strip the flag and every device write would be refused for good.
    return schema.extend({
      dryRun: DRY_RUN_FIELD,
      confirm: CONFIRM_NORMAL_FIELD,
    });
  }
  return schema.extend({
    dryRun: DRY_RUN_FIELD,
    confirm: CONFIRM_HIGH_FIELD,
  });
}

const BASE_ANNOTATIONS: Record<DestructiveTier, ToolAnnotationHints> = {
  none: Object.freeze({ readOnlyHint: true, destructiveHint: false, openWorldHint: false }),
  local: Object.freeze({
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  }),
  normal: Object.freeze({
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  }),
  high: Object.freeze({
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  }),
};

function annotationsFor(
  tier: DestructiveTier,
  overrides?: ToolAnnotationHints,
): ToolAnnotationHints {
  const base = BASE_ANNOTATIONS[tier];
  return overrides ? { ...base, ...overrides } : base;
}

/**
 * The confirmation gate.
 *
 * A dry run is always allowed through: its whole purpose is to let the model
 * show the user what would happen before asking them to approve it.
 */
function requireConfirmation(
  name: string,
  tier: DestructiveTier,
  config: Config,
  args: { confirm?: boolean; dryRun?: boolean },
  confirmHint?: string,
): void {
  if (args.dryRun === true) return;

  const policy = config.safety.confirm;
  if (policy === 'never') return;

  const needsConfirm =
    tier === 'high' || tier === 'local' || (policy === 'always' && tier !== 'none');
  if (!needsConfirm || args.confirm === true) return;

  throw new EmbeddedError(
    'CONFIRMATION_REQUIRED',
    `\`${name}\` needs explicit confirmation before it runs.`,
    {
      hint:
        confirmHint ??
        (tier === 'high'
          ? 'This erases or overwrites device memory and cannot be undone.'
          : 'This changes installed software or project files.'),
      remediation: [
        'Show the user what this will do, then call the tool again with confirm: true.',
        ...(tier === 'high' || tier === 'normal'
          ? ['Call it with dryRun: true first to see the exact command and target.']
          : []),
      ],
      details: { tool: name, tier },
    },
  );
}
