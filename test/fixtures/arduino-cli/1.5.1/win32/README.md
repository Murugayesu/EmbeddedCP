# arduino-cli 1.5.1 on Windows 11

Recorded for the upload hardening of the Arduino adapter: the stale-build
guard, the upload envelope parser and the avrdude failure classifier.

- arduino-cli `1.5.1` (commit `01f3d4f2b`, 2026-06-05), `C:\Program Files\Arduino CLI\arduino-cli.exe`
- `arduino:avr` 1.8.6 (avrdude 6.3.0-arduino17)
- Windows 11 Pro 22621
- Redacted: the Windows user name is `<USER>`, the temporary sketch folder is
  `...\Temp\claude\sketches`, serial numbers are `<SERIAL>`, and e-mail addresses are
  `[address removed]`.

Every recorded file is the CLI's own output, byte for byte apart from the
redactions. Files with `.synthetic` in the name were **not** seen in the wild;
see the second table.

## Recorded from the real tool

All commands end with `--json --no-color -- <sketch>`. `COM250` does not exist
on the capture machine, which is what lets an upload fail without a board.

| File | Command | Exit | Stream |
| --- | --- | --- | --- |
| `upload-port-gone.stderr.json` | `upload --fqbn arduino:avr:uno --port COM22` with the UNO R3 unplugged mid-session. Captured by the user through the MCP server, verbatim. | 1 | stderr |
| `upload-port-busy-ide-monitor.stderr.json` | `upload --fqbn arduino:avr:uno --port COM22` through the MCP server while the Arduino IDE 2.3.10 Serial Monitor had COM22 open (processes `serial-monitor.exe` 0.15.0, the IDE's `arduino-cli.exe daemon` and `serial-discovery.exe`). Captured by the user, verbatim. Failed in about 1.7 s; it did not hang. | 1 | stderr |
| `tasklist-serial-monitor-absent.stdout.txt` | `%SystemRoot%\System32\tasklist.exe /FI "IMAGENAME eq serial-monitor.exe" /FO CSV /NH` with the IDE closed. Note that "no match" is an `INFO:` line on stdout with exit code 0, not an empty output. | 0 | stdout |
| `upload-nonexistent-port.stderr.json` | `upload --fqbn arduino:avr:uno --port COM250` on a sketch that had been built | 1 | stderr |
| `upload-not-compiled.stderr.json` | `upload --fqbn arduino:avr:uno --port COM250` on a sketch that was never built | 1 | stderr |
| `compile-upload-nonexistent-port.stderr.json` | `compile --fqbn arduino:avr:uno --upload --port COM250` on a sketch that builds. stdout was empty: the compile result, `builder_result` included, is lost once the upload half fails. | 1 | stderr |
| `compile-undeclared-identifier.json` | `compile --fqbn arduino:avr:uno` after editing a built sketch to use an undeclared `lastTempRaw` | 1 | stdout |
| `compile-show-properties.json` | `compile --fqbn arduino:avr:uno --show-properties` on a sketch never built. Compiles nothing; `builder_result.build_path` is the default build directory. | 0 | stdout |
| `build-options.json` | `build.options.json` from that build directory after a successful compile | - | file |

## What these recordings established

Reproduced on this machine, in this order, against one sketch:

1. `compile` succeeds and writes `StaleDemo.ino.hex` at 17:04:45.
2. The sketch is edited to reference an undeclared identifier. `compile` fails
   (`compile-undeclared-identifier.json`) and leaves `StaleDemo.ino.hex` in the
   build directory untouched, still dated 17:04:45. It does rewrite
   `build.options.json`, `includes.cache` and `libraries.cache`.
3. `upload` then finds the old `.hex` and goes on to open the port
   (`upload-nonexistent-port.stderr.json`). With a board attached, that flashes
   the previous build. The same `upload` on a sketch that was never built stops
   with `Compiled sketch not found` instead (`upload-not-compiled.stderr.json`).

Also observed:

- A successful compile, even with nothing to rebuild, relinks the `.hex`. So
  after any successful compile the `.hex` is newer than `build.options.json`. A
  `build.options.json` newer than the `.hex` means a compile ran after the
  binaries were made and did not replace them.
- `compile --show-properties` does not modify an existing build directory.
- The default build directory is
  `%LOCALAPPDATA%\arduino\sketches\<hash of the sketch path>` and is shared by
  every FQBN: compiling for `arduino:avr:nano` overwrote the UNO binaries in
  the same directory, and `build.options.json` recorded `"fqbn": "arduino:avr:nano"`.

## Synthetic, from documentation and source (`[R]`)

| File | Basis |
| --- | --- |
| `upload-ok.synthetic.json` | Shape of `uploadResult` in arduino-cli `internal/cli/upload/upload.go` at v1.5.1 (`stdout`, `stderr`, `updated_upload_port`), with the port fields of `internal/cli/feedback/result/rpc.go`. The user's real upload output ended in `"hardware_id": "..." } }`, which matches. avrdude runs with `-q -q`, so both streams are usually empty on success. |
| `tasklist-csv-ide-monitor.synthetic.csv` | What `tasklist.exe /FO CSV /NH` prints with the IDE's Serial Monitor open. The first three rows are real output from this machine, and show the quoting, CRLF line ends and the locale-grouped memory column (`"3,87,800 K"`) a parser must survive. The `serial-monitor.exe` and `arduino-cli.exe` rows are written in the same format, because the IDE was closed when tasklist was recorded (0.7 s, 493 rows). |
| `upload-not-in-sync.synthetic.stderr.json` | avrdude 6.3's `stk500_recv(): programmer is not responding` and `stk500_getsync() attempt N of 10: not in sync: resp=0x00`, as printed when the bootloader does not answer. |
| `upload-verify-mismatch.synthetic.stderr.json` | avrdude 6.3's `verification error, first mismatch at byte ...` and `verification error; content mismatch`. |

Each synthetic upload case is wrapped in the failure envelope the real captures above
use: `{"error": "Failed uploading: uploading error: exit status 1", "output": {...}}`.

## Every core: `cores/` and the 2026-10-31 captures

Recorded for the multi-architecture audit, with arduino-cli `1.5.1` on Windows 11,
in a scratch data directory. **Real boards were attached to this machine, so what
was run was deliberately limited.** Compiles and `board details` touch no device.
Uploads ran only as listed below.

Redacted: the core data directory is `<ARDUINO15>`, build directories are `<BUILD>`,
the sketch folder is `<SKETCHES>`, the sketchbook is `<SKETCHBOOK>`.

| Core | Version | Compiler |
| --- | --- | --- |
| `arduino:avr` | 1.8.8 | avr-gcc 7.3 |
| `arduino:megaavr` | 1.8.8 | avr-gcc 7.3 |
| `arduino:samd` | 1.8.14 | arm-none-eabi 7.2 |
| `arduino:renesas_uno` | 1.6.0 | arm-none-eabi 7.2 |
| `esp8266:esp8266` | 3.1.2 | xtensa-lx106 10.3 |
| `esp32:esp32` | 3.3.12 | xtensa-esp 14.2, riscv32-esp 14.2 |
| `rp2040:rp2040` | 6.3.1 | arm-none-eabi 16.1 |
| `teensy:avr` | 1.62.0 tools | arm-none-eabi 15.2 |
| `STMicroelectronics:stm32` | 3.0.0 | arm-none-eabi 14.2 |

### Recorded from the real tool

| Files | Command | Notes |
| --- | --- | --- |
| `cores/ok/<board>.json` | `compile --fqbn <fqbn> --build-path <BUILD> --json --no-color -- <SKETCHES>/Blink` | Success envelope. |
| `cores/failures/<board>.<kind>.json` | The same, on the scratch sketches below | Failure envelope. |
| `cores/failures/esp32_esp32_esp32.BlinkNoLedBuiltin.json` | The same, on the stock Blink | The generic Dev Module defines no `LED_BUILTIN`. |
| `cores/upload-props/<board>.json` | `board details --fqbn <fqbn> --show-properties=expanded --json --no-color` | Opens nothing. Only `upload.*` and `tools.<tool>.upload.*` are kept. |
| `core-update-index-unreachable.stdout.json`, `.stderr.json` | `core update-index --additional-urls https://example.invalid/package_nope_index.json --json --no-color` | Exit 1. stdout is empty; the JSON is on stderr. |
| `core-install-unknown-platform.stderr.json` | `core install --skip-post-install --json --no-color -- nosuch:thing` | Exit 7. |
| `board-search-not-installed.json` | `board search --additional-urls <adafruit index> --json --no-color -- feather m4` | The per-release `boards` lists are dropped. Boards of a core not installed have no `fqbn`. |
| `upload-nonexistent-port.avrdude8.stderr.json` | `upload --fqbn arduino:avr:uno --port COM250 --build-path <BUILD> --json --no-color -- <sketch>` | avrdude 8.0.0-arduino1. Exit 1. |
| `upload-nonexistent-port.esptool5.stderr.json` | The same for `esp32:esp32:esp32s3` | esptool 5.3.1. Exit status 2. |
| `upload-nonexistent-port.with-protocol.stderr.json` | The Uno command plus `--protocol serial` | arduino-cli refuses by itself and starts no uploader. |

`cores/` JSON is reduced: `build_properties`, `used_libraries` and the like are
dropped because the parser reads none of them. Every string kept is byte-exact
apart from the path redaction, line endings included.

The provoking sketches, one line each:

| `<kind>` | Sketch |
| --- | --- |
| `SyntaxErr` | `int x = 1` with no semicolon, in `setup()`. |
| `MissingHdr` | `#include <NoSuchLibraryHeader.h>` |
| `LinkErr` | Calls a function that is declared and never defined. |
| `FlashOver` | A 16,000,000-byte `static const volatile` array, read at run time. |
| `RamOver` | A 16,000,000-byte `static volatile` array, written at run time. |

### How the upload captures were kept away from hardware

Each upload ran only after a script checked all of these, and refused otherwise:

1. `COM250` was absent from `HKLM\HARDWARE\DEVICEMAP\SERIALCOMM` at that moment.
2. The uploader was `avrdude` or `esptool`, which use the port they are given.
3. The board has no `upload.use_1200bps_touch` and no `upload.wait_for_upload_port`,
   because with either arduino-cli can move to whichever port appears next.
4. The upload properties really do name a port.

So **no capture exists** for bossac, dfu-util, picotool, uf2conv, teensy or esp8266.
Those tools ignore a port, or can hop away from it, and running them with a
nonexistent port could still have written to an attached board. Their strings in
`src/adapters/arduino/uploaders.ts` are `[R]`: read from each tool's source, or found
in the binary a core installs by searching the file without running it.

### What these recordings established

- `--additional-urls` **replaces** `board_manager.additional_urls`. With STM32
  configured and the flag naming only RP2040, `core search stm32` returned nothing.
- An installed third-party core needs no URL to build: esp8266, rp2040, teensy and
  STM32 all compiled with the flag absent.
- A URL with no downloaded index is only a warning: `core list` and `compile` exit 0
  and add a `warnings` array to their JSON.
- `core install --json` prints nothing at all on success, on either stream.
- `esp32:esp32` has no port in `tools.esptool_py.upload.pattern`; `--port` is in
  `upload.pattern_args`.
- `build.options.json` records the FQBN as given, without expanding board options,
  on every core built here.
- A second compile with nothing changed regenerates the primary image after
  `build.options.json` on every core built here, which the stale-build check needs.
  Only ESP32's copied `boot_app0.bin` stays older, and it is never the primary image.
- A build folder shared between boards: compiling for `arduino:avr:uno` and then
  `rp2040:rp2040:rpipico` or `seeed_xiao_rp2040`, with `--build-path` or on the default
  path, left only the second board's images. arduino-cli 1.5.1 wiped the folder each
  time, and a compile for a new board that failed wiped it too, leaving no image at
  all. A `.hex` and a `.uf2` side by side have been seen on a real machine, though, so
  `arduino_upload` does not rely on this: `upload-target.test.ts` lays that leftover
  out by hand and checks it can never be flashed.
- On Windows, paths past about 260 characters fail in two ways that read like
  something else: `avr-g++: error: device-specs/specs-atmega328p: No such file or
  directory` with a deep data directory, and `<built-in>: fatal error: opening
  dependency file ...: No such file or directory` with a deep build directory. Both
  are quoted in `parse-cores.test.ts`. The scratch path here caused both; a short
  `subst` drive was used for the data directory so the cores could be tested at all.
