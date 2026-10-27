import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['esm'],
  platform: 'node',
  target: 'node22',
  bundle: true,
  // tsup bundles devDependencies (the SDK and zod) and leaves runtime
  // dependencies alone, which is exactly what is wanted here. `serialport` must
  // stay external: it is a native CommonJS module, and bundling it makes
  // esbuild emit a `require` shim that throws on Node's built-in modules.
  external: ['serialport', /^@serialport\//],
  // TypeScript 7 ships no compiler API, so declaration emit is unavailable.
  // This package ships an executable, not a library, so no .d.ts is needed.
  dts: false,
  sourcemap: true,
  clean: true,
  treeshake: true,
  banner: { js: '#!/usr/bin/env node' },
});
