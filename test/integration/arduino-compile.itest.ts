/**
 * Building real sketches through the built server with the real arduino-cli.
 *
 * Unit tests prove the parsers against recorded output; this proves the
 * recordings still match what the installed toolchain prints, and that the
 * whole path holds together over stdio: project-root checking, the argument
 * vector, the `--json` envelope, and the shape of the tool result.
 *
 * It needs arduino-cli and the `arduino:avr` core. When either is missing every
 * case is skipped with the reason, so `npm run test:integration` passes on a
 * machine without the toolchain instead of failing; CI, which has just
 * installed it, sets EMBEDDED_MCP_INTEGRATION_REQUIRE_TOOLCHAIN=1 to turn that
 * skip into a failure. The server's own view of
 * the toolchain decides that, not a separate probe here, because the question
 * is whether *the server* can build, which depends on how it locates the CLI.
 *
 * No board is needed: the upload case is a dry run against a port that does
 * not exist, which is also what proves nothing was executed.
 */

import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ServerHarness } from './server-harness.js';
import { copySketches, serverEnv, startServer } from './server-harness.js';

const FQBN = 'arduino:avr:uno';
/** A cold AVR core build takes tens of seconds; the server's own default is 300 s. */
const COMPILE_CALL_TIMEOUT_MS = 330_000;
/**
 * A port name that cannot exist here. If the dry run were ignored, avrdude
 * would fail to open it and the call would come back as an error, so a
 * successful plan is itself evidence that nothing ran.
 */
const ABSENT_PORT = process.platform === 'win32' ? 'COM250' : '/dev/cu.embedded-mcp-absent';

interface Section {
  name: string;
  size: number;
  maxSize?: number;
  percentUsed?: number;
}

interface CompileData {
  success: boolean;
  sketch: string;
  fqbn: string;
  diagnostics: Array<{
    severity: string;
    message: string;
    file?: string;
    line?: number;
    column?: number;
  }>;
  errors: number;
  warnings: number;
  sections: Section[];
  artifacts: string[];
  command: string;
}

interface UploadData {
  executed: boolean;
  sketch: string;
  fqbn: string;
  port: string;
  portSource: string;
  args: string[];
  display: string;
  durationMs?: number;
  output?: string;
}

interface CoreListData {
  cores: Array<{ id: string; installedVersion?: string }>;
}

let server: ServerHarness | undefined;
let workspace: Awaited<ReturnType<typeof copySketches>> | undefined;
/** Set when the toolchain is absent; every case skips with this as its reason. */
let unavailable: string | undefined;

function ready(): { server: ServerHarness; sketches: string } {
  if (!server || !workspace) throw new Error('beforeAll did not start the server');
  return { server, sketches: workspace.sketches };
}

beforeAll(async () => {
  workspace = await copySketches();
  server = await startServer(
    serverEnv(workspace.dir, { EMBEDDED_MCP_PROJECT_ROOTS: workspace.sketches }),
  );

  const cores = await server.call<CoreListData>('arduino_list_cores');
  if (!cores.ok) {
    if (cores.error?.code === 'TOOLCHAIN_NOT_FOUND') {
      unavailable = 'arduino-cli is not installed, or the server cannot find it.';
    } else {
      // Found but broken is a real failure, not an absent toolchain.
      throw new Error(`arduino_list_cores failed unexpectedly:\n${cores.text}`);
    }
  } else if (!cores.data?.cores.some((c) => c.id === 'arduino:avr' && c.installedVersion)) {
    unavailable =
      'The arduino:avr core is not installed. Run `arduino-cli core install arduino:avr`.';
  }
  if (unavailable && process.env.EMBEDDED_MCP_INTEGRATION_REQUIRE_TOOLCHAIN === '1') {
    // CI installs the toolchain and then sets this, so a skip there would
    // mean the install did not reach the server, and must not read as a pass.
    throw new Error(`EMBEDDED_MCP_INTEGRATION_REQUIRE_TOOLCHAIN=1 but: ${unavailable}`);
  }
  if (unavailable) console.error(`[integration] skipping arduino-cli cases: ${unavailable}`);
}, 120_000);

afterAll(async () => {
  await server?.close();
  await workspace?.cleanup();
});

