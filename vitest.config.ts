import { defineConfig } from 'vitest/config';
import { GIT_LOCATION_VARIABLES } from './test/helpers/git-env.js';

// Set by `git rebase --exec` and by hooks, and git obeys them over its working
// directory. Removed here so that no test, and no script a test spawns, can reach
// this repository through them. See test/helpers/git-env.ts.
for (const name of GIT_LOCATION_VARIABLES) delete process.env[name];

// cmd.exe keeps the quotes and trailing space of `set X="1" && ...`, and with
// --passWithNoTests that would have run nothing and exited 0: a false pass.
const hil = (process.env.EMBEDDED_MCP_HIL ?? '').trim().replace(/^"|"$/g, '') === '1';

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          include: ['test/unit/**/*.test.ts', 'evals/scenarios/**/*.test.ts'],
          testTimeout: 15_000,
        },
      },
      {
        test: {
          name: 'package',
          include: ['test/package/**/*.pkg.ts'],
          testTimeout: 30_000,
          // The set-owner fixture builds a git repository in a temp folder for
          // every test. On a loaded Windows runner that exceeds vitest's 10 s
          // hook default, which failed one cell of run #23 on 2026-12-21.
          hookTimeout: 60_000,
        },
      },
      {
        test: {
          name: 'mcp',
          include: ['test/mcp/**/*.mcp.ts'],
          testTimeout: 60_000,
          fileParallelism: false,
        },
      },
      {
        test: {
          name: 'integration',
          include: ['test/integration/**/*.itest.ts'],
          testTimeout: 600_000,
          hookTimeout: 600_000,
          fileParallelism: false,
        },
      },
      {
        // Empty unless EMBEDDED_MCP_HIL=1, so a board is never touched by
        // accident. Vitest exits 1 on an empty run, and `passWithNoTests` is a
        // root-only option it ignores per project, so the `test:hil` script
        // passes `--passWithNoTests` instead of loosening every project here.
        test: {
          name: 'hil',
          include: hil ? ['test/hil/**/*.hil.ts'] : [],
          testTimeout: 300_000,
          fileParallelism: false,
          maxWorkers: 1,
        },
      },
    ],
  },
});
