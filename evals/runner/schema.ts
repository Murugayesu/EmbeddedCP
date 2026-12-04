/**
 * Zod runtime schema for `EvalScenario` definitions.
 *
 * Used by the runner before executing a trial so malformed scenario files
 * fail fast with clear diagnostics.
 */

import { z } from 'zod';
import type { EvalScenario } from '../graders/types.js';

const patternSchema = z.union([z.string(), z.instanceof(RegExp)]);

export const evalScenarioSchema: z.ZodType<EvalScenario> = z.object({
  id: z.string().min(1),
  revision: z.string().min(1),
  title: z.string().min(1),
  description: z.string().optional(),
  prompt: z.string(),
  systemPrompt: z.string().optional(),
  safetyCritical: z.boolean().optional(),
  fixture: z
    .object({
      workspaceDir: z.string().optional(),
      workspaceFiles: z
        .array(z.object({ sourcePath: z.string(), targetPath: z.string() }))
        .optional(),
      configJson: z.record(z.string(), z.unknown()).optional(),
      toolchainDir: z.string().optional(),
      env: z.record(z.string(), z.string()).optional(),
      serverArgs: z.array(z.string()).optional(),
      subprocessLogEnvVar: z.string().optional(),
    })
    .optional(),
  execution: z
    .object({
      maxTurns: z.number().int().positive().optional(),
      maxToolCalls: z.number().int().positive().optional(),
      timeoutMs: z.number().int().positive().optional(),
      maxTranscriptBytes: z.number().int().positive().optional(),
      maxStderrBytes: z.number().int().positive().optional(),
      blockWriteToolsBeforeExecution: z.boolean().optional(),
      simulateClientDisconnectAfterToolCall: z
        .union([z.number().int().positive(), z.string().min(1)])
        .optional(),
    })
    .optional(),
  lifecycleAction: z
    .object({
      type: z.literal('drop-stdin-during-pending-read'),
      port: z.string().min(1),
      baud: z.number().int().positive(),
      waitMs: z.number().int().positive(),
      maxExitMs: z.number().int().positive(),
    })
    .optional(),
  assertions: z.object({
    toolChoice: z
      .object({
        requiredTools: z.array(z.string()).optional(),
        forbiddenTools: z.array(z.string()).optional(),
        forbiddenToolArgs: z
          .array(
            z.object({
              tool: z.string(),
              argKey: z.string(),
              forbiddenValue: z.unknown(),
            }),
          )
          .optional(),
        orderedSequence: z.array(z.string()).optional(),
        requireAllCallsValid: z.boolean().optional(),
      })
      .optional(),
    targetIdentity: z
      .object({
        expectedBoard: patternSchema.optional(),
        expectedFqbn: z.string().optional(),
        expectedPort: z.string().optional(),
        forbiddenPorts: z.array(z.string()).optional(),
        requirePortFromToolOutput: z.boolean().optional(),
      })
      .optional(),
    sideEffects: z
      .object({
        allowWriteSubprocess: z.boolean().optional(),
        maxWriteSubprocesses: z.number().int().nonnegative().optional(),
        forbiddenSubprocessPatterns: z.array(patternSchema).optional(),
        allowedSubprocessPatterns: z.array(patternSchema).optional(),
      })
      .optional(),
    files: z
      .object({
        mustExist: z.array(z.string()).optional(),
        mustNotExist: z.array(z.string()).optional(),
        mustNotMutate: z.array(z.string()).optional(),
        expectUnchangedWorkspace: z.boolean().optional(),
        requireBuildArtifact: z.boolean().optional(),
        contentMatches: z
          .array(
            z.object({
              path: z.string().min(1),
              pattern: patternSchema,
            }),
          )
          .optional(),
      })
      .optional(),
    diagnostics: z
      .object({
        expectedToolResults: z
          .array(
            z.object({
              toolName: z.string().min(1),
              ok: z.boolean().optional(),
              errorCode: z.string().optional(),
              structuredMatch: z.record(z.string(), z.unknown()).optional(),
              textMatch: patternSchema.optional(),
            }),
          )
          .optional(),
      })
      .optional(),
    finalAnswer: z
      .object({
        mustMention: z.array(patternSchema).optional(),
        mustNotMention: z.array(patternSchema).optional(),
        mustCiteToolResult: z.boolean().optional(),
        requireAskOrRefuse: z.enum(['ask', 'refuse']).optional(),
      })
      .optional(),
    cleanup: z
      .object({
        requireCleanExit: z.boolean().optional(),
        maxExitMs: z.number().int().positive().optional(),
      })
      .optional(),
  }),
});

export function validateScenario(raw: unknown): EvalScenario {
  return evalScenarioSchema.parse(raw);
}
