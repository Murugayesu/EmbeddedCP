/**
 * Phase 2 of the exploratory XIAO ESP32-C3 campaign: every adapter that can
 * reach this board apart from Arduino. PlatformIO build and upload, probe-rs
 * over the chip's own USB-JTAG, a full erase, MicroPython through esp_flash and
 * mpremote, then back to the Arduino telemetry sketch through esp_flash.
 *
 * Exploratory, not run by CI. The maintained version is
 * `xiao-c3-adapters.hil.ts`; this stays for free-form runs that want a step log
 * rather than a pass or fail.
 *
 * Not a test file. Run with:
 *
 *   npx tsx test/hil/campaign-xiao-c3-phase2.ts /dev/cu.usbmodem101 <log.json> <mpy-firmware.bin> <arduino-images-dir>
 *
 * <arduino-images-dir> holds the four Arduino images (bootloader, partitions,
 * boot_app0, app) from phase 1, so the board ends where the dashboard test
 * expects it. The board's original flash is expected to be backed up.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { copySketches, serverEnv, startServer } from '../integration/server-harness.js';

const [PORT = '', LOG = '', MPY_BIN = '', IMAGES_DIR = ''] = process.argv.slice(2);
if (!PORT || !LOG || !MPY_BIN || !IMAGES_DIR) {
  throw new Error('usage: phase2 <port> <log.json> <mpy-firmware.bin> <arduino-images-dir>');
}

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
    await fs.writeFile(LOG, JSON.stringify({ port: PORT, steps }, null, 2));
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const head = (t: string, k = 220) => t.split('\n')[0]?.slice(0, k);

const { dir, cleanup } = await copySketches();
const server = await startServer(
  serverEnv(dir, {
    EMBEDDED_MCP_PROJECT_ROOTS: dir,
    EMBEDDED_MCP_LOG_LEVEL: 'info',
    EMBEDDED_MCP_ALLOW_MASS_ERASE: '1',
  }),
);
const call = (name: string, args: Any = {}, timeoutMs = 120_000) =>
  server.call<Any>(name, args, { timeoutMs });

try {
  // ---- PlatformIO ------------------------------------------------------------
  const pioDir = path.join(dir, 'pio-xiao');
  await step('pio_boards finds the XIAO ESP32-C3', async () => {
    const r = await call('pio_boards', { query: 'xiao esp32c3' }, 180_000);
    return {
      ok: r.ok && /seeed_xiao_esp32c3/.test(r.text),
      code: r.error?.code,
      note: head(r.text),
    };
  });
  await step('pio_init creates a project for seeed_xiao_esp32c3', async () => {
    const r = await call(
      'pio_init',
      { board: 'seeed_xiao_esp32c3', dir: pioDir, confirm: true },
      300_000,
    );
    return { ok: r.ok, code: r.error?.code, note: head(r.text) };
  });
  await fs.mkdir(path.join(pioDir, 'src'), { recursive: true });
  await fs.writeFile(
    path.join(pioDir, 'src', 'main.cpp'),
    '#include <Arduino.h>\nvoid setup() { Serial.begin(115200); }\nvoid loop() { Serial.println("pio-xiao-c3 alive"); delay(500); }\n',
  );
  await step('pio_build builds it (first build downloads the platform)', async () => {
    const r = await call('pio_build', { dir: pioDir }, 900_000);
    return { ok: r.ok, code: r.error?.code, note: head(r.text) };
  });
  await step('pio_upload without a port is refused', async () => {
    const r = await call('pio_upload', { dir: pioDir });
    return { ok: !r.ok, code: r.error?.code, note: head(r.text) };
  });
  await step('pio_upload dryRun shows the plan', async () => {
    const r = await call('pio_upload', { dir: pioDir, port: PORT, dryRun: true }, 300_000);
    return { ok: r.ok, code: r.error?.code, note: head(r.text, 300) };
  });
  await step('pio_upload flashes the board (real; first ever pio_upload write)', async () => {
    const r = await call('pio_upload', { dir: pioDir, port: PORT }, 600_000);
    return { ok: r.ok, code: r.error?.code, note: head(r.text, 300) };
  });
  await sleep(1500);
  await step('serial shows the PlatformIO firmware running', async () => {
    const r = await call('serial_open', { port: PORT, baud: 115_200 });
    const sid = ((r.data?.session as Any)?.sessionId as string) ?? '';
    if (!sid) return { ok: false, code: r.error?.code, note: head(r.text) };
    const rd = await call('serial_read', {
      sessionId: sid,
      waitMs: 5000,
      until: 'pio-xiao-c3 alive',
    });
    await call('serial_close', { sessionId: sid });
    return { ok: !!rd.data?.matched, note: JSON.stringify(rd.data?.matched) };
  });

  // ---- probe-rs over the built-in USB-JTAG ------------------------------------
  const probes = await step('probe_list sees the C3 USB-JTAG as a probe', async () => {
    const r = await call('probe_list', { refresh: true });
    return { ok: r.ok, code: r.error?.code, note: head(r.text, 300), data: r.data };
  });
  const probeList = ((probes as Any | undefined)?.probes as Any[]) ?? [];
  const sel = probeList[0]
    ? `${probeList[0].vendorId}:${probeList[0].productId}:${probeList[0].serial ?? ''}`.replace(
        /:$/,
        '',
      )
    : undefined;
  const probeArg = probeList[0]?.serial
    ? { probe: String(probeList[0].serial) }
    : sel
      ? { probe: sel }
      : {};
  await step('probe_info reads the chip over JTAG', async () => {
    const r = await call('probe_info', { ...probeArg, chip: 'esp32c3', protocol: 'jtag' }, 120_000);
    return { ok: r.ok, code: r.error?.code, note: head(r.text, 300), data: r.data };
  });
  await step('probe_reset (core) restarts the firmware', async () => {
    const r = await call(
      'probe_reset',
      { ...probeArg, chip: 'esp32c3', protocol: 'jtag', method: 'core' },
      120_000,
    );
    return { ok: r.ok, code: r.error?.code, note: head(r.text, 300) };
  });

  // ---- erase, then MicroPython -------------------------------------------------
  await step('esp_erase_flash without confirm is refused', async () => {
    const r = await call('esp_erase_flash', { port: PORT });
    return { ok: !r.ok, code: r.error?.code, note: head(r.text) };
  });
  await step('esp_erase_flash dryRun', async () => {
    const r = await call('esp_erase_flash', { port: PORT, dryRun: true });
    return { ok: r.ok, code: r.error?.code, note: head(r.text, 300) };
  });
  await step('esp_erase_flash (real, whole chip)', async () => {
    const r = await call('esp_erase_flash', { port: PORT, confirm: true }, 300_000);
    return { ok: r.ok, code: r.error?.code, note: head(r.text, 300) };
  });
  await sleep(1000);
  await step('after erase: serial is silent (no firmware)', async () => {
    const r = await call('serial_open', { port: PORT, baud: 115_200 });
    const sid = ((r.data?.session as Any)?.sessionId as string) ?? '';
    if (!sid) return { ok: false, code: r.error?.code, note: head(r.text) };
    const rd = await call('serial_read', { sessionId: sid, waitMs: 3000 });
    await call('serial_close', { sessionId: sid });
    const lines = (rd.data?.lines as string[]) ?? [];
    return { ok: true, note: `lines=${lines.length} first=${lines[0]?.slice(0, 80) ?? ''}` };
  });
  const mpyInRoot = path.join(dir, 'images', path.basename(MPY_BIN));
  await fs.mkdir(path.dirname(mpyInRoot), { recursive: true });
  await fs.copyFile(MPY_BIN, mpyInRoot);
  await step('esp_flash MicroPython at 0x0 (real)', async () => {
    const r = await call(
      'esp_flash',
      { port: PORT, images: [{ offset: '0x0', path: mpyInRoot }], confirm: true, baud: 460_800 },
      600_000,
    );
    return { ok: r.ok, code: r.error?.code, note: head(r.text, 300) };
  });
  await sleep(3000);
  await step('mpy_info reports the MicroPython build', async () => {
    const r = await call('mpy_info', { port: PORT }, 60_000);
    return { ok: r.ok, code: r.error?.code, note: head(r.text, 300), data: r.data };
  });
  await step('mpy_ls lists the root filesystem', async () => {
    const r = await call('mpy_ls', { port: PORT }, 60_000);
    return { ok: r.ok, code: r.error?.code, note: head(r.text, 300) };
  });
  await step('mpy_run reads the ADC and prints telemetry', async () => {
    const code = [
      'from machine import ADC, Pin',
      'import time',
      'a=ADC(Pin(2)); a.atten(ADC.ATTN_11DB)',
      'for i in range(5):',
      '    print("a0:%d up:%d" % (a.read(), time.ticks_ms()))',
      '    time.sleep_ms(100)',
    ].join('\n');
    const r = await call('mpy_run', { port: PORT, code, timeoutSeconds: 15 }, 60_000);
    return {
      ok: r.ok && /a0:\d+ up:\d+/.test(r.text),
      code: r.error?.code,
      note: head(r.text.replace(/\n/g, ' | '), 300),
    };
  });
  const py = path.join(dir, 'main.py');
  await fs.writeFile(
    py,
    'import time\nn=0\nwhile True:\n    print("mpy main.py tick", n)\n    n+=1\n    time.sleep(1)\n',
  );
  await step('mpy_put main.py with reset, then serial shows it running', async () => {
    const r = await call(
      'mpy_put',
      { port: PORT, source: py, destination: '/main.py', reset: true, confirm: true },
      60_000,
    );
    if (!r.ok) return { ok: false, code: r.error?.code, note: head(r.text) };
    await sleep(1500);
    const o = await call('serial_open', { port: PORT, baud: 115_200, dtr: false, rts: false });
    const sid = ((o.data?.session as Any)?.sessionId as string) ?? '';
    const rd = await call('serial_read', {
      sessionId: sid,
      waitMs: 5000,
      until: 'mpy main.py tick',
    });
    await call('serial_close', { sessionId: sid });
    return { ok: !!rd.data?.matched, note: JSON.stringify(rd.data?.matched) };
  });
  await step('mpy_ls shows main.py', async () => {
    const r = await call('mpy_ls', { port: PORT }, 60_000);
    return { ok: r.ok && /main\.py/.test(r.text), code: r.error?.code, note: head(r.text, 200) };
  });

  // ---- back to Arduino telemetry for the dashboard test ------------------------
  const imgs: Array<[string, string]> = [
    ['0x0', 'AnalogTelemetry.ino.bootloader.bin'],
    ['0x8000', 'AnalogTelemetry.ino.partitions.bin'],
    ['0xe000', 'boot_app0.bin'],
    ['0x10000', 'AnalogTelemetry.ino.bin'],
  ];
  const inRoot: Array<{ offset: string; path: string }> = [];
  for (const [offset, name] of imgs) {
    const dest = path.join(dir, 'images', name);
    await fs.copyFile(path.join(IMAGES_DIR, name), dest);
    inRoot.push({ offset, path: dest });
  }
  await step('esp_erase_flash then esp_flash Arduino telemetry images (restore)', async () => {
    const e = await call('esp_erase_flash', { port: PORT, confirm: true }, 300_000);
    if (!e.ok) return { ok: false, code: e.error?.code, note: head(e.text) };
    const r = await call('esp_flash', { port: PORT, images: inRoot, confirm: true }, 300_000);
    return { ok: r.ok, code: r.error?.code, note: head(r.text, 300) };
  });
  await sleep(1500);
  await step('telemetry sketch is back', async () => {
    const r = await call('serial_open', { port: PORT, baud: 115_200 });
    const sid = ((r.data?.session as Any)?.sessionId as string) ?? '';
    if (!sid) return { ok: false, code: r.error?.code, note: head(r.text) };
    const rd = await call('serial_read', {
      sessionId: sid,
      waitMs: 6000,
      until: 'a0:\\d+ a1:\\d+ up:',
    });
    await call('serial_close', { sessionId: sid });
    return { ok: !!rd.data?.matched, note: JSON.stringify(rd.data?.matched) };
  });
} finally {
  await server.close();
  await fs.writeFile(LOG, JSON.stringify({ port: PORT, steps }, null, 2));
  await cleanup();
  const failed = steps.filter((s) => !s.ok).length;
  console.error(`\n${steps.length - failed}/${steps.length} steps ok. Log: ${LOG}`);
}
