/**
 * Hardware in the loop: build, flash and talk to a real board through the
 * built server, following the sequence in HANDOFF.md §5.2.
 *
 * The board runs `test/fixtures/sketches/SerialEcho`, which prints
 * `embedded-mcp serial-echo ready uptime=<n>` every second at 115200 baud and
 * answers `ping` with `pong`. That gives every step something observable: a
 * banner proves the read path, a small `uptime` proves a reset happened, and
 * `pong` proves the write path.
 *
 * Opt-in. The `hil` project includes nothing unless `EMBEDDED_MCP_HIL=1`, so
 * `npm run test:hil` on its own runs zero tests and succeeds.
 *
 *   EMBEDDED_MCP_HIL=1            enable this suite
 *   EMBEDDED_MCP_HIL_PORT         the board's port, exactly as port_list shows it
 *                                 (COM5, /dev/cu.usbserial-0001, /dev/ttyUSB0)
 *   EMBEDDED_MCP_HIL_FQBN         the board's FQBN, e.g. arduino:avr:uno. Only an
 *                                 arduino:avr board or the XIAO ESP32-C3 is accepted,
 *                                 and the port has to prove it is that kind of board
 *   EMBEDDED_MCP_HIL_INTERACTIVE  set to 1 to also run steps 8 and 9, which need
 *                                 a person at the desk
 *
 * POSIX:   EMBEDDED_MCP_HIL=1 EMBEDDED_MCP_HIL_PORT=/dev/cu.usbserial-0001 \
 *            EMBEDDED_MCP_HIL_FQBN=arduino:avr:uno npm run test:hil
 * Windows: set EMBEDDED_MCP_HIL=1 & set EMBEDDED_MCP_HIL_PORT=COM5 &
 *            set EMBEDDED_MCP_HIL_FQBN=arduino:avr:uno & npm run test:hil
 *
 * Steps 1-7 are unattended. The interactive ones print what to do to stderr and
 * then poll for it, each with a two-minute limit:
 *
 *   8. "Open the Arduino IDE serial monitor on <port>": the suite polls until
 *      the port is busy, uploads, expects PORT_BUSY_EXTERNAL rather than a hang,
 *      then asks for the monitor to be closed again and waits until it is.
 *      The poll briefly opens the port itself (without DTR, so the board is not
 *      reset); the Arduino IDE 2 monitor retries on its own if it loses that race.
 *   9. "Unplug the board": expects the open session to report the disconnect
 *      and writes to fail with SERIAL_DISCONNECTED, with no port lock left
 *      behind. It then asks for the board to be plugged back in and proves the
 *      port can be opened again.
 *
 * Step 7 specifies behaviour that depends on `arduino_upload` taking a port
 * coordinator lease (the TODO in src/adapters/arduino/tools/upload.ts). Until
 * that lands it is expected to fail: the open session holds the port and the
 * upload cannot open it.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { samePort } from '../../src/core/os/ports.js';
import type { ServerHarness } from '../integration/server-harness.js';
import { copySketches, serverEnv, startServer } from '../integration/server-harness.js';
import { appendHilCue, echoBoardIdentity, requireBoard } from './support.js';

const PORT = process.env.EMBEDDED_MCP_HIL_PORT ?? '';
const FQBN = process.env.EMBEDDED_MCP_HIL_FQBN ?? '';
const INTERACTIVE = process.env.EMBEDDED_MCP_HIL_INTERACTIVE === '1';
const CUE_FILE = (process.env.EMBEDDED_MCP_HIL_CUE_FILE ?? '')
  .trim()
  .replace(/^"(.*)"$/, '$1')
  .trim();
const NOT_INTERACTIVE = 'Needs a person at the desk; set EMBEDDED_MCP_HIL_INTERACTIVE=1 to run it.';

const BAUD = 115_200;
const BANNER = 'embedded-mcp serial-echo ready uptime=(\\d+)';
/** A sketch that just started has printed its first banner or two. */
const FRESH_BOOT_MAX_UPTIME_S = 5;
const COMPILE_CALL_TIMEOUT_MS = 330_000;
/** The server's own upload timeout is 180 s; this must outlast it to see its error. */
const UPLOAD_CALL_TIMEOUT_MS = 200_000;
const HUMAN_TIMEOUT_MS = 300_000;
const POLL_INTERVAL_MS = 2_000;
/** Two waits for a person plus an upload outlast the project's 300 s default. */
const INTERACTIVE_STEP_TIMEOUT_MS = 2 * HUMAN_TIMEOUT_MS + UPLOAD_CALL_TIMEOUT_MS + 60_000;

interface PortEntry {
  path: string;
  friendlyName: string;
  vendorId?: string;
  productId?: string;
  chip?: string;
}

