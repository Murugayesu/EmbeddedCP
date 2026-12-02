/**
 * Getting from "No such file or directory" to a sketch that builds, without an IDE.
 *
 * Compiles, maps each missing header to the library that provides it, and either
 * returns that plan or, when asked, installs the libraries it is sure of and builds
 * again. `library-resolve.ts` holds the judgement, and every install goes through
 * the same index-only path as `arduino_lib_install`, so a URL or a git repository
 * can never be installed from here.
 *
 * The confirmation is enforced here rather than by a `local` tier, because a tier
 * belongs to the whole tool, and the plan changes nothing a person needs to approve.
 * Only the install does, and the plan is what they approve it from.
 *
 * It always compiles rather than reusing an earlier result, because diagnostics
 * from before an edit would plan for code that no longer exists. gcc stops at the
 * first missing header, so a sketch missing several libraries takes several calls,
 * and the result says which header came up next.
 */

import { z } from 'zod';
import { EmbeddedError } from '../../../core/errors.js';
import type { ToolRegistrar } from '../../../mcp/registrar.js';
import type { CompileRequest } from '../argv.js';
import { assertAdditionalUrls } from '../board-manager.js';
import { assertFqbn } from '../chip/board.js';
import type { HeaderPlan, ResolvedCandidate } from '../library-resolve.js';
import { architectureOf, planHeader, searchFailedPlan, searchQueries } from '../library-resolve.js';
import type { CompileOutcome } from '../parse.js';
import { COMPILE_CODES, missingHeaders } from '../parse.js';
import { resolveForRecipe } from '../recipe-paths.js';
import { DEFAULT_COMPILE_TIMEOUT_MS, runCompile } from './compile.js';
import type { ArduinoToolDeps } from './deps.js';
import { additionalUrlsField, callOptions } from './deps.js';
import { installLibrary, LIBRARY_SEARCH_TIMEOUT_MS } from './libraries.js';

const AUTHOR_CHARS = 60;
const MAX_REASON_CHARS = 200;

interface ResolveData {
  sketch: string;
  fqbn: string;
  /** Whether the sketch builds now, after any install. */
  success: boolean;
  headers: HeaderPlan[];
  /** What only a person can settle. Nothing was installed for these. */
  questions: string[];
  /** Errors a library cannot fix, such as a syntax error. */
  otherErrors: number;
  installed?: string[];
  installFailed?: Array<{ library: string; reason: string }>;
  /** Headers the rebuild found missing next, because gcc reports one at a time. */
  stillMissing?: string[];
}

function otherErrorsIn(outcome: CompileOutcome): number {
  return outcome.diagnostics.filter(
    (d) => d.severity === 'error' && d.code !== COMPILE_CODES.missingLibrary,
  ).length;
}

export function registerResolveLibrariesTool(reg: ToolRegistrar, deps: ArduinoToolDeps): void {
  reg.tool({
    name: 'arduino_resolve_libraries',
    title: 'Find and install the libraries a sketch needs',
    output: z.object({
      sketch: z.string(),
      fqbn: z.string(),
      success: z.boolean(),
      headers: z.array(
        z.object({
          header: z.string(),
          status: z.enum(['resolved', 'ambiguous', 'unresolved', 'already_installed']),
          candidates: z.array(
            z.object({
              name: z.string(),
              version: z.string().optional(),
              author: z.string().optional(),
              why: z.string(),
              official: z.boolean(),
              installed: z.boolean(),
              dependencies: z.array(z.string()).optional(),
            }),
          ),
          install: z.string().optional(),
          question: z.string().optional(),
          unsupported: z.array(z.string()).optional(),
        }),
      ),
      questions: z.array(z.string()),
      otherErrors: z.number(),
      installed: z.array(z.string()).optional(),
      installFailed: z.array(z.object({ library: z.string(), reason: z.string() })).optional(),
      stillMissing: z.array(z.string()).optional(),
    }),
    description:
      'Compiles a sketch, works out which library provides each missing header, and returns a ' +
      'plan with candidates and why. With install: true and confirm: true it installs the ' +
      'library it is sure of for each header, with the dependencies the plan lists, from the ' +
      'Arduino library index only, and compiles again. When several libraries fit equally well, or none clearly does, nothing is ' +
      'installed for that header and the result asks a question instead. The compiler reports ' +
      'one missing header at a time, so a sketch missing several libraries takes several calls.',
    // Not a local tier: the plan needs no confirmation. `install` does, enforced below.
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    input: z.object({
      sketch: z
        .string()
        .min(1)
        .describe('Path to the sketch folder. It must contain a .ino file with the same name.'),
      fqbn: z.string().min(1).describe('Fully qualified board name, e.g. arduino:avr:uno.'),
      install: z
        .boolean()
        .optional()
        .describe('Install the library chosen for each header, then compile again.'),
      confirm: z.boolean().optional().describe('Must be true with install: true.'),
      timeoutMs: z
        .number()
        .int()
        .min(10_000)
        .max(1_800_000)
        .optional()
        .describe('For each compile. Raise this for a first ESP32 build.'),
      additionalUrls: additionalUrlsField,
    }),
    summarize: (data: ResolveData) => summarizeResolve(data),
    handler: async (args, tool): Promise<ResolveData> => {
      if (args.install === true) requireConfirmation(deps, args.confirm);
      const sketch = await resolveForRecipe(
        args.sketch,
        deps.ctx.config.projectRoots,
        { label: 'sketch' },
        deps.ctx.os,
      );
      const fqbn = assertFqbn(args.fqbn);
      const explicit = assertAdditionalUrls(args.additionalUrls ?? []);
      const { cli, indexes } = await deps.runtime.require();
      const request: CompileRequest = {
        sketch,
        fqbn,
        additionalUrls: indexes.forCall({ explicit }),
      };
      const compile = {
        timeoutMs: args.timeoutMs ?? DEFAULT_COMPILE_TIMEOUT_MS,
        signal: tool.signal,
      };

      const first = (await runCompile(deps, request, compile)).outcome;
      const missing = missingHeaders(first.diagnostics);
      const data: ResolveData = {
        sketch,
        fqbn,
        success: first.success,
        headers: [],
        questions: [],
        otherErrors: otherErrorsIn(first),
      };
      if (missing.length === 0) return data;

      const search = callOptions(tool, LIBRARY_SEARCH_TIMEOUT_MS);
      const present = await cli.libList({}, search);
      const installed = new Set(present.flatMap((lib) => (lib.name ? [lib.name] : [])));
      for (const header of missing) {
        try {
          const hits = [];
          for (const query of searchQueries(header)) {
            hits.push(...(await cli.libCandidates(query, search)));
          }
          data.headers.push(planHeader(header, architectureOf(fqbn), hits, installed));
        } catch (err) {
          // A wide search can pass the output cap. That costs this header, not the call.
          if (tool.signal.aborted) throw err;
          const reason = err instanceof Error ? err.message : String(err);
          data.headers.push(searchFailedPlan(header, reason.slice(0, MAX_REASON_CHARS)));
        }
      }
      data.questions = data.headers.flatMap((plan) => (plan.question ? [plan.question] : []));
      if (args.install !== true) return data;

      const chosen = [...new Set(data.headers.flatMap((plan) => plan.install ?? []))];
      if (chosen.length === 0) return data;
      data.installed = [];
      for (const library of chosen) {
        try {
          await installLibrary(deps, library, tool);
          data.installed.push(library);
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          data.installFailed = [...(data.installFailed ?? []), { library, reason }];
        }
      }
      if (data.installed.length === 0) return data;

      const second = (await runCompile(deps, request, compile)).outcome;
      data.success = second.success;
      data.otherErrors = otherErrorsIn(second);
      data.stillMissing = missingHeaders(second.diagnostics);
      return data;
    },
  });
}

