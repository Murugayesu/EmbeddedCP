import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    name: 'performance',
    include: ['test/performance/**/*.perf.ts'],
    testTimeout: 60_000,
    hookTimeout: 30_000,
    fileParallelism: false,
  },
});
