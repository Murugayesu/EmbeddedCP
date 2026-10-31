/**
 * Hardware in the loop: every adapter that can reach a XIAO ESP32-C3 apart from
 * Arduino. PlatformIO build and upload, probe-rs over the chip's own USB-JTAG, a
 * whole-chip erase, MicroPython through esp_flash and mpremote, and then back to
 * the Arduino telemetry sketch through esp_flash.
 *
 * Written from `campaign-xiao-c3-phase2.ts`, the exploratory script that drove
 * these steps by hand. Run on a XIAO ESP32-C3 on macOS on 2026-11-01: 21 steps
 * passed, 1 skipped, and the restore failed, because a whole-chip erase is refused
 * once MicroPython runs. The restore below was rewritten from what then brought
 * that board back by hand, and has not yet run as part of this suite.
 *
 * Opt-in. The `hil` project includes nothing unless `EMBEDDED_MCP_HIL=1`.
 *
 *   EMBEDDED_MCP_HIL=1                 enable the hardware suites
 *   EMBEDDED_MCP_HIL_PORT              the board's port, exactly as port_list shows it
 *   EMBEDDED_MCP_HIL_FQBN              must be esp32:esp32:XIAO_ESP32C3, or the suite skips
 *   EMBEDDED_MCP_HIL_MPY_FIRMWARE      a MicroPython .bin for this board, written at 0x0;
 *                                      without it the MicroPython steps skip
 *   EMBEDDED_MCP_HIL_BOOT_APP0         optional: boot_app0.bin, when it is not in an
 *                                      installed esp32 core
 *
 * WHAT THIS SUITE WRITES. It replaces the firmware with a PlatformIO build,
 * ERASES THE WHOLE FLASH of the chip (bootloader, partition table, application
 * and NVS), writes MicroPython at 0x0 and puts a main.py on its filesystem. The
 * board's original flash must be backed up or expendable: the suite ends by
 * putting the Arduino AnalogTelemetry sketch back, not whatever ran before.
 *
 * WHY THE RESTORE DOES NOT ERASE. Once MicroPython runs, the flasher stub gets no
 * serial data on this native-USB port, and the ROM loader has no erase command, so
 * the erase is impossible. The restore overwrites the four regions through the ROM
 * loader instead, which leaves the rest of the flash as MicroPython left it.
 *
 * WHY IT BUILDS ITS OWN RESTORE IMAGES. The exploratory script took prebuilt
 * images from a directory. This suite builds AnalogTelemetry itself at the start
 * of the erase group, and the real erase, the MicroPython flash and the restore
 * all skip if that did not happen: a board that cannot be put back must not be
 * erased. Without a boot_app0.bin (NO_BOOT_APP0) there are no restore images, so
 * the erase never runs. The PlatformIO upload comes before that step and does
 * replace the sketch.
 *
 * The identity checks run in beforeAll, before any step: the USB id, and then
 * esptool's word on the chip, because that id is shared by every native-USB
 * ESP32-C3, S3, C6 and H2 and this suite erases at 0x0. If either fails, or esptool
 * is missing, it throws and no step runs. That esptool query resets the board once.
 *
 *   EMBEDDED_MCP_HIL=1 EMBEDDED_MCP_HIL_PORT=<port> \
 *     EMBEDDED_MCP_HIL_FQBN=esp32:esp32:XIAO_ESP32C3 \
 *     EMBEDDED_MCP_HIL_MPY_FIRMWARE=<mpy.bin> \
 *     npm run test:hil -- test/hil/xiao-c3-adapters.hil.ts
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Bench, FlashImage, PortRow, ReadData } from './support.js';
import {
  boardGate,
  buildEspImages,
  chooseProbe,
  findBootApp0,
  findPort,
  head,
  mpyFirmwareGate,
  NO_BOOT_APP0,
  openBench,
  pause,
  readHilEnv,
  readUntil,
  requireBoard,
  requireEspTarget,
  toolchainGap,
  withSession,
  XIAO_BOARD,
  XIAO_FQBN,
} from './support.js';

const BAUD = 115_200;
/** The sketch the board is put back to, and the one the dashboard tests expect. */
const RESTORE_SKETCH = 'AnalogTelemetry';
const PIO_ALIVE = 'pio-xiao-c3 alive';
const PIO_MAIN =
  '#include <Arduino.h>\nvoid setup() { Serial.begin(115200); }\nvoid loop() { Serial.println("pio-xiao-c3 alive"); delay(500); }\n';
