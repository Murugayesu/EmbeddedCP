# avrdude 6.3.0-arduino17 on Windows 11

Recorded for `arduino_chip_info` (src/adapters/arduino/chip, tools/chip-info.ts).

- avrdude `6.3-20190619` (package `6.3.0-arduino17`) at
  `%LOCALAPPDATA%\Arduino15\packages\arduino\tools\avrdude\6.3.0-arduino17\bin\avrdude.exe`
- arduino-cli `1.5.1`, core `arduino:avr` 1.8.6
- Windows 11 Pro 22621
- Redacted: the Windows user name is `<USER>`. The real one contains a space,
  which the tests keep exercising through their own temp paths. E-mail addresses in
  the `arduino-cli-board-details-*.json` files are `[address removed]`.

No board was connected for any recording: the user's UNO was held by the
Arduino IDE Serial Monitor, and `COM250` does not exist on the capture machine.

## Recorded from the real tools, byte for byte apart from the redaction

| File | Command | Exit | Stream |
| --- | --- | --- | --- |
| `usage.stderr.txt` | `avrdude.exe -?`. Usage goes to stderr, exit 0; the last line carries the version. Used as the locator's version probe. | 0 | stderr |
| `read-flash-nonexistent-port.stderr.txt` | `avrdude.exe -C<avrdude.conf> -v -patmega328p -carduino -PCOM250 -b115200 -n -Uflash:r:flash.hex:i`, cwd an empty temp dir. Identical output without the `-U`. No file was written. Note the program name is `avrdude.exe` when run directly, and lines end `\r\n` with `\r\r\n` after the `ser_open` error. | 1 | stderr (stdout empty) |
| `arduino-cli-board-details-uno.json` | `arduino-cli board details --fqbn arduino:avr:uno --show-properties=expanded --json --no-color`, about 1.4 s, no sketch or board needed | 0 | stdout |
| `arduino-cli-board-details-nano-atmega328old.json` | same, `--fqbn arduino:avr:nano:cpu=atmega328old` | 0 | stdout |
| `arduino-cli-board-details-mega.json` | same, `--fqbn arduino:avr:mega` (default cpu atmega2560) | 0 | stdout |
| `arduino-cli-board-details-leonardo.json` | same, `--fqbn arduino:avr:leonardo` (1200-baud touch board, refused by the tool) | 0 | stdout |
| `arduino-cli-board-details-unknown-fqbn.stderr.json` | same, `--fqbn arduino:avr:nosuchboard` | 1 | stderr |
| `optiboot_atmega328.hex` | Copied unchanged from `hardware\avr\1.8.6\bootloaders\optiboot\`: the stock UNO bootloader, Optiboot 4.4 (`:027FFE00040479`). | | |

`compile --show-properties` was tried first and refuses to run without a
sketch (`Can't open sketch: main file missing from sketch`), which is why the
tool uses `board details`.

## Derived or synthetic (not seen from a board)

| File | Source |
| --- | --- |
| `port-busy.from-upload.stderr.txt` | avrdude's stderr extracted verbatim from `fixtures/arduino-cli/1.5.1/win32/upload-port-busy-ide-monitor.stderr.json` (a real capture through arduino-cli with the IDE Serial Monitor holding COM22). |
| `not-in-sync.synthetic.stderr.txt` | Extracted from `fixtures/arduino-cli/1.5.1/win32/upload-not-in-sync.synthetic.stderr.json`, itself synthetic. |
| `read-flash-uno.synthetic.stderr.txt` | **Synthetic.** A successful `-v` signature and flash read on an UNO, assembled from the message formats in avrdude 6.3 `main.c` (`Device signature = 0x%02x...`, `(probably %s)`), `stk500.c` (`stk500_display`: `Hardware Version: %d`, `Firmware Version: %d.%d`) and `update.c` (`reading %s memory:`, `writing output file`). The part table is avrdude's `-v` layout for m328p. |
| `signature-mismatch.synthetic.stderr.txt` | **Synthetic**, from `main.c`: `Expected signature for %s is %02X %02X %02X` and `Double check chip, or use -F to override this check.`, exit 1, before any `-U` runs. |
| `signature-invalid.synthetic.stderr.txt` | **Synthetic**, from `main.c`: three `(retrying)` readings of 0x000000, then `Yikes!  Invalid device signature.`, exit 1. |

Replace the synthetic files with real captures once the tool has been run
against a board, and update the `[R]` markers in `chip/avrdude-read.ts`.
