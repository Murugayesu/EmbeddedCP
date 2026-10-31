# PlatformIO Core 6.2.0 on Windows 11

Captured from PlatformIO Core 6.2.0 on Python 3.13.15 (one set on 3.11.15, noted
below), installed in a private venv with `PLATFORMIO_CORE_DIR` in a scratch folder.

Files are byte-exact except for redaction: the scratch path is replaced with
`C:\pio-fixture`, in both plain and JSON-escaped form. A file name ending in
`.handwritten` was written by hand; everything else is a real capture.

Every `pio` run used `PLATFORMIO_SETTING_ENABLE_TELEMETRY=false`,
`PLATFORMIO_DISABLE_PROGRESSBAR=true`, `PLATFORMIO_NO_ANSI=true`,
`PYTHONIOENCODING=utf-8` and `PYTHONUTF8=1`.

## Commands and listings

| Files | Command |
| --- | --- |
| `help-boards.txt`, `help-project-init.txt`, `help-run.txt` | `pio <subcommand> --help` |
| `boards-esp32dev.stdout.json` | `pio boards --json-output esp32dev` |
| `boards-nucleo.stdout.json` | `pio boards --json-output -- nucleo_f401re` |
| `system-info.stdout.json` | `pio system info --json-output` |
| `config-uno.stdout.json` | `pio project config -d <project> --json-output` |
| `config-multi.stdout.json` | The same, on a project using `[env]`, `extends`, `default_envs` and `extra_configs` |
| `config-targets-fuses.stdout.json` | The same, with `targets = fuses` in the environment |
| `config-no-ini.stderr.txt` | The same, in a folder with no `platformio.ini` |
| `config-bad-ini.stderr.txt` | The same, with a malformed section header |
| `init-unknown-board.stderr.txt` | `pio project init --board nosuchboard_xyz -d <dir>` |
| `init-uno-success.stdout.txt` | `pio project init --board uno -d <dir>` |
| `run-unknown-env.stderr.txt` | `pio run -d <project> -e nosuchenv -t buildprog` |

`pio boards --json-output` was also captured unfiltered: 1,656 boards, 597,155 bytes.
It is not kept here because of its size. It has **no upload protocol field**.

## Builds, all `pio run -d <project> -e uno -t buildprog` unless noted

Target `uno` (`atmelavr`), Arduino framework.

| Files | Source |
| --- | --- |
| `run-uno-success.*` | Blink, from clean: 924 bytes flash, 9 bytes RAM |
| `build-syntax-error.*` | A missing `;`, an undeclared call and an unused variable |
| `build-missing-header.*` | `#include` of a header that does not exist |
| `build-link-error.*` | A function declared and called but never defined |
| `build-array-too-large.*` | One 40,000-byte array, past AVR's object size limit |
| `build-flash-overflow.*` | Two 20,000-byte arrays: 41,724 of 32,256 bytes |
| `run-two-targets-cycle.*` | `-t buildprog -t checkprogsize`: SCons fails on a dependency cycle |
| `run-targets-fuses-plain.*` | `pio run -d <project> -e uno` with `targets = fuses` in the project |

`run-targets-fuses-plain.*` is why every `pio run` here carries an explicit `-t`.
With no `-t`, PlatformIO ran the project's `fuses` target. It stopped at
`Dynamic fuses generation ... is not supported`, before starting avrdude, and only
because this configuration had no fuse values. No fuses were read or written.

## Builds through the adapter

Captured by calling `pio_build` itself, through the real `ProcessRunner`, behind a
guard runner that refused anything but `-t buildprog`. The source is Blink.
`PLATFORMIO_BUILD_DIR` pointed at a short folder, because this project path was long.

| Files | Board and platform |
| --- | --- |
| `run-d1_mini-success.*` | `d1_mini`, espressif8266 |
| `run-nucleo_f401re-success.*` | `nucleo_f401re`, ststm32 |
| `run-pico-success.*` | `pico`, raspberrypi 1.20.0 |
| `run-esp32dev-success.*` | `esp32dev`, espressif32 8.0.0 |
| `build-esp32-compile-error.*` | `esp32dev`, with a missing `;` and an undeclared call |
| `build-esp32-no-led-builtin.*` | `esp32dev`, Blink with no pin defined: this variant has no `LED_BUILTIN` |
| `build-pico-toolchain-path.*` | `pico`, failing because gcc could not open its own header |

`run-pico-success.stdout.txt` prints `Flash: 4034 bytes`, while the `firmware.bin` it
produced was 74,612 bytes. PlatformIO's size pattern for this platform misses most
of the image. The number is reproduced as captured.

`build-pico-toolchain-path.*`: `bits/cpu_defines.h` was on disk. The same source
built once the toolchain folder name was 15 characters shorter, which confirms
MAX_PATH as the cause.

Installing `pico` and `esp32dev` needed a scratch-only script, because their packages
hold members of 167 and 173 characters and the scratch folder's real path is 148.
It replaced PlatformIO's archive extraction with extended-length writes, in memory,
for `project init` only. Every build above ran the stock `pio.exe`.

## Package install failures: the Windows path limit

| Files | What happened |
| --- | --- |
| `init-longpath.*` | Python 3.11. A 157-character Core directory, then framework-arduino-avr: PlatformIO's "exceeds Windows length limits" warning, then `PackageException` |
| `init-longpath-errno.*` | Python 3.13. A 78-character Core directory, then framework-arduino-mbed: the same failure, worded as a bare `[Errno 2]` |

`LongPathsEnabled` was 0. On Python below 3.12 PlatformIO resolves the unpack folder
with `realpath`, which also expands an 8.3 alias, so a short alias only helps on 3.12
or later.

## Uploads

**No upload is ever to be captured again for these fixtures.** PlatformIO can fall
back to auto-detecting a board and writing to it.

| Files | Provenance |
| --- | --- |
| `upload-autodetect-incident.*` | Real, and **an accident**. See below |
| `upload-nonexistent-port.*` | Real. `pio run -d <project> -e uno -t upload --upload-port COM250`; no such port exists, and the run stopped at `could not open port` |
| `upload-after-compile-error.*` | Real. The same command with broken source: exit 1 at the compile error, and `Configuring upload protocol` is never printed |
| `upload-success.handwritten.stdout.txt` | **Hand-written** from the incident capture and the source of `builder/tools/pioupload.py`. Its `Using manually specified` line has never been seen on a successful upload |

### `upload-autodetect-incident.*`

`pio run -d <project> -e uno -t upload`, with no port, run in the belief that no
board was attached. One was. PlatformIO printed `Auto-detected: COM13`, and avrdude
replaced the application firmware of a real CH340-based ATmega328P board with a
924-byte Blink sketch. It was kept because it records how auto-detection behaves,
and it is the reason `pio_upload` refuses to run without an explicit target.
Do not reproduce it.

All other uploader failure patterns in `src/adapters/platformio/errors.ts` are `[R]`.
