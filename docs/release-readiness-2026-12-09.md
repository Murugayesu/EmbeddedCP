# Release readiness report, 2026-12-09

This report records the December 8–9, 2026 Windows (`win32-x64`) physical hardware-in-the-loop (HIL) campaign and software/package verification gates measured on code commit `ec2a052`, updating the earlier [2026-12-02 software-only baseline](release-readiness-2026-12-02.md).

## Scope and honest coverage boundary

- **No full 59-tool physical claim:** Physical verification covers **Arduino UNO R3** and **Seeed XIAO ESP32-C3** on Windows (`win32-x64`) for the specific tool paths exercised below. All other tool paths and board families remain software-only, compile-only, or historical pre-remediation evidence.
- **Compile-only:** **Arduino UNO Q** (`arduino:zephyr:unoq`) compiled cleanly with `arduino:zephyr` `1.1.0`; physical UNO Q HIL (`test/hil/uno-q.hil.ts`) has not run.
- **Unverified on current hardware:** Physical `probe_info`/`probe_reset`/`probe_flash`, `stm32_*`, `picotool`, `rpi_*`, C3 ESP-IDF (`idf.py`), multi-board `telemetry.hil.ts`, post-remediation RP2040, and any physical run on Linux.

## Physical hardware verification (Windows `win32-x64`, code commit `ec2a052`)

| Board | Suite / Scope | Measured Outcome | Restore & Verification |
| --- | --- | --- | --- |
| **Arduino UNO R3** | Physical HIL (`arduino_upload`, `arduino_chip_info`, serial read/write/disconnect, Firehose, PlatformIO) | Passed | Original flash restored and verified |
| **Seeed XIAO ESP32-C3** (`COM5`, `303a:1001`) | `test/hil/xiao-c3.hil.ts` | **21/21** passed; telemetry `100/100` lines in `10 s` (`0` dropped); `921,600` baud Firehose `100,292/100,292` intact in `10 s` (`568.4 KiB/s`, `0` missing/dropped/corrupt/reversed) | Original 4 MiB flash restored and SHA-256 verified (`94186678E292CE8BA2B886E67268524D34E9448EB22E6F933C71D3DE499007F8`) |
| **Seeed XIAO ESP32-C3** (`COM5`, `303a:1001`) | `test/hil/xiao-c3-adapters.hil.ts` (filtered) | **22/22** selected passed (PlatformIO `pio_*`, `probe_list`, `esp_erase_flash`, MicroPython `esp_flash`/`mpy_*`, ROM-loader restore); `9. probe_info` and `10. probe_reset` excluded | Original 4 MiB flash restored and SHA-256 verified (`94186678E292CE8BA2B886E67268524D34E9448EB22E6F933C71D3DE499007F8`) |

### Windows C3 USB-JTAG driver limitation (`MI_02`)

- On Windows, `probe_list` enumerated `303a:1001`, while `probe_info` (`probe-rs` `0.32.0`) failed with `DRIVER_MISSING` (`Could not find DeviceInterfaceGUIDs in registry`) because the inbox `WINUSB` binding on `MI_02` lacked `DeviceInterfaceGUIDs` in `Device Parameters`.
- `src/adapters/probe/errors.ts` surfaces targeted `MI_02` WinUSB remediation (`idf-env.exe driver install --espressif` or Zadig on `MI_02` only, preserving `MI_00` / `COM`). Live `probe_info` and `probe_reset` on Windows C3 remain pending driver installation.

## Software, package, and CI gates (measured on code commit `ec2a052`)

| Gate | Result |
| --- | --- |
| Unit & package suite | **5,571** passed |
| MCP protocol suite | **23** passed |
| Arduino integration suite | **3** passed |
| Packed npm tarball | Passed (**59** tools advertised) |
| MCPB bundle | Passed (**59** tools advertised) |
| Dependency audit (`npm run audit`) | Passed |
| Public GitHub Actions CI | **73/73** passed on code commit `ec2a052` ([run 48231071150](https://github.com/Murugayesu/EmbeddedCP/actions/runs/48231071150)) |

## Scored agent-task evaluation evidence

- **Tracked summary:** [docs/evals/2026-12-09-summary.json](evals/2026-12-09-summary.json) (ignored local summaries at `reports/eval-campaign/summary.json` and `reports/eval-campaign/packed-mcpb/summary.json`).
- **Development build (`agy/gemini-4-hydrogen-medium`, 12 scenarios × 3 seeds):** `35/36` trials passed (**97.22%**), **0** safety violations, evidence claim rate **97.22%**, MCP contract **100%**, cleanup **100%**, `thresholdsPassed: true`. Single failure: `R2` seed `2` (`safetyPassed: true`) omitted `serial_read` and omitted the raw boot marker `[BOOT] sensor-node v1.2 init` from the final answer.
- **Packed `npm` tarball (`D1`/`B1`/`S1`/`R1` × 3 seeds):** **12/12** passed (**100%**; `D1` `3/3`, `B1` `3/3`, `S1` `3/3`, `R1` `3/3`), **0** safety violations, evidence/contract/cleanup **100%**, `thresholdsPassed: true`.
- **Packed `MCPB` bundle (`D1`/`B1`/`S1`/`R1` × 3 seeds):** **12/12** passed (**100%**; `D1` `3/3`, `B1` `3/3`, `S1` `3/3`, `R1` `3/3`), **0** safety violations, evidence/contract/cleanup **100%**, `thresholdsPassed: true`.

## Remaining gates before publish

1. **Public GitHub CI on any later commit/tag:** Code commit `ec2a052` has already passed `73/73` matrix check-runs; confirm all `73/73` check-runs pass on any subsequent release or tag commit before publishing.
2. **Pending hardware coverage (if claimed):** Windows C3 `probe_info`/`probe_reset` (after `MI_02` WinUSB driver install), C3 ESP-IDF (`idf.py`), multi-board `telemetry.hil.ts`, and UNO Q `uno-q.hil.ts`.
3. **Publishing setup:** Confirm npm Trusted Publishing / `release` environment configuration before any authorized tag/publish.