describe('arduino-cli through the built server', () => {
  it('compiles Blink for the Uno and reports flash and RAM use against the ATmega328P limits', async ({
    skip,
  }) => {
    if (unavailable) skip(unavailable);
    const { server, sketches } = ready();

    const result = await server.call<CompileData>(
      'arduino_compile',
      { sketch: path.join(sketches, 'Blink'), fqbn: FQBN },
      { timeoutMs: COMPILE_CALL_TIMEOUT_MS },
    );

    expect(result.ok, result.text).toBe(true);
    const data = result.data;
    expect(data?.success, result.text).toBe(true);
    expect(data?.errors).toBe(0);
    expect(data?.fqbn).toBe(FQBN);

    // The Uno has 32256 bytes of flash once the bootloader is reserved and
    // 2048 of SRAM. Blink is under a kilobyte (924 bytes with arduino:avr
    // 1.8.6); the bounds are loose so a core update does not break the test,
    // and tight enough that a units mix-up (kB, or bits) would.
    const text = data?.sections.find((s) => s.name === 'text');
    const ram = data?.sections.find((s) => s.name === 'data');
    expect(text?.maxSize).toBe(32_256);
    expect(text?.size).toBeGreaterThan(400);
    expect(text?.size).toBeLessThan(4_000);
    expect(text?.percentUsed).toBeGreaterThan(0);
    expect(text?.percentUsed).toBeLessThan(15);
    expect(ram?.maxSize).toBe(2_048);
    expect(ram?.size).toBeGreaterThan(0);
    expect(ram?.size).toBeLessThan(200);

    expect(data?.artifacts.some((a) => a.endsWith('Blink.ino.hex'))).toBe(true);
    expect(result.text).toMatch(/^Compiled Blink for arduino:avr:uno/);
    expect(result.text).toContain('32256');
  });

  it('turns the CompileError syntax error into a diagnostic naming the sketch file and line', async ({
    skip,
  }) => {
    if (unavailable) skip(unavailable);
    const { server, sketches } = ready();
    const sketch = path.join(sketches, 'CompileError');

    const result = await server.call<CompileData>(
      'arduino_compile',
      { sketch, fqbn: FQBN },
      { timeoutMs: COMPILE_CALL_TIMEOUT_MS },
    );

    // A build that fails is an answer, not a tool error: the caller asked
    // whether the code compiles.
    expect(result.ok, result.text).toBe(true);
    expect(result.data?.success).toBe(false);
    expect(result.data?.errors).toBeGreaterThanOrEqual(1);
    expect(result.data?.artifacts).toEqual([]);

    const error = result.data?.diagnostics.find((d) => d.severity === 'error');
    expect(error?.message).toMatch(/expected ';'/);
    // The user's own .ino, not the preprocessed .cpp in the build directory:
    // a path into the build cache is one the model cannot open and fix.
    expect(error?.file && path.basename(error.file)).toBe('CompileError.ino');
    expect(error?.file && path.dirname(path.resolve(error.file))).toBe(sketch);
    // The semicolon is missing on line 6, but GCC reports it at the token
    // that follows, `digitalWrite` at the start of line 7.
    expect(error?.line).toBe(7);
    expect(error?.column).toBe(3);

    expect(result.text).toContain('FAILED');
    expect(result.text).toContain('CompileError.ino:7:3');
  });

  it('plans an upload to an explicit port and runs nothing when dryRun is set', async ({
    skip,
  }) => {
    if (unavailable) skip(unavailable);
    const { server, sketches } = ready();
    const sketch = path.join(sketches, 'Blink');

    const result = await server.call<UploadData>('arduino_upload', {
      sketch,
      fqbn: FQBN,
      port: ABSENT_PORT,
      dryRun: true,
    });

    expect(result.ok, result.text).toBe(true);
    const plan = result.data;
    expect(plan?.executed).toBe(false);
    expect(plan?.durationMs).toBeUndefined();
    expect(plan?.output).toBeUndefined();
    expect(plan?.port).toBe(ABSENT_PORT);
    expect(plan?.portSource).toBe('argument');
    expect(plan?.fqbn).toBe(FQBN);
    expect(plan?.sketch).toBe(sketch);

    // The plan is the exact vector that would run, so the target port and
    // board must be in it as separate elements, and the sketch path last.
    const args = plan?.args ?? [];
    expect(args[0]).toBe('upload');
    expect(args[args.indexOf('--port') + 1]).toBe(ABSENT_PORT);
    expect(args[args.indexOf('--fqbn') + 1]).toBe(FQBN);
    expect(args.at(-1)).toBe(sketch);
    expect(plan?.display).toContain(ABSENT_PORT);

    expect(result.text).toMatch(/^Dry run\. Nothing was written to the board\./);
  });
});
