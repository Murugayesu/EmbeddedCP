# Re-running the hardware suites on Windows

How to run the four board suites on a Windows machine with the UNO R3 and the XIAO ESP32-C3,
what each one writes to the boards, and how to put a board back if a suite stops partway.

**Status: none of this has been run on Windows yet.** On macOS the last runs were
`xiao-c3.hil.ts` 21 of 21, `xiao-c3-adapters.hil.ts` 24 of 24, `uno-r3.hil.ts` 19 passed and 1
skipped, and `telemetry.hil.ts` 10 of 10 with each board first (logs under
`private-notes/hardware-runs/2026-11-01/`). `test/unit/hil-windows.test.ts` runs the suites'
helpers as `win32` from any machine, so port spellings, gates, the USB identity checks, the
`boot_app0.bin` lookup, image paths, recording names and the dashboard requests are proved. It
cannot prove anything a board or a Windows driver decides; see
[What could still differ](#what-could-still-differ). Every command below that touches a board is
`[R]`, read from the code and the tools' help, until someone has run it there.

## Before the first run

**Use cmd.exe.** In PowerShell `set` is `Set-Variable`, so the environment stays empty and every
suite skips. Use `$env:EMBEDDED_MCP_HIL_PORT = 'COM5'` there instead.

**Write `set` exactly as shown, one per line, with the quotes around the whole assignment.**
`set X="a b"` keeps the quotes in the value, and `set X=COM5 && npm ...` keeps the space before
the `&&`. The suites clean both up, but `vitest.config.ts` compares `EMBEDDED_MCP_HIL` exactly, so
`set EMBEDDED_MCP_HIL=1 && npm run test:hil` selects no tests and **exits 0**. A real run prints
its step count: treat "no tests" as a run that did not happen.

**Install the tools.** Needed: Node 22, `arduino-cli` with the `arduino:avr` and `esp32:esp32`
cores, and `npm ci` in the repository. Optional, and the steps that need them skip without them:
`pio`, `mpremote`, `probe-rs`. The XIAO suites stop before their first step if esptool is missing.
The esp32 core normally supplies it.

**Close the Arduino IDE.** Its Serial Monitor holds the port, and Windows lets only one program
open a COM port.

**Find the ports immediately before each run.** Numbers change between machines and USB sockets,
and a stale number is how a board gets overwritten. The commands below use `COM5` for the UNO and
`COM12` for the XIAO. Replace them with what this prints:

```bat
arduino-cli board list
```

`COM12`, `com12` and `\\.\COM12` all work and all mean the same port. Unplug every board you are
not testing.

**Back up both boards. The suites do not, and nothing restores a board to what it ran before
except a backup you took first.** The first command reads the UNO's whole flash. The second reads
all 4 MB of the XIAO through the ROM loader, which is slow.

```bat
set "AVRDUDE=%LOCALAPPDATA%\Arduino15\packages\arduino\tools\avrdude\6.3.0-arduino17"
"%AVRDUDE%\bin\avrdude.exe" "-C%AVRDUDE%\etc\avrdude.conf" -patmega328p -carduino -PCOM5 -b115200 -n -Uflash:r:uno-before-tests.hex:i
```

```bat
dir /b "%LOCALAPPDATA%\Arduino15\packages\esp32\tools\esptool_py"
set "ESPTOOL=%LOCALAPPDATA%\Arduino15\packages\esp32\tools\esptool_py\5.0.0\esptool.exe"
"%ESPTOOL%" --chip esp32c3 --port COM12 --before usb-reset --no-stub read-flash 0x0 0x400000 xiao-before-tests.bin
```

Use the version `dir` printed in the `ESPTOOL` line. esptool 4 spells these `--before usb_reset`
and `read_flash`. If these are the boards from the Mac, `board-backups/` already holds
`UNO-R3-mac-flash-before-tests.hex` and `XIAO-ESP32C3-flash-before-tests.bin`.

## Running a suite

Run one suite per cmd.exe window, because `set` lasts as long as the window. To reuse a window,
clear the settings first, or a second board left over from one suite gets written to by the next:

```bat
set "EMBEDDED_MCP_HIL="
set "EMBEDDED_MCP_HIL_PORT="
set "EMBEDDED_MCP_HIL_FQBN="
set "EMBEDDED_MCP_HIL_PORT2="
set "EMBEDDED_MCP_HIL_FQBN2="
set "EMBEDDED_MCP_HIL_MPY_FIRMWARE="
set "EMBEDDED_MCP_HIL_BOOT_APP0="
```

Each `npm run test:hil` builds the server first. Before step 1 every suite checks the USB id, and
the XIAO suites, and `telemetry.hil.ts` with a XIAO as first board, also ask esptool for the chip,
which resets that board once. A wrong board stops the suite there with nothing written. A CH340, CP210x or FTDI
clone also needs arduino-cli to name an AVR board on the port, and most will not pass.

A step whose tool or earlier step is missing skips and says why. Keep each run's output as a log
in `private-notes/hardware-runs/`.

Steps not listed in a suite's table write nothing to a board. Opening a port is not a write, but
it does reset the board.

### UNO: `uno-r3.hil.ts`, 20 steps

Needs a second board for steps 1, 4, 11, 12 and 13. Leave out `PORT2` and `FQBN2` and those skip.

```bat
set "EMBEDDED_MCP_HIL=1"
set "EMBEDDED_MCP_HIL_PORT=COM5"
set "EMBEDDED_MCP_HIL_FQBN=arduino:avr:uno"
set "EMBEDDED_MCP_HIL_PORT2=COM12"
set "EMBEDDED_MCP_HIL_FQBN2=esp32:esp32:XIAO_ESP32C3"
npm run test:hil -- test/hil/uno-r3.hil.ts
```

| Step | Writes | Where |
| --- | --- | --- |
| 8 | The Servo library. It stays after the run. | This PC's Arduino library folder, not a board |
| 10 | AnalogTelemetry | UNO |
| 11 | AnalogTelemetry, the only write to the second board | XIAO |
| 13 | A Servo sketch | UNO |
| 15 to 18 | Firehose, once each at 115200, 250000, 500000 and 1000000 baud | UNO |
| 19 | A PlatformIO program | UNO |
| 20 | AnalogTelemetry, which is what the UNO is left running | UNO |

### XIAO: `xiao-c3.hil.ts`, 21 steps

```bat
set "EMBEDDED_MCP_HIL=1"
set "EMBEDDED_MCP_HIL_PORT=COM12"
set "EMBEDDED_MCP_HIL_FQBN=esp32:esp32:XIAO_ESP32C3"
npm run test:hil -- test/hil/xiao-c3.hil.ts
```

`boot_app0.bin` comes from the newest esp32 core under `%LOCALAPPDATA%\Arduino15`, or under
`ARDUINO_DIRECTORIES_DATA` if that is set. If the core is somewhere else, also set
`EMBEDDED_MCP_HIL_BOOT_APP0` to the file.

| Step | Writes | Where |
| --- | --- | --- |
| 11 | Bootloader at 0x0, partition table at 0x8000, boot_app0 at 0xe000, AnalogTelemetry at 0x10000 | XIAO |
| 19 | Firehose | XIAO |
| 21 | AnalogTelemetry, which is what the XIAO is left running | XIAO |

### XIAO, other adapters: `xiao-c3-adapters.hil.ts`, 24 steps

**This one erases the whole chip.** Run it with the XIAO only, after the backup. Download a
MicroPython `.bin` for the ESP32-C3 first. Without `EMBEDDED_MCP_HIL_MPY_FIRMWARE` the MicroPython
steps skip.

```bat
set "EMBEDDED_MCP_HIL=1"
set "EMBEDDED_MCP_HIL_PORT=COM12"
set "EMBEDDED_MCP_HIL_FQBN=esp32:esp32:XIAO_ESP32C3"
set "EMBEDDED_MCP_HIL_MPY_FIRMWARE=C:\Users\Jane Doe\Downloads\ESP32_GENERIC_C3.bin"
npm run test:hil -- test/hil/xiao-c3-adapters.hil.ts
```

| Step | Writes | Where |
| --- | --- | --- |
| 6 | A PlatformIO program | XIAO |
| 10 | Nothing stored: resets the core over JTAG | XIAO |
| 14 | **Erases the whole flash**: bootloader, partition table, application and NVS. Skips unless step 11 built the restore images. | XIAO |
| 16 | MicroPython at 0x0 | XIAO |
| 19 | Nothing stored: runs a short program in RAM | XIAO |
| 20 | `main.py` on the MicroPython filesystem | XIAO |
| 22 | Nothing: this erase is expected to be refused | XIAO |
| 23 | The four Arduino images, through the ROM loader. Flash outside them stays as MicroPython left it. | XIAO |

### Both boards: `telemetry.hil.ts`, 10 steps

Run it with the UNO as first board, then swap the ports and FQBNs to run it with the XIAO first,
as on macOS. Exports and recordings stay in the temporary bench folder.

```bat
set "EMBEDDED_MCP_HIL=1"
set "EMBEDDED_MCP_HIL_PORT=COM5"
set "EMBEDDED_MCP_HIL_FQBN=arduino:avr:uno"
set "EMBEDDED_MCP_HIL_PORT2=COM12"
set "EMBEDDED_MCP_HIL_FQBN2=esp32:esp32:XIAO_ESP32C3"
npm run test:hil -- test/hil/telemetry.hil.ts
```

| Step | Writes | Where |
| --- | --- | --- |
| 1 | AnalogTelemetry | First board |
| 9 | AnalogTelemetry | Second board |

A XIAO must already be running Arduino firmware for these uploads. If it was left on MicroPython,
use the ROM loader restore below first.

## If a suite stops midway

First make sure nothing still holds the port. Stopping with Ctrl+C can leave the server running:

```bat
powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object CommandLine -match 'dist.index.js' | Select-Object ProcessId,CommandLine"
taskkill /PID <id> /T /F
```

Only kill a process whose command line is this repository's `dist\index.js`. Run `arduino-cli board
list` again before any command below, then pick the row that matches the board.

| Board | State | Restore |
| --- | --- | --- |
| UNO | Any step | [Upload the sketch](#upload-the-sketch) |
| XIAO | `xiao-c3.hil.ts`, `telemetry.hil.ts`, `uno-r3.hil.ts`, or adapters steps 1 to 13 | [Upload the sketch](#upload-the-sketch) |
| XIAO | Adapters steps 14 to 23: blank or on MicroPython | [ROM loader restore](#rom-loader-restore) |
| Either | You want its original firmware back | [Write the backup](#write-the-backup) |

### Upload the sketch

From the repository root, with the right port:

```bat
arduino-cli compile --fqbn arduino:avr:uno --upload --port COM5 test\fixtures\sketches\AnalogTelemetry
arduino-cli compile --fqbn esp32:esp32:XIAO_ESP32C3 --upload --port COM12 test\fixtures\sketches\AnalogTelemetry
```

### ROM loader restore

This is what step 23 does. An upload through arduino-cli cannot do it: esptool's flasher stub gets
no serial data once MicroPython has run on this USB port, and arduino-cli reports only `exit
status 2`. A whole-chip erase fails the same way, so this overwrites the four regions and leaves
the rest of the flash alone.

```bat
set "RESTORE=%TEMP%\xiao-restore"
set "ESPTOOL=%LOCALAPPDATA%\Arduino15\packages\esp32\tools\esptool_py\5.0.0\esptool.exe"
arduino-cli compile --fqbn esp32:esp32:XIAO_ESP32C3 --output-dir "%RESTORE%" test\fixtures\sketches\AnalogTelemetry
dir /b "%LOCALAPPDATA%\Arduino15\packages\esp32\hardware\esp32"
copy "%LOCALAPPDATA%\Arduino15\packages\esp32\hardware\esp32\<version>\tools\partitions\boot_app0.bin" "%RESTORE%"
"%ESPTOOL%" --chip esp32c3 --port COM12 --before usb-reset --no-stub write-flash 0x0 "%RESTORE%\AnalogTelemetry.ino.bootloader.bin" 0x8000 "%RESTORE%\AnalogTelemetry.ino.partitions.bin" 0xe000 "%RESTORE%\boot_app0.bin" 0x10000 "%RESTORE%\AnalogTelemetry.ino.bin"
```

Put the newest version `dir` printed in place of `<version>`. Open a serial monitor at 115200 baud
afterwards: `a0:... a1:... up:...` ten times a second means it worked. With esptool 4 use
`--before usb_reset` and `write_flash`.

### Write the backup

`ESPTOOL` is the variable set above, in this window.

```bat
arduino-cli upload --fqbn arduino:avr:uno --port COM5 --input-file uno-before-tests.hex
"%ESPTOOL%" --chip esp32c3 --port COM12 --before usb-reset --no-stub write-flash 0x0 xiao-before-tests.bin
```

### Clean up this PC

The Servo library from `uno-r3.hil.ts` step 8 stays until you remove it. If you already used
Servo, leave it, because the step may have upgraded your copy. A suite that stopped can also leave
its bench folder behind.

```bat
arduino-cli lib uninstall Servo
dir /b /ad "%TEMP%\embedded-mcp itest-*"
```

Delete those folders by hand with `rmdir /s /q "<folder>"`. Downloads in `%USERPROFILE%\.platformio`
stay as a cache. No suite leaves anything on a board except what its table says.

## What could still differ

| Where | Why it is unproven | What you would see |
| --- | --- | --- |
| `xiao-c3.hil.ts` step 18 | The reset with `dtr: false` was seen on macOS. Windows may drive the lines differently. | The uptime or `resetLikely` check fails. Nothing is written. |
| Adapters steps 8 to 10 | probe-rs on Windows needs a WinUSB driver on the C3's JTAG interface, not on its serial one. | Step 8 fails with no probes, and 9 and 10 skip. The erase and restore still run. |
| PlatformIO steps | The bench folder has a space, which macOS runs have exercised. An ESP32 build also has long paths, and Windows limits them unless long paths are enabled. | `pio_build` fails, and the upload after it skips. |
| `uno-r3.hil.ts` steps 15 to 18 | The 1 Mbaud figures come from macOS's serial driver. | Lost or garbled lines at the higher rates. |
| Timing | The settle times were tuned on macOS, and Windows can take longer to bring a COM port back after a flash. | A step fails on a port that is missing for a moment. Re-run it before suspecting the code. |
