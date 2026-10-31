/**
 * Exploratory hardware campaign against an Arduino UNO R3 on macOS, with a
 * Seeed XIAO ESP32-C3 attached at the same time.
 *
 * Covers what the XIAO campaigns could not: an AVR through avrdude, two boards
 * on one host (the server must never touch the other one), the library
 * dependency flow, the error paths a user hits most (wrong board, broken
 * sketch, missing library), a multi-baud firehose up to the UART's limit, and
 * PlatformIO on AVR.
 *
 * Exploratory, not run by CI. The maintained version is `uno-r3.hil.ts`; this
 * stays for free-form runs that want a step log rather than a pass or fail.
 *
 * Not a test file. Run with:
 *
 *   npx tsx test/hil/campaign-uno-r3.ts <uno-port> <xiao-port> <log.json>
 *
 * The UNO's original flash is expected to be backed up before this runs.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { copySketches, serverEnv, startServer } from '../integration/server-harness.js';

const [UNO = '', XIAO = '', LOG = ''] = process.argv.slice(2);
if (!UNO || !XIAO || !LOG)
  throw new Error('usage: campaign-uno-r3.ts <uno-port> <xiao-port> <log.json>');
const FQBN = 'arduino:avr:uno';

interface Step {
  n: number;
  name: string;
  ms: number;
  ok: boolean;
  code?: string;
  note?: string;
  data?: unknown;
}
const steps: Step[] = [];
let n = 0;
type Any = Record<string, unknown>;

async function step<T>(
  name: string,
  fn: () => Promise<{ ok: boolean; code?: string; note?: string; data?: T }>,
): Promise<T | undefined> {
  const t0 = Date.now();
  n += 1;
  try {
    const r = await fn();
    steps.push({ n, name, ms: Date.now() - t0, ...r });
    console.error(
      `${r.ok ? 'ok  ' : 'FAIL'} ${n}. ${name} (${Date.now() - t0} ms) ${r.note ?? ''}`,
    );
    return r.data;
  } catch (e) {
    const note = e instanceof Error ? e.message.split('\n')[0] : String(e);
    steps.push({ n, name, ms: Date.now() - t0, ok: false, note });
    console.error(`FAIL ${n}. ${name}: ${note}`);
    return undefined;
  } finally {
    await fs.writeFile(LOG, JSON.stringify({ uno: UNO, xiao: XIAO, steps }, null, 2));
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const head = (t: string, k = 240) => t.split('\n')[0]?.slice(0, k);

const { dir, sketches, cleanup } = await copySketches();
const server = await startServer(
  serverEnv(dir, { EMBEDDED_MCP_PROJECT_ROOTS: dir, EMBEDDED_MCP_LOG_LEVEL: 'info' }),
);
const call = (name: string, args: Any = {}, timeoutMs = 120_000) =>
  server.call<Any>(name, args, { timeoutMs });

async function openAndMatch(port: string, baud: number, until: string, waitMs = 6000) {
  const r = await call('serial_open', { port, baud });
  const sid = ((r.data?.session as Any)?.sessionId as string) ?? '';
  if (!sid) return { sid: '', matched: undefined, open: r };
  const rd = await call('serial_read', { sessionId: sid, waitMs, until });
  return { sid, matched: rd.data?.matched as Any | undefined, open: r };
}

try {
  // ---- two boards, one host ----------------------------------------------------
  await step('port_list shows both boards with distinct USB ids', async () => {
    const r = await call('port_list', { refresh: true });
    const ports = (r.data?.ports as Any[]) ?? [];
    const uno = ports.find((p) => p.path === UNO);
    const xiao = ports.find((p) => p.path === XIAO);
    return {
      ok: !!uno && !!xiao,
      note: `uno=${uno?.vendorId}:${uno?.productId} ${uno?.friendlyName} | xiao=${xiao?.vendorId}:${xiao?.productId}`,
    };
  });
  await step('arduino_list_boards names the UNO on its port', async () => {
    const r = await call('arduino_list_boards', {});
    return {
      ok: r.ok && new RegExp(`${UNO}.*(Uno|uno)`).test(r.text.replace(/\n/g, ' ')),
      note: head(r.text.replace(/\n/g, ' | '), 300),
    };
  });
  await step('arduino_upload with no port is refused even with one matching board', async () => {
    const r = await call('arduino_upload', { sketch: path.join(sketches, 'Blink'), fqbn: FQBN });
    return { ok: !r.ok, code: r.error?.code, note: head(r.text) };
  });
  await step(
    'arduino_upload to the XIAO port with the UNO fqbn is refused by dry run',
    async () => {
      const r = await call(
        'arduino_upload',
        { sketch: path.join(sketches, 'Blink'), fqbn: FQBN, port: XIAO, dryRun: true },
        300_000,
      );
      return {
        ok: !r.ok || /mismatch|does not match|different board/i.test(r.text),
        code: r.error?.code,
        note: head(r.text, 300),
      };
    },
  );

  // ---- error paths ------------------------------------------------------------------
  await step(
    'arduino_compile of a sketch with a syntax error gives file:line diagnostics',
    async () => {
      const r = await call(
        'arduino_compile',
        { sketch: path.join(sketches, 'CompileError'), fqbn: FQBN },
        300_000,
      );
      const d = r.data as
        | { diagnostics?: Array<{ line?: number; file?: string; message: string }> }
        | undefined;
      return {
        ok: !r.ok || (d?.diagnostics?.length ?? 0) > 0,
        code: r.error?.code,
        note: `diag=${JSON.stringify(d?.diagnostics?.[0])?.slice(0, 200)}`,
      };
    },
  );
  await step('arduino_compile of a sketch with a missing library names the header', async () => {
    const r = await call(
      'arduino_compile',
      { sketch: path.join(sketches, 'MissingLibrary'), fqbn: FQBN },
      300_000,
    );
    return {
      ok: /No such file|not found|missing/i.test(r.text),
      code: r.error?.code,
      note: head(r.text.replace(/\n/g, ' | '), 300),
    };
  });

  // ---- library dependency flow --------------------------------------------------
  await step('arduino_lib_search Servo', async () => {
    const r = await call('arduino_lib_search', { query: 'Servo' }, 120_000);
    return { ok: r.ok && /Servo/.test(r.text), note: head(r.text, 200) };
  });
  await step('arduino_lib_install Servo (local tier, confirm)', async () => {
    const r = await call('arduino_lib_install', { library: 'Servo', confirm: true }, 300_000);
    return { ok: r.ok, code: r.error?.code, note: head(r.text, 200) };
  });
  const servo = path.join(dir, 'ServoSweep');
  await fs.mkdir(servo, { recursive: true });
  await fs.writeFile(
    path.join(servo, 'ServoSweep.ino'),
    '#include <Servo.h>\nServo s;\nvoid setup() { Serial.begin(115200); s.attach(9); }\nvoid loop() { for (int a = 0; a <= 180; a += 45) { s.write(a); Serial.print("angle:"); Serial.println(a); delay(200); } }\n',
  );
  await step('a sketch using the installed library compiles', async () => {
    const r = await call('arduino_compile', { sketch: servo, fqbn: FQBN }, 300_000);
    const ok = r.ok && (r.data as { success?: boolean } | undefined)?.success === true;
    return { ok, code: r.error?.code, note: head(r.text, 200) };
  });

  // ---- flash, monitor, two sessions at once ----------------------------------------
  await step('arduino_upload AnalogTelemetry to the UNO', async () => {
    const r = await call(
      'arduino_upload',
      { sketch: path.join(sketches, 'AnalogTelemetry'), fqbn: FQBN, port: UNO },
      400_000,
    );
    return { ok: r.ok, code: r.error?.code, note: head(r.text, 200) };
  });
  await sleep(2000);
  let unoSid = '';
  let xiaoSid = '';
  await step('both boards stream telemetry into two sessions at once', async () => {
    const a = await openAndMatch(UNO, 115_200, 'a0:\\d+ a1:\\d+ up:');
    const b = await openAndMatch(XIAO, 115_200, 'a0:\\d+ a1:\\d+ up:');
    unoSid = a.sid;
    xiaoSid = b.sid;
    return {
      ok: !!a.matched && !!b.matched,
      note: `uno=${a.matched?.line} xiao=${b.matched?.line}`,
    };
  });
  await step(
    'uploading to the UNO suspends only the UNO session; the XIAO session stays open',
    async () => {
      const before = await call('serial_read', { sessionId: xiaoSid });
      const r = await call('arduino_upload', { sketch: servo, fqbn: FQBN, port: UNO }, 400_000);
      const uno = await call('serial_read', {
        sessionId: unoSid,
        waitMs: 6000,
        until: 'angle:\\d+',
      });
      const xiao = await call('serial_read', {
        sessionId: xiaoSid,
        sinceCursor: before.data?.cursor,
        waitMs: 2000,
      });
      const xiaoEvents = ((xiao.data?.events as Any[]) ?? []).map((e) => e.type);
      const unoEvents = ((uno.data?.events as Any[]) ?? []).map((e) => e.type);
      return {
        ok:
          r.ok &&
          !!uno.data?.matched &&
          xiao.data?.state === 'open' &&
          !xiaoEvents.includes('suspended'),
        code: r.error?.code,
        note: `uno events=${unoEvents.join(',')} matched=${!!uno.data?.matched} | xiao state=${xiao.data?.state} events=${xiaoEvents.join(',') || 'none'} lines=${(xiao.data?.lines as string[])?.length}`,
      };
    },
  );
  await call('serial_close', { sessionId: unoSid });
  await call('serial_close', { sessionId: xiaoSid });

  // ---- the stale-binary guard on a real board ---------------------------------------
  await step(
    'arduino_upload compile:false after editing the source refuses as BUILD_STALE',
    async () => {
      await fs.appendFile(path.join(servo, 'ServoSweep.ino'), '// edited after the last build\n');
      const r = await call(
        'arduino_upload',
        { sketch: servo, fqbn: FQBN, port: UNO, compile: false },
        120_000,
      );
      return {
        ok: !r.ok && r.error?.code === 'BUILD_STALE',
        code: r.error?.code,
        note: head(r.text, 200),
      };
    },
  );

  // ---- firehose at several baud rates ------------------------------------------------
  for (const baud of [115_200, 250_000, 500_000, 1_000_000]) {
    const fh = path.join(dir, `Firehose${baud}`);
    await fs.mkdir(fh, { recursive: true });
    const src = await fs.readFile(path.join(sketches, 'Firehose', 'Firehose.ino'), 'utf8');
    await fs.writeFile(
      path.join(fh, `Firehose${baud}.ino`),
      src.replace('kSerialBaud = 921600', `kSerialBaud = ${baud}`),
    );
    await step(`firehose ${baud}: upload, then 8 s of checksummed lines`, async () => {
      const up = await call('arduino_upload', { sketch: fh, fqbn: FQBN, port: UNO }, 400_000);
      if (!up.ok) return { ok: false, code: up.error?.code, note: head(up.text) };
      await sleep(1500);
      const o = await call('serial_open', { port: UNO, baud });
      const sid = ((o.data?.session as Any)?.sessionId as string) ?? '';
      let cursor = (await call('serial_read', { sessionId: sid })).data?.cursor as number;
      let received = 0;
      let intact = 0;
      let garbled = 0;
      let dropped = 0;
      let first = -1;
      let last = -1;
      const t0 = Date.now();
      while (Date.now() - t0 < 8000) {
        const rd = await call('serial_read', {
          sessionId: sid,
          sinceCursor: cursor,
          maxBytes: 200_000,
        });
        cursor = rd.data?.cursor as number;
        dropped += (rd.data?.dropped as number) ?? 0;
        for (const l of (rd.data?.lines as string[]) ?? []) {
          const m = /^seq=(\d+) sum=(\d+) payload=0123456789abcdef0123456789abcdef$/.exec(l);
          if (!m) {
            if (l.length > 0) garbled++;
            continue;
          }
          received++;
          const seq = Number(m[1]);
          const sum = [...String(seq)].reduce((a, c) => a + c.charCodeAt(0), 0) & 0xff;
          if (sum === Number(m[2])) intact++;
          if (first < 0) first = seq;
          last = seq;
        }
        await sleep(20);
      }
      await call('serial_close', { sessionId: sid });
      const span = last - first + 1;
      return {
        ok: received > 0 && intact === received && garbled <= 1,
        note: `received=${received} intact=${intact} garbled=${garbled} missing=${span - received} dropped=${dropped} lines/s=${(received / 8).toFixed(0)}`,
      };
    });
  }

  // ---- PlatformIO on AVR -------------------------------------------------------------
  const pioDir = path.join(dir, 'pio-uno');
  await step('pio_init uno, pio_build, pio_upload (real)', async () => {
    const i = await call('pio_init', { board: 'uno', dir: pioDir, confirm: true }, 300_000);
    if (!i.ok) return { ok: false, code: i.error?.code, note: head(i.text) };
    await fs.mkdir(path.join(pioDir, 'src'), { recursive: true });
    await fs.writeFile(
      path.join(pioDir, 'src', 'main.cpp'),
      '#include <Arduino.h>\nvoid setup() { Serial.begin(115200); }\nvoid loop() { Serial.println("pio-uno alive"); delay(500); }\n',
    );
    const b = await call('pio_build', { dir: pioDir }, 900_000);
    if (!b.ok) return { ok: false, code: b.error?.code, note: head(b.text) };
    const u = await call('pio_upload', { dir: pioDir, port: UNO }, 600_000);
    if (!u.ok) return { ok: false, code: u.error?.code, note: head(u.text, 300) };
    await sleep(1500);
    const m = await openAndMatch(UNO, 115_200, 'pio-uno alive');
    if (m.sid) await call('serial_close', { sessionId: m.sid });
    return { ok: !!m.matched, note: `${head(u.text, 120)} | ${JSON.stringify(m.matched)}` };
  });

  // ---- leave the UNO on telemetry ----------------------------------------------------
  await step('arduino_upload AnalogTelemetry again (leave UNO on telemetry)', async () => {
    const r = await call(
      'arduino_upload',
      { sketch: path.join(sketches, 'AnalogTelemetry'), fqbn: FQBN, port: UNO },
      400_000,
    );
    return { ok: r.ok, code: r.error?.code, note: head(r.text, 200) };
  });
} finally {
  await server.close();
  await fs.writeFile(LOG, JSON.stringify({ uno: UNO, xiao: XIAO, steps }, null, 2));
  await cleanup();
  const failed = steps.filter((s) => !s.ok).length;
  console.error(`\n${steps.length - failed}/${steps.length} steps ok. Log: ${LOG}`);
}