interface UploadData {
  executed: boolean;
  port: string;
  portSource: string;
  fqbn: string;
  args: string[];
  display: string;
  durationMs?: number;
  output?: string;
}

interface SessionInfo {
  sessionId: string;
  port: string;
  state: string;
  cursor: number;
}

interface ReadData {
  sessionId: string;
  cursor: number;
  lines: string[];
  matched?: { pattern: string; line: string };
  state: string;
  events: Array<{ type: string; detail?: string }>;
}

interface ReadUntilResult {
  matched?: string;
  cursor: number;
  state: string;
  lines: string[];
  events: string[];
}

let server: ServerHarness | undefined;
let workspace: Awaited<ReturnType<typeof copySketches>> | undefined;
/** The session opened in step 5 and carried through step 7. */
let sessionId: string | undefined;

function harness(): { server: ServerHarness; sketch: string; lockDir: string } {
  if (!server || !workspace) throw new Error('beforeAll did not start the server');
  return {
    server,
    sketch: path.join(workspace.sketches, 'SerialEcho'),
    lockDir: path.join(workspace.dir, 'locks'),
  };
}

function uptimeOf(line: string | undefined): number | undefined {
  const match = line === undefined ? null : new RegExp(BANNER).exec(line);
  return match?.[1] === undefined ? undefined : Number(match[1]);
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function tellHuman(message: string): void {
  console.error(`\n[hil] >>> ${message}\n`);
  appendHilCue(CUE_FILE, message);
}

/**
 * Reads until a line matches or the deadline passes, carrying the cursor
 * forward so no output is read twice, and collecting every event on the way.
 * Events are handed out once per read, so a single read would miss some.
 */
async function readUntil(
  id: string,
  pattern: string,
  options: { sinceCursor?: number; timeoutMs: number },
): Promise<ReadUntilResult> {
  const { server } = harness();
  const deadline = Date.now() + options.timeoutMs;
  const out: ReadUntilResult = { cursor: 0, state: 'open', lines: [], events: [] };
  // Omitted on the first read means "everything buffered so far".
  let cursor = options.sinceCursor;
  do {
    const args: Record<string, unknown> = {
      sessionId: id,
      until: pattern,
      waitMs: Math.min(30_000, Math.max(0, deadline - Date.now())),
    };
    if (cursor !== undefined) args.sinceCursor = cursor;
    const data = await server.callOk<ReadData>('serial_read', args, { timeoutMs: 45_000 });
    cursor = data.cursor;
    out.cursor = data.cursor;
    out.state = data.state;
    out.lines.push(...data.lines);
    out.events.push(...data.events.map((e) => e.type));
    if (data.matched) {
      out.matched = data.matched.line;
      return out;
    }
    if (data.state !== 'open') return out;
  } while (Date.now() < deadline);
  return out;
}

/**
 * Opens and immediately closes the port, without DTR so the board is not
 * reset, to learn whether something else holds it. Returns the error code
 * when it is held, or undefined when it is free.
 */
async function portHolderCode(): Promise<string | undefined> {
  const { server } = harness();
  const opened = await server.call<{ session?: SessionInfo }>('serial_open', {
    port: PORT,
    baud: BAUD,
    dtr: false,
  });
  const id = opened.data?.session?.sessionId;
  if (opened.ok && id) {
    await server.callOk('serial_close', { sessionId: id });
    return undefined;
  }
  return opened.error?.code ?? 'UNKNOWN';
}

async function waitFor(what: string, condition: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + HUMAN_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await pause(POLL_INTERVAL_MS);
  }
  throw new Error(`Timed out after ${HUMAN_TIMEOUT_MS / 1000} s waiting for: ${what}`);
}

beforeAll(async () => {
  if (!PORT || !FQBN) {
    throw new Error(
      'EMBEDDED_MCP_HIL=1 also needs EMBEDDED_MCP_HIL_PORT and EMBEDDED_MCP_HIL_FQBN. ' +
        'They are not defaulted: guessing the port could flash a board that is not the test board.',
    );
  }
  const identity = echoBoardIdentity(FQBN);
  if (!identity) {
    throw new Error(
      `EMBEDDED_MCP_HIL_FQBN is ${FQBN}, which this suite cannot verify against the port. ` +
        'Use an arduino:avr board or esp32:esp32:XIAO_ESP32C3. Nothing was written.',
    );
  }
  workspace = await copySketches();
  server = await startServer(
    serverEnv(workspace.dir, { EMBEDDED_MCP_PROJECT_ROOTS: workspace.sketches }),
  );
  // Before any step, because this suite has no gate of its own: `npm run test:hil`
  // with no file argument reaches it whichever board is named.
  await requireBoard(server, PORT, identity);
}, 120_000);

