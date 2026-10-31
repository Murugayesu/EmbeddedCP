import { chmod, readFile } from 'node:fs/promises';
import { defineConfig } from 'tsup';

const BIN = 'bin/embedded-mcp.js';
const SHEBANG = '#!/usr/bin/env node\n';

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
  // A CRLF shebang makes POSIX look for an interpreter called "node\r", and the
  // error names neither the file nor the cause, so catch it at build time. The
  // chmod covers a tarball packed from a checkout that lost the executable bit;
  // it does nothing on Windows, where npm's generated .cmd shim does the job.
  async onSuccess() {
    const text = await readFile(BIN, 'utf8');
    if (!text.startsWith(SHEBANG)) {
      throw new Error(`${BIN} must start with an LF-terminated node shebang.`);
    }
    await Promise.all([chmod(BIN, 0o755), chmod('dist/index.js', 0o755)]);
  },
});