const TELEMETRY = 'a0:\\d+ a1:\\d+ up:';
const MPY_MAIN_PY =
  'import time\nn=0\nwhile True:\n    print("mpy main.py tick", n)\n    n+=1\n    time.sleep(1)\n';
const MPY_RUN_CODE = [
  'from machine import ADC, Pin',
  'import time',
  'a=ADC(Pin(2)); a.atten(ADC.ATTN_11DB)',
  'for i in range(5):',
  '    print("a0:%d up:%d" % (a.read(), time.ticks_ms()))',
  '    time.sleep_ms(100)',
].join('\n');
/** The C3's own USB-Serial-JTAG, which is what probe-rs sees as a probe. */
const C3_JTAG_SELECTOR = /^303a:1001/i;

interface BuildData {
  success: boolean;
}

interface ExecData {
  executed: boolean;
}

interface ProbeEntry {
  selector: string;
  name: string;
  inaccessible: boolean;
}

interface ProbeListData {
  canList: boolean;
  probes: ProbeEntry[];
}

interface ProbeInfoData {
  detectedChip?: string;
}

interface MpyInfoData {
  via: string;
  board?: { implementation?: string; version?: string; machine?: string };
}

const log = (message: string) => console.error(`[hil] ${message}`);

/** Joins the reasons that apply, so a skip names everything that is missing. */
function reasons(...parts: Array<string | undefined>): string | undefined {
  const present = parts.filter((p): p is string => p !== undefined && p !== '');
  return present.length > 0 ? present.join(' ') : undefined;
}

const env = readHilEnv();
const gate = boardGate(env, XIAO_FQBN);
const bootApp0 = findBootApp0(env);