afterAll(async () => {
  if (server && sessionId) await server.call('serial_close', { sessionId }).catch(() => undefined);
  await server?.close();
  await workspace?.cleanup();
});

describe(`SerialEcho on ${PORT || '(no port configured)'} as ${FQBN || '(no FQBN configured)'}`, () => {
  it('1. port_list shows the board with its chip and USB vendor and product ids', async () => {
    const { server } = harness();
    const data = await server.callOk<{ ports: PortEntry[] }>('port_list', { refresh: true });

    const board = data.ports.find((p) => samePort(p.path, PORT));
    expect(board, `${PORT} not in: ${data.ports.map((p) => p.path).join(', ')}`).toBeDefined();
    expect(board?.vendorId).toMatch(/^[0-9a-f]{4}$/);
    expect(board?.productId).toMatch(/^[0-9a-f]{4}$/);
    expect(board?.chip).toBeTruthy();
    expect(board?.friendlyName).toBeTruthy();
  });

  it('2. arduino_compile builds SerialEcho', async () => {
    const { server, sketch } = harness();
    const result = await server.call<{ success: boolean; artifacts: string[] }>(
      'arduino_compile',
      { sketch, fqbn: FQBN },
      { timeoutMs: COMPILE_CALL_TIMEOUT_MS },
    );
    expect(result.ok, result.text).toBe(true);
    expect(result.data?.success, result.text).toBe(true);
    expect(result.data?.artifacts.length).toBeGreaterThan(0);
  });

  it('3. arduino_upload with dryRun shows the resolved port and command and writes nothing', async () => {
    const { server, sketch } = harness();
    const plan = await server.callOk<UploadData>('arduino_upload', {
      sketch,
      fqbn: FQBN,
      port: PORT,
      dryRun: true,
    });
    expect(plan.executed).toBe(false);
    expect(plan.output).toBeUndefined();
    expect(samePort(plan.port, PORT)).toBe(true);
    expect(plan.portSource).toBe('argument');
    expect(plan.args[plan.args.indexOf('--port') + 1]).toBe(plan.port);
    expect(plan.display).toContain(plan.port);
  });

  it('4. arduino_upload flashes the board', async () => {
    const { server, sketch } = harness();
    const result = await server.call<UploadData>(
      'arduino_upload',
      { sketch, fqbn: FQBN, port: PORT },
      { timeoutMs: UPLOAD_CALL_TIMEOUT_MS },
    );
    expect(result.ok, result.text).toBe(true);
    expect(result.data?.executed).toBe(true);
    expect(result.data?.durationMs).toBeGreaterThan(0);
  });

  it('5. serial_open then serial_read with until sees the banner of a freshly reset board', async () => {
    const { server } = harness();
    const opened = await server.callOk<{ session?: SessionInfo }>('serial_open', {
      port: PORT,
      baud: BAUD,
    });
    sessionId = opened.session?.sessionId;
    expect(sessionId).toBeDefined();
    if (!sessionId) return;

    const read = await readUntil(sessionId, BANNER, { timeoutMs: 10_000 });
    expect(read.matched, read.lines.join('\n')).toBeDefined();
    // Both the upload and DTR on open reset the board, so the sketch has only
    // just started. A large uptime would mean neither reset happened.
    expect(uptimeOf(read.matched)).toBeLessThanOrEqual(FRESH_BOOT_MAX_UPTIME_S);
  });

  it('6. serial_write of ping is answered with pong', async () => {
    const { server } = harness();
    expect(sessionId).toBeDefined();
    if (!sessionId) return;

    const before = await server.callOk<ReadData>('serial_read', { sessionId });
    await server.callOk('serial_write', { sessionId, data: 'ping', confirm: true });
    const read = await readUntil(sessionId, '^pong$', {
      sinceCursor: before.cursor,
      timeoutMs: 5_000,
    });
    expect(read.matched, read.lines.join('\n')).toBe('pong');
  });

  it('7. uploading with the session open suspends it, flashes, and resumes it on a fresh boot', async () => {
    // The port coordinator's whole reason for existing. Without it the session
    // holds the port, avrdude cannot open it, and the user has to close their
    // monitor by hand before every flash.
    const { server, sketch } = harness();
    expect(sessionId).toBeDefined();
    if (!sessionId) return;

    const before = await server.callOk<ReadData>('serial_read', { sessionId });
    const upload = await server.call<UploadData>(
      'arduino_upload',
      { sketch, fqbn: FQBN, port: PORT },
      { timeoutMs: UPLOAD_CALL_TIMEOUT_MS },
    );
    expect(upload.ok, upload.text).toBe(true);
    expect(upload.data?.executed).toBe(true);

    const read = await readUntil(sessionId, BANNER, {
      sinceCursor: before.cursor,
      timeoutMs: 15_000,
    });
    expect(read.events).toContain('suspended');
    expect(read.events).toContain('resumed');
    expect(read.state).toBe('open');
    expect(read.matched, read.lines.join('\n')).toBeDefined();
    expect(uptimeOf(read.matched)).toBeLessThanOrEqual(FRESH_BOOT_MAX_UPTIME_S);

    // Same session, not a replacement: the caller's cursor stays valid.
    const listed = await server.callOk<{ sessions: SessionInfo[] }>('serial_list');
    expect(listed.sessions.find((s) => s.sessionId === sessionId)?.state).toBe('open');

    await server.callOk('serial_close', { sessionId });
    sessionId = undefined;
  });

  it(
    '8. uploading while the Arduino IDE monitor holds the port fails fast with PORT_BUSY_EXTERNAL',
    async ({ skip }) => {
      if (!INTERACTIVE) skip(NOT_INTERACTIVE);
      const { server, sketch } = harness();

      tellHuman(`Open the Arduino IDE serial monitor on ${PORT} at ${BAUD} baud now.`);
      await waitFor('the serial monitor to hold the port', async () => {
        const code = await portHolderCode();
        return code === 'PORT_BUSY' || code === 'PORT_BUSY_EXTERNAL';
      });

      const started = Date.now();
      const upload = await server.call<UploadData>(
        'arduino_upload',
        { sketch, fqbn: FQBN, port: PORT },
        { timeoutMs: UPLOAD_CALL_TIMEOUT_MS },
      );
      const elapsed = Date.now() - started;

      // Not a hang: avrdude's own retries on a busy port take seconds, and the
      // server's 180 s timeout would mean it waited for something that never came.
      expect(elapsed).toBeLessThan(60_000);
      expect(upload.ok).toBe(false);
      expect(upload.error?.code, upload.text).toBe('PORT_BUSY_EXTERNAL');
      // "Naming the holder": the user is told what to close, not just that
      // something somewhere has the port.
      expect(upload.error?.details?.holder, upload.text).toBeDefined();

      tellHuman(`Close the Arduino IDE serial monitor on ${PORT} now.`);
      await waitFor('the serial monitor to release the port', async () => {
        return (await portHolderCode()) === undefined;
      });
    },
    INTERACTIVE_STEP_TIMEOUT_MS,
  );

  it(
    '9. unplugging mid-session reports SERIAL_DISCONNECTED and leaves no lock behind',
    async ({ skip }) => {
      if (!INTERACTIVE) skip(NOT_INTERACTIVE);
      const { server, lockDir } = harness();

      const opened = await server.callOk<{ session?: SessionInfo }>('serial_open', {
        port: PORT,
        baud: BAUD,
      });
      const id = opened.session?.sessionId;
      expect(id).toBeDefined();
      if (!id) return;
      sessionId = id;
      const banner = await readUntil(id, BANNER, { timeoutMs: 10_000 });
      expect(banner.matched).toBeDefined();

      tellHuman(`Unplug the board on ${PORT} from USB now.`);
      // A pattern that never matches, so each read returns only when the wait
      // ends or the session stops being open.
      const read = await readUntil(id, '^(?!)$', {
        sinceCursor: banner.cursor,
        timeoutMs: HUMAN_TIMEOUT_MS,
      });
      expect(read.state, 'the session should notice the board went away').toBe('error');
      expect(read.events).toContain('disconnected');

      const write = await server.call('serial_write', {
        sessionId: id,
        data: 'ping',
        confirm: true,
      });
      expect(write.ok).toBe(false);
      expect(write.error?.code, write.text).toBe('SERIAL_DISCONNECTED');

      // A lock file left behind would make the next upload or monitor on this
      // port report it busy until it went stale.
      const locks = await fs.readdir(lockDir).catch(() => [] as string[]);
      expect(locks.filter((name) => name.endsWith('.lock'))).toEqual([]);

      await server.call('serial_close', { sessionId: id });
      sessionId = undefined;

      tellHuman(`Plug the board back in so that it returns as ${PORT}.`);
      await waitFor(`${PORT} to reappear`, async () => {
        const data = await server.callOk<{ ports: PortEntry[] }>('port_list', { refresh: true });
        return data.ports.some((p) => samePort(p.path, PORT));
      });
      // Re-enumeration can briefly lag the port appearing in the list.
      await waitFor(`${PORT} to open again`, async () => (await portHolderCode()) === undefined);
    },
    INTERACTIVE_STEP_TIMEOUT_MS,
  );
});
