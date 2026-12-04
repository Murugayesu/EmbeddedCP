import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['evals/scenarios/**/*.test.ts'],
    testTimeout: 30_000,
    fileParallelism: false,
  },
});
