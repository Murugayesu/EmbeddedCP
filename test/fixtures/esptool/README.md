# esptool 4.12.0 and 5.0.0 on Windows 11

Recorded 2026-10-27 for the `espidf` adapter, **with no ESP board attached**.

| Version | Binary |
| --- | --- |
| `4.12.0` | `C:\Espressif\tools\python\v5.5.5\venv\Scripts\esptool.exe` (ESP-IDF 5.5.5 venv, console-script launcher) |
| `5.0.0` | `%LOCALAPPDATA%\Arduino15\packages\esp32\tools\esptool_py\5.0.0\esptool.exe` (Arduino ESP32 core 3.3, PyInstaller bundle) |

Run from Git Bash with `COLUMNS=120 NO_COLOR=1 TERM=dumb` so the v5 help (rich
boxes) wraps predictably. Redacted: the Windows user name is `<user>`. Each run
is `<name>.stdout.txt`, `<name>.stderr.txt`, `<name>.exit.txt`.

`<sep>` below is `-` for 5.0.0 and `_` for 4.12.0.

| Name | Command | Exit |
| --- | --- | --- |
| `version` | `esptool version` | 0 |
| `help` | `esptool --help` | 0 |
| `help-write<sep>flash`, `help-erase<sep>flash`, `help-chip<sep>id`, `help-flash<sep>id`, `help-read<sep>mac` | `esptool <command> --help` | 0 |
| `chip-id-nonexistent-port` | `esptool --port COM99 chip<sep>id` (COM99 does not exist) | 2 |
| `flash-id-nonexistent-port` | `esptool --chip esp32 --port COM99 --before default<sep>reset --after hard<sep>reset flash<sep>id` | 2 |
| `chip-id-auto-no-board` | `esptool chip<sep>id` with no `--port`: esptool opens **every** port (COM1, COM2, COM22, the last an Arduino Uno) and toggles DTR/RTS on each. The adapter never omits `--port` for this reason. | 2 |
| `4.12.0/win32/hyphenated-command-rejected` | `esptool write-flash --help`: v4 rejects the v5 command spelling | 2 |
| `4.12.0/win32/hyphenated-choice-rejected` | `esptool --port COM99 --before default-reset chip_id`: v4 rejects the v5 choice spelling | 2 |
| `5.0.0/win32/underscore-deprecated` | `esptool --port COM99 --before default_reset chip_id`: v5 accepts the v4 spelling with a deprecation warning on stdout | 2 |

Observed differences that the parsers rely on:

- esptool **4** prints everything, the fatal error included, on **stdout**;
  esptool **5** prints the fatal error on **stderr**.
- v5 renamed `write_flash`, `erase_flash`, `flash_id`, `chip_id`, `read_mac`,
  `--flash_mode/_freq/_size` and the `--before`/`--after` choices to hyphens.
  `--erase-all`, `--no-stub`, `--no-progress`, `--connect-attempts` and
  `--spi-connection` were already hyphenated in v4. v5 dropped `--verify`
  (it always verifies by hash).

## Success output: not recorded

No board was connected, so there is no recorded `flash-id`, `write-flash` or
`erase-flash` success output. The adapter's chip-report and write-summary
parsers follow the exact print formats in each version's source
(`esptool/__init__.py`, `esptool/cmds.py`: v4 `Chip is ...`, `Crystal is
40MHz`; v5 `Chip type:` / `Crystal frequency:` padded to 20 columns) and are
marked `[R]` until a real board run is recorded here.

## Added 2026-10-31: esptool 5.6.0, and captures that cannot reach a port

Boards are attached to the capture machine, so nothing below names a port or
connects to anything. The earlier `*-nonexistent-port` and `chip-id-auto-no-board`
captures must not be repeated this way: the second one opens every port on the
machine, and a failure fixture now needs an explicit port confirmed absent first.

`5.6.0` is the newest 5.x on PyPI, and `4.12.0` the newest 4.x, each installed into a
throwaway venv. Run with `COLUMNS=120 NO_COLOR=1 TERM=dumb`.

| Name | Command | Exit |
| --- | --- | --- |
| `5.6.0/win32/version` | `esptool version` | 0 |
| `5.6.0/win32/help` | `esptool --help` | 0 |
| `5.6.0/win32/help-write-flash` | `esptool write-flash --help` | 0 |
| `4.12.0/win32/unknown-chip`, `5.6.0/win32/unknown-chip` | `esptool --chip esp32zz version`: rejected while parsing arguments | 2 |
| `4.12.0/chip-classes.json`, `5.6.0/chip-classes.json` | Not command output: `CHIP_DEFS` from `esptool.targets`, read by importing the module under `python -I`, which never reaches the CLI or a serial API | n/a |

`chip-classes.json` holds each chip's `CHIP_NAME`, `BOOTLOADER_FLASH_OFFSET`,
`FLASH_FREQUENCY` keys, `FLASH_SIZES` keys, and whether it overrides
`watchdog_reset`. `test/unit/adapters/espidf/chips.test.ts` holds the adapter's chip
table to these. 5.6.0 adds `esp32s31` and `esp32e22`, which the table leaves out on
purpose: unknown chips pass through for esptool to judge.

Still unrecorded: every success path, and every reset mode. Those need a board, and
stay `[R]` in the adapter.

## Added 2026-11-01: esptool 4.6 on macOS, native USB (synthetic from observation)

`4.6.0/darwin/stub-no-serial-data.stdout.txt` is **not a capture**. It was written by hand
from what was seen on a Seeed XIAO ESP32-C3 over its USB-Serial-JTAG (VID 303a, PID 1001)
running MicroPython: `--before usb_reset` printed `Chip is ESP32-C3`, uploaded the stub, then
failed with `Unable to verify flash chip connection (No serial data received.)`, while
`--no-stub --before usb_reset` worked every time. Only the fatal-error line and the order of
the progress lines are observed; the revision, feature list and port name are filler (the
port is a placeholder, no MAC is included). Exit code `1` is likewise assumed. The `.exit.txt`
holds it. Replace with a real capture when one is recorded.

`4.6.0/darwin/erase-flash-rom-unsupported.stdout.txt` is synthetic-from-observation like the file
above: only the fatal line, `A fatal error occurred: ESP32-C3 ROM does not support function
erase_flash.`, is esptool 4.6's real text, as seen running `--no-stub erase_flash` on the same
XIAO ESP32-C3. The progress lines around it are filler.