describe.skipIf(gate)(
  `Other adapters on a XIAO ESP32-C3 on ${env.port || '(no port)'}${gate ? ` (skipped: ${gate})` : ''}`,
  () => {
    let bench: Bench | undefined;
    let pioGap: string | undefined;
    let probeGap: string | undefined;
    let mpremoteGap: string | undefined;
    let esptoolGap: string | undefined;
    let arduinoGap: string | undefined;

    // What later steps need from earlier ones. A step whose prerequisite failed
    // skips with a reason, so one failure is not followed by misleading ones.
    let pioInitialised = false;
    let pioBuilt = false;
    let pioFlashed = false;
    let probeSelector: string | undefined;
    let probeWhy = 'probe_list did not run, or found no probe.';
    let restoreImages: FlashImage[] | undefined;
    let restoreWhy = 'the step that builds the restore images did not complete.';
    let erased = false;
    let mpyFlashed = false;
    let restored = false;

    const benchOf = (): Bench => {
      if (!bench) throw new Error('beforeAll did not open the bench');
      return bench;
    };
    const pioDir = () => path.join(benchOf().dir, 'pio-xiao');
    const mpyReason = () => reasons(mpyFirmwareGate(env), mpremoteGap);

    beforeAll(async () => {
      bench = await openBench({ EMBEDDED_MCP_ALLOW_MASS_ERASE: '1' });
      // Before any step: if this throws vitest runs none, which is what stops a
      // stale port name from being erased.
      await requireBoard(bench.server, env.port, XIAO_BOARD);
      // The USB id is shared across the ESP32 family, and this suite erases at 0x0.
      await requireEspTarget(bench.server, env.port, 'esp32c3');
      pioGap = await toolchainGap(bench.server, 'pio');
      probeGap = await toolchainGap(bench.server, 'probe-rs');
      mpremoteGap = await toolchainGap(bench.server, 'mpremote');
      esptoolGap = await toolchainGap(bench.server, 'esptool');
      arduinoGap = await toolchainGap(bench.server, 'arduino-cli');
    }, 300_000);

    afterAll(async () => {
      await bench?.close();
    });

    describe('PlatformIO', () => {
      it('1. pio_boards finds the XIAO ESP32-C3', async ({ skip }) => {
        if (pioGap) skip(pioGap);
        const outcome = await benchOf().server.call(
          'pio_boards',
          { query: 'xiao esp32c3' },
          {
            timeoutMs: 180_000,
          },
        );
        expect(outcome.ok, outcome.text).toBe(true);
        expect(outcome.text).toMatch(/seeed_xiao_esp32c3/);
      }, 240_000);

      it('2. pio_init creates a project for seeed_xiao_esp32c3', async ({ skip }) => {
        if (pioGap) skip(pioGap);
        const outcome = await benchOf().server.call(
          'pio_init',
          { board: 'seeed_xiao_esp32c3', dir: pioDir(), confirm: true },
          { timeoutMs: 300_000 },
        );
        expect(outcome.ok, outcome.text).toBe(true);
        pioInitialised = true;
      }, 360_000);

      it('3. pio_build builds it (the first build downloads the platform)', async ({ skip }) => {
        if (pioGap) skip(pioGap);
        if (!pioInitialised) skip('pio_init did not succeed, so there is no project to build.');
        await fs.mkdir(path.join(pioDir(), 'src'), { recursive: true });
        await fs.writeFile(path.join(pioDir(), 'src', 'main.cpp'), PIO_MAIN);
        const outcome = await benchOf().server.call<BuildData>(
          'pio_build',
          { dir: pioDir() },
          { timeoutMs: 900_000 },
        );
        expect(outcome.ok, outcome.text).toBe(true);
        // A failed compile is a successful call with success: false, so ok alone
        // would let a broken build through.
        expect(outcome.data?.success, outcome.text).toBe(true);
        pioBuilt = true;
      }, 960_000);

      it('4. pio_upload without a port is refused with PORT_NOT_FOUND', async ({ skip }) => {
        if (pioGap) skip(pioGap);
        if (!pioBuilt) skip('pio_build did not succeed, so the upload protocol is not known yet.');
        const outcome = await benchOf().server.call(
          'pio_upload',
          { dir: pioDir() },
          { timeoutMs: 120_000 },
        );
        expect(outcome.ok, outcome.text).toBe(false);
        expect(outcome.error?.code, outcome.text).toBe('PORT_NOT_FOUND');
      }, 150_000);

      it('5. pio_upload with dryRun shows the plan and writes nothing', async ({ skip }) => {
        if (pioGap) skip(pioGap);
        if (!pioInitialised) skip('pio_init did not succeed, so there is no project.');
        const outcome = await benchOf().server.call<ExecData>(
          'pio_upload',
          { dir: pioDir(), port: env.port, dryRun: true },
          { timeoutMs: 300_000 },
        );
        expect(outcome.ok, outcome.text).toBe(true);
        expect(outcome.data?.executed, outcome.text).toBe(false);
      }, 360_000);

      it('6. pio_upload flashes the board (real; the first pio_upload write ever)', async ({
        skip,
      }) => {
        if (pioGap) skip(pioGap);
        if (!pioBuilt) skip('pio_build did not succeed, so there is nothing to upload.');
        const outcome = await benchOf().server.call<ExecData>(
          'pio_upload',
          { dir: pioDir(), port: env.port },
          { timeoutMs: 600_000 },
        );
        expect(outcome.ok, outcome.text).toBe(true);
        expect(outcome.data?.executed, outcome.text).toBe(true);
        pioFlashed = true;
      }, 660_000);

      it('7. serial shows the PlatformIO firmware running', async ({ skip }) => {
        if (!pioFlashed)
          skip('pio_upload did not succeed, so the PlatformIO firmware is not on the board.');
        const { server } = benchOf();
        await pause(1500);
        const read = await withSession(server, { port: env.port, baud: BAUD }, (sessionId) =>
          readUntil(server, sessionId, PIO_ALIVE, { timeoutMs: 5000 }),
        );
        expect(read.matched, read.lines.join('\n')).toBeDefined();
      }, 60_000);
    });

    describe('probe-rs', () => {
      it('8. probe_list sees the C3 USB-JTAG as a probe', async ({ skip }) => {
        if (probeGap) skip(probeGap);
        const outcome = await benchOf().server.call<ProbeListData>(
          'probe_list',
          { refresh: true },
          { timeoutMs: 120_000 },
        );
        expect(outcome.ok, outcome.text).toBe(true);
        expect(outcome.data?.canList, outcome.text).toBe(true);
        const probes = outcome.data?.probes ?? [];
        expect(probes.length, outcome.text).toBeGreaterThan(0);

        // The listing carries `selector` (VID:PID[-IF][:SERIAL]), not separate
        // vendorId, productId or serial fields. A second native-USB ESP32 reports
        // the same ids, so the probe is tied to this suite's port by its serial.
        const ports = await benchOf().server.callOk<{ ports: PortRow[] }>('port_list', {
          refresh: true,
        });
        const choice = chooseProbe(
          probes.map((p) => p.selector).filter((s) => C3_JTAG_SELECTOR.test(s)),
          findPort(ports.ports, env.port)?.serialNumber,
        );
        if ('selector' in choice) probeSelector = choice.selector;
        else probeWhy = choice.why;
        log(`probes: ${probes.map((p) => `${p.selector} (${p.name})`).join('; ')}`);
      }, 150_000);

      it('9. probe_info reads the chip over JTAG', async ({ skip }) => {
        if (probeGap) skip(probeGap);
        if (!probeSelector) skip(probeWhy);
        const outcome = await benchOf().server.call<ProbeInfoData>(
          'probe_info',
          { probe: probeSelector, chip: 'esp32c3', protocol: 'jtag' },
          { timeoutMs: 120_000 },
        );
        expect(outcome.ok, outcome.text).toBe(true);
        log(`probe_info: ${outcome.data?.detectedChip ?? head(outcome.text, 300)}`);
      }, 150_000);

      it('10. probe_reset (core) restarts the firmware', async ({ skip }) => {
        if (probeGap) skip(probeGap);
        if (!probeSelector) skip(probeWhy);
        const outcome = await benchOf().server.call<ExecData>(
          'probe_reset',
          { probe: probeSelector, chip: 'esp32c3', protocol: 'jtag', method: 'core' },
          { timeoutMs: 120_000 },
        );
        expect(outcome.ok, outcome.text).toBe(true);
        expect(outcome.data?.executed, outcome.text).toBe(true);
      }, 150_000);
    });

    describe('erase', () => {
      it('11. the restore images are built before anything is erased', async ({ skip }) => {
        if (arduinoGap) {
          restoreWhy = arduinoGap;
          skip(arduinoGap);
        }
        if (esptoolGap) {
          restoreWhy = esptoolGap;
          skip(esptoolGap);
        }
        if (!bootApp0) {
          restoreWhy = NO_BOOT_APP0;
          skip(NO_BOOT_APP0);
          return;
        }
        restoreWhy = `building the ${RESTORE_SKETCH} restore images failed.`;
        const { inRoot } = await buildEspImages(benchOf(), RESTORE_SKETCH, XIAO_FQBN, bootApp0);
        expect(inRoot).toHaveLength(4);
        restoreImages = inRoot;
      }, 400_000);

      it('12. esp_erase_flash without confirm is refused with CONFIRMATION_REQUIRED', async ({
        skip,
      }) => {
        if (esptoolGap) skip(esptoolGap);
        const outcome = await benchOf().server.call(
          'esp_erase_flash',
          { port: env.port },
          { timeoutMs: 60_000 },
        );
        expect(outcome.ok, outcome.text).toBe(false);
        expect(outcome.error?.code, outcome.text).toBe('CONFIRMATION_REQUIRED');
      }, 90_000);

      it('13. esp_erase_flash with dryRun reports the plan and erases nothing', async ({
        skip,
      }) => {
        if (esptoolGap) skip(esptoolGap);
        const outcome = await benchOf().server.call<ExecData>(
          'esp_erase_flash',
          { port: env.port, dryRun: true },
          { timeoutMs: 120_000 },
        );
        expect(outcome.ok, outcome.text).toBe(true);
        expect(outcome.data?.executed, outcome.text).toBe(false);
      }, 150_000);

      it('14. esp_erase_flash erases the whole chip (real)', async ({ skip }) => {
        if (esptoolGap) skip(esptoolGap);
        if (!restoreImages) {
          skip(`not erasing, because the board could not be restored: ${restoreWhy}`);
        }
        const outcome = await benchOf().server.call<ExecData>(
          'esp_erase_flash',
          { port: env.port, confirm: true },
          { timeoutMs: 300_000 },
        );
        expect(outcome.ok, outcome.text).toBe(true);
        expect(outcome.data?.executed, outcome.text).toBe(true);
        erased = true;
      }, 360_000);

      it('15. after the erase no old firmware is running', async ({ skip }) => {
        if (!erased) skip('the erase step did not succeed, so there is no erased board to read.');
        const { server } = benchOf();
        await pause(1000);
        // The ROM loader may still print its own messages, so silence is not the
        // guarantee: the guarantee is that neither earlier firmware answers.
        const lines = await withSession(
          server,
          { port: env.port, baud: BAUD },
          async (sessionId) => {
            const read = await server.callOk<ReadData>(
              'serial_read',
              { sessionId, waitMs: 3000 },
              { timeoutMs: 45_000 },
            );
            return read.lines;
          },
        );
        log(`after erase: lines=${lines.length} first=${lines[0]?.slice(0, 80) ?? ''}`);
        const old = new RegExp(`${PIO_ALIVE}|${TELEMETRY}`);
        expect(lines.filter((line) => old.test(line))).toEqual([]);
      }, 60_000);
    });

    describe('MicroPython', () => {
      it('16. esp_flash writes the MicroPython firmware at 0x0 (real)', async ({ skip }) => {
        const gap = reasons(mpyReason(), esptoolGap);
        if (gap) skip(gap);
        if (!restoreImages) {
          skip(`not overwriting the board, because it could not be restored: ${restoreWhy}`);
        }
        const { dir, server } = benchOf();
        try {
          await fs.access(env.mpyFirmware);
        } catch {
          throw new Error(`EMBEDDED_MCP_HIL_MPY_FIRMWARE does not exist: ${env.mpyFirmware}`);
        }
        // esp_flash refuses paths outside the project root.
        const imageDir = path.join(dir, 'images');
        await fs.mkdir(imageDir, { recursive: true });
        const inRoot = path.join(imageDir, path.basename(env.mpyFirmware));
        await fs.copyFile(env.mpyFirmware, inRoot);

        const outcome = await server.call<ExecData>(
          'esp_flash',
          {
            port: env.port,
            images: [{ offset: '0x0', path: inRoot }],
            confirm: true,
            baud: 460_800,
          },
          { timeoutMs: 600_000 },
        );
        expect(outcome.ok, outcome.text).toBe(true);
        expect(outcome.data?.executed, outcome.text).toBe(true);
        mpyFlashed = true;
      }, 660_000);

      it('17. mpy_info reports the MicroPython build', async ({ skip }) => {
        const gap = mpyReason();
        if (gap) skip(gap);
        if (!mpyFlashed) skip('the MicroPython flash step did not succeed.');
        await pause(3000);
        const outcome = await benchOf().server.call<MpyInfoData>(
          'mpy_info',
          { port: env.port },
          { timeoutMs: 60_000 },
        );
        expect(outcome.ok, outcome.text).toBe(true);
        log(`mpy_info: ${head(outcome.text, 300)}`);
      }, 120_000);

      it('18. mpy_ls lists the root filesystem', async ({ skip }) => {
        const gap = mpyReason();
        if (gap) skip(gap);
        if (!mpyFlashed) skip('the MicroPython flash step did not succeed.');
        const outcome = await benchOf().server.call(
          'mpy_ls',
          { port: env.port },
          { timeoutMs: 60_000 },
        );
        expect(outcome.ok, outcome.text).toBe(true);
      }, 90_000);

      it('19. mpy_run reads the ADC and prints telemetry', async ({ skip }) => {
        const gap = mpyReason();
        if (gap) skip(gap);
        if (!mpyFlashed) skip('the MicroPython flash step did not succeed.');
        const outcome = await benchOf().server.call(
          'mpy_run',
          { port: env.port, code: MPY_RUN_CODE, timeoutSeconds: 15 },
          { timeoutMs: 60_000 },
        );
        expect(outcome.ok, outcome.text).toBe(true);
        expect(outcome.text).toMatch(/a0:\d+ up:\d+/);
      }, 90_000);

      it('20. mpy_put of main.py with reset starts it running on the board', async ({ skip }) => {
        const gap = mpyReason();
        if (gap) skip(gap);
        if (!mpyFlashed) skip('the MicroPython flash step did not succeed.');
        const { dir, server } = benchOf();
        const source = path.join(dir, 'main.py');
        await fs.writeFile(source, MPY_MAIN_PY);

        const put = await server.call(
          'mpy_put',
          { port: env.port, source, destination: '/main.py', reset: true, confirm: true },
          { timeoutMs: 60_000 },
        );
        expect(put.ok, put.text).toBe(true);

        await pause(1500);
        // Opened as the campaign did. This open can still reset a USB-Serial-JTAG
        // chip whatever DTR says, which is harmless here: main.py runs on every boot.
        const read = await withSession(
          server,
          { port: env.port, baud: BAUD, dtr: false, rts: false },
          (sessionId) => readUntil(server, sessionId, 'mpy main.py tick', { timeoutMs: 5000 }),
        );
        expect(read.matched, read.lines.join('\n')).toBeDefined();
      }, 150_000);

      it('21. mpy_ls shows main.py', async ({ skip }) => {
        const gap = mpyReason();
        if (gap) skip(gap);
        if (!mpyFlashed) skip('the MicroPython flash step did not succeed.');
        const outcome = await benchOf().server.call(
          'mpy_ls',
          { port: env.port },
          { timeoutMs: 60_000 },
        );
        expect(outcome.ok, outcome.text).toBe(true);
        expect(outcome.text).toMatch(/main\.py/);
      }, 90_000);
    });

    describe('restore', () => {
      // Its own step, so that a surprise here cannot stop the restore that follows
      // and leave the board with no firmware.
      it('22. esp_erase_flash is refused once MicroPython runs, and erases nothing', async ({
        skip,
      }) => {
        if (esptoolGap) skip(esptoolGap);
        // Only MicroPython silences the stub. Any other firmware really would erase.
        if (!mpyFlashed) skip('MicroPython is not on the board, so an erase would really run.');
        const outcome = await benchOf().server.call(
          'esp_erase_flash',
          { port: env.port, confirm: true },
          { timeoutMs: 300_000 },
        );
        expect(outcome.ok, outcome.text).toBe(false);
        expect(outcome.error?.code, outcome.text).toBe('TOOL_FAILED');
        expect(outcome.text).toMatch(/Nothing was erased/);
      }, 330_000);

      it('23. esp_flash through the ROM loader puts the Arduino telemetry images back', async ({
        skip,
      }) => {
        if (esptoolGap) skip(esptoolGap);
        const images = restoreImages;
        if (!images) skip(`nothing to restore: ${restoreWhy}`);
        const outcome = await benchOf().server.call<ExecData>(
          'esp_flash',
          { port: env.port, images, confirm: true, noStub: true, before: 'usb-reset' },
          { timeoutMs: 330_000 },
        );
        expect(outcome.ok, outcome.text).toBe(true);
        expect(outcome.data?.executed, outcome.text).toBe(true);
        restored = true;
      }, 360_000);

      it('24. the telemetry sketch is back', async ({ skip }) => {
        if (!restored) skip('the restore step did not succeed, so the sketch was not written.');
        const { server } = benchOf();
        await pause(1500);
        const read = await withSession(server, { port: env.port, baud: BAUD }, (sessionId) =>
          readUntil(server, sessionId, TELEMETRY, { timeoutMs: 10_000 }),
        );
        expect(read.matched, read.lines.join('\n')).toBeDefined();
      }, 90_000);
    });
  },
);