function requireConfirmation(deps: ArduinoToolDeps, confirm: boolean | undefined): void {
  if (confirm === true || deps.ctx.config.safety.confirm === 'never') return;
  throw new EmbeddedError('CONFIRMATION_REQUIRED', 'Installing libraries needs confirmation.', {
    hint: 'This puts libraries from the index into the sketchbook, for every later build.',
    remediation: [
      'Call without install to see the plan, show it to the user, then call again with ' +
        'install: true and confirm: true.',
    ],
  });
}

/** Said in the summary as well, because this is what a person approves the install from. */
function dependencyNote(candidate: ResolvedCandidate): string {
  const names = candidate.dependencies ?? [];
  if (names.length === 0) return '';
  return ` Installing it also installs its declared dependencies: ${names.join(', ')}.`;
}

/** Some libraries credit a dozen people, and the structured data keeps them all. */
function authorLine(author: string | undefined): string {
  if (!author) return 'an unnamed author';
  return author.length > AUTHOR_CHARS ? `${author.slice(0, AUTHOR_CHARS)}...` : author;
}

function summarizeResolve(data: ResolveData): string {
  const lines: string[] = [];
  if (data.headers.length === 0) {
    lines.push(
      data.success
        ? `${data.sketch} builds for ${data.fqbn}: no library is missing.`
        : `No missing library: the build failed with ${data.otherErrors} other error(s). Use arduino_compile to see them.`,
    );
    return lines.join('\n');
  }
  for (const plan of data.headers) {
    const top = plan.candidates[0];
    lines.push(
      plan.install && top
        ? `${plan.header}: ${plan.install}, by ${authorLine(top.author)}: ${top.why}.${dependencyNote(top)}`
        : `${plan.header}: ${plan.status.replace('_', ' ')}.`,
    );
  }
  for (const question of data.questions) lines.push(`Question: ${question}`);
  if (data.installed && data.installed.length > 0) {
    lines.push(`Installed ${data.installed.join(', ')}.`);
  }
  for (const failure of data.installFailed ?? []) {
    lines.push(`Could not install ${failure.library}: ${failure.reason}`);
  }
  if (data.installed === undefined) {
    if (data.headers.some((plan) => plan.install)) {
      lines.push('Nothing was installed. Call with install: true and confirm: true to install.');
    }
    return lines.join('\n');
  }
  lines.push(data.success ? 'The sketch now builds.' : 'The sketch still does not build.');
  const next = data.stillMissing ?? [];
  if (next.length > 0) {
    lines.push(`Next missing: ${next.join(', ')}. Call this tool again to resolve it.`);
  }
  if (!data.success && next.length === 0 && data.otherErrors > 0) {
    lines.push(`${data.otherErrors} other error(s) remain. Use arduino_compile to see them.`);
  }
  return lines.join('\n');
}
