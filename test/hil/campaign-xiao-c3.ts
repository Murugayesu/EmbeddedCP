/**
 * Exploratory hardware campaign against a Seeed XIAO ESP32-C3 on macOS.
 *
 * Exploratory, not run by CI. The maintained version is `xiao-c3.hil.ts`; this
 * stays for free-form runs that want a step log rather than a pass or fail.
 *
 * Not a test file (no project includes it). It drives the built server over
 * stdio exactly as a client would and writes a step-by-step log, so each real
 * behaviour can be turned into a `test/hil` case or a doc statement with
 * evidence rather than from memory. Run with:
 *
 *   npx tsx test/hil/campaign-xiao-c3.ts /dev/cu.usbmodem101 <log.json>
 *
 * It flashes the board several times. The board's original flash is expected
 * to be backed up before this runs.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { copySketches, serverEnv, startServer } from '../integration/server-harness.js';

const PORT = process.argv[2] ?? '';
const LOG = process.argv[3] ?? '';
if (!PORT || !LOG) throw new Error('usage: campaign-xiao-c3.ts <port> <log.json>');
const FQBN = 'esp32:esp32:XIAO_ESP32C3';
const BOOT_APP0 = path.join(
  process.env.HOME ?? '',
  'Library/Arduino15/packages/esp32/hardware/esp32/3.0.5/tools/partitions/boot_app0.bin',
);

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
    await fs.writeFile(LOG, JSON.stringify({ port: PORT, fqbn: FQBN, steps }, null, 2));
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const { dir, sketches, cleanup } = await copySketches();
const server = await startServer(
  serverEnv(dir, { EMBEDDED_MCP_PROJECT_ROOTS: dir, EMBEDDED_MCP_LOG_LEVEL: 'info' }),
);

type Any = Record<string, unknown>;
const call = (name: string, args: Any = {}, timeoutMs = 120_000) =>
  server.call<Any>(name, args, { timeoutMs });

try {
  // ---- discovery -----------------------------------------------------------
  await step('port_list shows the C3 with USB ids', async () => {
    const r = await call('port_list', { refresh: true });
    const ports = (r.data?.ports as Any[]) ?? [];
    const me = ports.find((p) => p.path === PORT);
    return {
      ok: r.ok && !!me,
      code: r.error?.code,
      note: me
        ? `${me.vendorId}:${me.productId} ${me.friendlyName} chip=${me.chip}`
        : r.text.slice(0, 200),
      data: me,
    };
  });
  await step('board_find by USB id 303a:1001', async () => {
    const r = await call('board_find', { query: '303a:1001' });
    return {
      ok: r.ok,
      code: r.error?.code,
      note: r.text.split('\n')[0]?.slice(0, 160),
      data: r.data,
    };
  });
  await step('board_find by name "xiao c3"', async () => {
    const r = await call('board_find', { query: 'xiao c3' });
    return { ok: r.ok, code: r.error?.code, note: r.text.split('\n')[0]?.slice(0, 160) };
  });
  await step('embedded_doctor with the board attached', async () => {
    const r = await call('embedded_doctor', {});
    return {
      ok: r.ok,
      note: r.text
        .split('\n')
        .find((l) => /Connected boards/.test(l))
        ?.trim(),
    };
  });

  // ---- esptool: identify -----------------------------------------------------
  await step('esp_chip_info refuses dryRun', async () => {
    const r = await call('esp_chip_info', { port: PORT, dryRun: true });
    return {
      ok: !r.ok,
      code: r.error?.code,
      note: r.text.split('\n')[0]?.slice(0, 200),
    };
  });
  await step('esp_chip_info identifies the C3 (default reset)', async () => {
    const r = await call('esp_chip_info', { port: PORT });
    return {
      ok: r.ok,
      code: r.error?.code,
      note: r.text.split('\n').slice(0, 3).join(' | ').slice(0, 300),
      data: r.data,
    };
  });

  // ---- Arduino build, then esp_flash with raw images -----------------------
  const build = await step('arduino_compile AnalogTelemetry for the C3', async () => {
    const r = await call(
      'arduino_compile',
      { sketch: path.join(sketches, 'AnalogTelemetry'), fqbn: FQBN },
      330_000,
    );
    const d = r.data as
      | { success?: boolean; buildPath?: string; binaries?: Array<{ path: string }> }
      | undefined;
    return {
      ok: r.ok && d?.success === true,
      code: r.error?.code,
      note: `build=${d?.buildPath} bins=${d?.binaries?.length}`,
      data: d,
    };
  });
  const bp = (build as { buildPath?: string } | undefined)?.buildPath;
  const images = bp
    ? [
        { offset: '0x0', path: path.join(bp, 'AnalogTelemetry.ino.bootloader.bin') },
        { offset: '0x8000', path: path.join(bp, 'AnalogTelemetry.ino.partitions.bin') },
        { offset: '0xe000', path: BOOT_APP0 },
        { offset: '0x10000', path: path.join(bp, 'AnalogTelemetry.ino.bin') },
      ]
    : [];
  await step('esp_flash images outside the project roots is refused', async () => {
    const r = await call('esp_flash', { port: PORT, images, confirm: true, dryRun: true });
    return { ok: !r.ok, code: r.error?.code, note: r.text.split('\n')[0]?.slice(0, 200) };
  });
  // Copy the images into the project root, where a user's own build would be.
  const imgDir = path.join(dir, 'images');
  await fs.mkdir(imgDir, { recursive: true });
  const inRoot: Array<{ offset: string; path: string }> = [];
  for (const im of images) {
    const dest = path.join(imgDir, path.basename(im.path));
    await fs.copyFile(im.path, dest);
    inRoot.push({ offset: im.offset, path: dest });
  }
  await step('esp_flash images dryRun shows the esptool command', async () => {
    const r = await call('esp_flash', { port: PORT, images: inRoot, dryRun: true });
    return {
      ok: r.ok,
      code: r.error?.code,
      note: r.text.split('\n').slice(0, 2).join(' | ').slice(0, 300),
      data: r.data,
    };
  });
  await step('esp_flash images without confirm is refused', async () => {
    const r = await call('esp_flash', { port: PORT, images: inRoot });
    return { ok: !r.ok, code: r.error?.code, note: r.text.split('\n')[0]?.slice(0, 200) };
  });
  await step('esp_flash writes the four Arduino images (real)', async () => {
    const r = await call('esp_flash', { port: PORT, images: inRoot, confirm: true }, 300_000);
    return {
      ok: r.ok,
      code: r.error?.code,
      note: r.text.split('\n').slice(0, 2).join(' | ').slice(0, 300),
      data: r.data,
    };
  });

  // ---- serial: the telemetry stream -----------------------------------------
  await sleep(1500);
  let sid = '';
  await step('serial_open 115200 with reset, telemetry lines appear', async () => {
    const r = await call('serial_open', { port: PORT, baud: 115_200, label: 'telemetry' });
    sid = ((r.data?.session as Any)?.sessionId as string) ?? '';
    if (!sid) return { ok: false, code: r.error?.code, note: r.text.slice(0, 200) };
    const rd = await call('serial_read', {
      sessionId: sid,
      waitMs: 5000,
      until: 'a0:\\d+ a1:\\d+ up:',
    });
    const lines = (rd.data?.lines as string[]) ?? [];
    return {
      ok: rd.ok && !!rd.data?.matched,
      note: `first=${lines[0]?.slice(0, 60)} matched=${JSON.stringify(rd.data?.matched)}`.slice(
        0,
        300,
      ),
    };
  });
  await step('ten seconds of telemetry: rate and integrity', async () => {
    const start = await call('serial_read', { sessionId: sid });
    let cursor = start.data?.cursor as number;
    const all: string[] = [];
    let dropped = 0;
    const t0 = Date.now();
    while (Date.now() - t0 < 10_000) {
      const rd = await call('serial_read', { sessionId: sid, sinceCursor: cursor, waitMs: 1000 });
      cursor = rd.data?.cursor as number;
      all.push(...((rd.data?.lines as string[]) ?? []));
      dropped += (rd.data?.dropped as number) ?? 0;
    }
    const good = all.filter((l) => /^a0:\d+ a1:\d+ up:\d+\.\d$/.test(l)).length;
    return {
      ok: good > 80 && dropped === 0,
      note: `lines=${all.length} wellFormed=${good} dropped=${dropped} rate=${(all.length / 10).toFixed(1)}/s`,
    };
  });
  await step('serial_write ping -> pong on the telemetry sketch', async () => {
    const before = await call('serial_read', { sessionId: sid });
    await call('serial_write', { sessionId: sid, data: 'ping', confirm: true });
    const rd = await call('serial_read', {
      sessionId: sid,
      sinceCursor: before.data?.cursor,
      waitMs: 3000,
      until: '^pong$',
    });
    return { ok: !!rd.data?.matched, note: JSON.stringify(rd.data?.matched) };
  });
  await step('esp_chip_info while the session is open pauses and resumes it', async () => {
    const r = await call('esp_chip_info', { port: PORT });
    const rd = await call('serial_read', { sessionId: sid, waitMs: 6000, until: 'a0:' });
    const events = (rd.data?.events as Any[]) ?? [];
    return {
      ok: r.ok && !!rd.data?.matched,
      code: r.error?.code,
      note: `state=${rd.data?.state} events=${events.map((e) => e.type).join(',')}`.slice(0, 200),
    };
  });
  await step('serial_list shows the session', async () => {
    const r = await call('serial_list', {});
    return {
      ok: r.ok && ((r.data?.sessions as Any[]) ?? []).some((s) => s.sessionId === sid),
      note: r.text.split('\n')[0]?.slice(0, 160),
    };
  });
  await step('serial_close', async () => {
    const r = await call('serial_close', { sessionId: sid });
    return { ok: r.ok, code: r.error?.code };
  });
  await step(
    'serial_open with dtr:false still resets a USB-Serial-JTAG board, and says so',
    async () => {
      const r = await call('serial_open', {
        port: PORT,
        baud: 115_200,
        dtr: false,
        rts: false,
        label: 'no-reset',
      });
      const s = ((r.data?.session as Any)?.sessionId as string) ?? '';
      if (!s) return { ok: false, code: r.error?.code, note: r.text.slice(0, 200) };
      const rd = await call('serial_read', {
        sessionId: s,
        waitMs: 4000,
        until: 'up:(\\d+\\.\\d)',
      });
      const up = Number.parseFloat(
        (rd.data?.matched as Any)?.line?.toString().match(/up:(\d+\.\d)/)?.[1] ?? 'NaN',
      );
      await call('serial_close', { sessionId: s });
      // Seen on the XIAO: the host open resets the chip whatever DTR says, so the
      // honest report is resetLikely true with a reason, and a small uptime.
      return {
        ok: Number.isFinite(up) && up < 15 && r.data?.resetLikely === true,
        note: `uptime=${up}s resetLikely=${r.data?.resetLikely} reason=${r.data?.resetReason}`,
      };
    },
  );

  // ---- throughput: Firehose at 921600 ---------------------------------------
  await step('arduino_upload Firehose (921600 baud sketch) via arduino_upload', async () => {
    const r = await call(
      'arduino_upload',
      { sketch: path.join(sketches, 'Firehose'), fqbn: FQBN, port: PORT },
      400_000,
    );
    return { ok: r.ok, code: r.error?.code, note: r.text.split('\n')[0]?.slice(0, 200) };
  });
  await sleep(1500);
  await step('firehose: 10 s at 921600, count received, intact and missing lines', async () => {
    const r = await call('serial_open', { port: PORT, baud: 921_600, label: 'firehose' });
    const s = ((r.data?.session as Any)?.sessionId as string) ?? '';
    if (!s) return { ok: false, code: r.error?.code, note: r.text.slice(0, 200) };
    let cursor = (await call('serial_read', { sessionId: s })).data?.cursor as number;
    let received = 0;
    let intact = 0;
    let dropped = 0;
    let bytes = 0;
    let first = -1;
    let last = -1;
    const t0 = Date.now();
    while (Date.now() - t0 < 10_000) {
      const rd = await call('serial_read', {
        sessionId: s,
        sinceCursor: cursor,
        maxBytes: 200_000,
      });
      const lines = (rd.data?.lines as string[]) ?? [];
      cursor = rd.data?.cursor as number;
      dropped += (rd.data?.dropped as number) ?? 0;
      for (const l of lines) {
        bytes += l.length + 1;
        const m = /^seq=(\d+) sum=(\d+) payload=0123456789abcdef0123456789abcdef$/.exec(l);
        if (!m) continue;
        received++;
        const seq = Number(m[1]);
        const sum = [...String(seq)].reduce((a, c) => a + c.charCodeAt(0), 0) & 0xff;
        if (sum === Number(m[2])) intact++;
        if (first < 0) first = seq;
        last = seq;
      }
      if (lines.length === 0) await sleep(20);
    }
    await call('serial_write', { sessionId: s, data: 'stop', confirm: true });
    const tail = await call('serial_read', {
      sessionId: s,
      sinceCursor: cursor,
      waitMs: 2000,
      until: '^stopped$',
    });
    await call('serial_close', { sessionId: s });
    const expected = last - first + 1;
    return {
      ok: received > 0 && intact === received,
      note: `received=${received} intact=${intact} seqSpan=${expected} missing=${expected - received} droppedBytes=${dropped} kB/s=${(bytes / 10 / 1024).toFixed(1)} stopped=${!!tail.data?.matched}`,
    };
  });

  // ---- leave the board on AnalogTelemetry for the dashboard test -------------
  await step('arduino_upload AnalogTelemetry again (leave board on telemetry)', async () => {
    const r = await call(
      'arduino_upload',
      { sketch: path.join(sketches, 'AnalogTelemetry'), fqbn: FQBN, port: PORT },
      400_000,
    );
    return { ok: r.ok, code: r.error?.code, note: r.text.split('\n')[0]?.slice(0, 200) };
  });
} finally {
  await server.close();
  await fs.writeFile(LOG, JSON.stringify({ port: PORT, fqbn: FQBN, steps }, null, 2));
  await cleanup();
  const failed = steps.filter((s) => !s.ok).length;
  console.error(`\n${steps.length - failed}/${steps.length} steps ok. Log: ${LOG}`);
}
