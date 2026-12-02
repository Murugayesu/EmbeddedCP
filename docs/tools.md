# Tools

The server has 59 tools. Thirteen are always on. The rest belong to an adapter, and
`EMBEDDED_MCP_ADAPTERS` chooses which adapters load. Every adapter's tools are registered
whether or not its toolchain is installed: a tool with a missing toolchain returns install
steps rather than disappearing.

Listing a tool here does not mean it has been proven. The
[verification status](../README.md#verification-status) names the tools and boards used
in recorded hardware runs; most tool paths remain unproven on real hardware.

## Tiers

The tier decides which gates apply. The server enforces them, not the client.

| Tier | Meaning | Gate |
| --- | --- | --- |
| `none` | Reads, and builds that stay in the project | Runs freely |
| `local` | Writes files or installs software, touches no hardware | Needs `confirm: true` |
| `normal` | Writes to or resets a device | Accepts `dryRun: true` |
| `high` | Erases, overwrites remote files, or runs arbitrary code on a device | Needs `confirm: true`, and accepts `dryRun: true` |

`none` does not always mean harmless to a running board. The tools below marked
**resets** or **stops the program** write nothing, but they disturb whatever is running.

Tools that write to or open a device need their target named on a real run, and a dry run
can only suggest one. The
[Safety section](../README.md#tools-must-be-told-which-device-to-use) gives the rule per
tool, and the exceptions.

## Always on

| Tool | Tier | What it does |
| --- | --- | --- |
| `embedded_doctor` | `none` | Checks which toolchains the server can find, whether ports can be listed and whether the project folders are usable. |
| `port_list` | `none` | Lists serial ports with the USB chip and likely board, without opening them. |
| `board_find` | `none` | Looks up a board by name or USB id and returns how to build and flash it. Reads a built-in table only. |

## Serial

| Tool | Tier | What it does |
| --- | --- | --- |
| `serial_open` | `normal` | Opens a buffered session on a port and returns its id. Opening asserts DTR, which resets most Arduino and ESP32 boards. `dtr: false` avoids that only on boards behind a USB-to-UART bridge: on USB-Serial-JTAG chips such as the ESP32-C3, and on native USB boards, the host's open can reset the board anyway. `resetLikely` in the result is `true`, `false` or `"unknown"`, and `resetReason` says why. Pass `telemetry: true` to start parsing numeric telemetry from the first line, and `telemetryCapacity` to set how many records it retains. |
| `serial_read` | `none` | Returns output since a cursor. Can wait, or stop when a line matches a pattern. |
| `serial_write` | `high` | Sends text or hex bytes to an open session; real writes need confirmation. |
| `serial_close` | `none` | Closes a session and frees the port. Buffered output stays readable for a while. |
| `serial_list` | `none` | Lists the sessions this server holds. |

## Telemetry

The [telemetry guide](telemetry.md) walks through the whole flow in order.

| Tool | Tier | What it does |
| --- | --- | --- |
| `telemetry_start` | `none`, or `local` with `recordTo` | Starts turning an open session's numeric lines into channels. Parsing starts now and does not backfill. Can force a parser, name the channels, set `capacity`, or record the run to a folder. |
| `telemetry_read` | `none` | Returns samples since a cursor, with per-channel last, min and max. Can wait for new samples or lines, downsample, and page through a long run. `sinceSample` and `maxSamples` count samples and text lines together. Reports `capacity`, and `windowStartT` and `windowEndT`, the arrival times of the oldest and newest records retained. |
| `telemetry_stop` | `none` | Stops parsing and finishes any recording. The buffer stays readable and exportable unless `release: true` frees it. |
| `telemetry_export` | `local` | Writes the retained samples to a new `.csv` file or a self-contained `.html` report inside a project directory. Refuses to overwrite an existing file. If the session closes part way, the file keeps what was read and the result says `truncated: true`. |

Auto-detection accepts comma-separated numbers, with an optional header line before the first row whose names are separated by commas or tabs, `label:value` pairs on one line, and one JSON object per line. A sketch that prints one reading per line, such as `temp:21` then `hum:40`, is recognised once that order repeats, for orders of up to 8 lines (a two-line order needs three passes), and each pass becomes one sample with `null` for any label it missed. A new label joins the order while there is room. Labels that do not repeat in order stay log lines. A value can carry a trailing unit from a fixed list, as in `temp:21.5C`, `v=3.3V` or `12.5 ms`. The unit is kept per channel in `units` and is not converted, so firmware that prints `950 ms` and then `1.2 s` keeps only the latest unit. Two matching lines are needed to confirm a shape, so the first sample can appear a line late. Lines that are not numeric are kept as log lines and share the cursor with samples, so a board that prints only text is still visible. `serial_read` is unaffected: the same bytes stay readable there.

A session retains 10,000 records by default, and `capacity` can raise that to 1,000,000. Samples and text lines share it, and the oldest go first. Retained line text is also capped, at 128 bytes per record of capacity up to 64 MiB, so a chatty board loses old lines sooner rather than using more memory. A full buffer of a million three-channel records holds a server process under 200 MB. Memory grows as records arrive, so a large capacity costs little until it fills. A smaller capacity keeps the newest records, and cursors stay valid across a change. The keys of a sample's `values` come in first-seen channel order, the same as `channels`, not the order the board printed them on that line.

### Keeping a run

By default the buffer holds the latest 10,000 records, which is about 100 seconds at 100 Hz. Two
tools save data, and they differ in what they can save:

- `telemetry_export` saves what the buffer holds now, on request. Anything already overwritten is
  gone. The result and an HTML report say how many records that was: all the session has lost or,
  with `sinceSample`, those after it. `droppedFrom` says which.
- `recordTo` on `telemetry_start`, or on `serial_open` with `telemetry: true`, keeps the whole run.
  Pass the absolute path of a folder inside a project root, with `confirm: true` because it writes
  files. Every record is
  added to `<recordTo>/<label-or-sessionId>-<start time>.csv` as it arrives, so a long run is not
  limited by the buffer. `telemetry_stop`, or the session ending, finishes the file and writes an
  `.html` report beside it.
  While the board keeps printing, a recording holds the session open and keeps the port, however
  long the run. If the board goes quiet for ten minutes, the session closes as usual and the
  recording ends with its report.

The report needs nothing else to open: it works offline and in light and dark. It holds the chart,
a table of minimum, maximum, mean, last value and count for each channel, the session's port, baud
rate and times, and the lines that were not numbers. Port and baud show as `unknown` if the session
has been cleared by then.

A report holds at most 200,000 samples and 2 million readings, so a run of 64 channels is reduced
after about 31,000 samples, along with the newest 20,000 lines and 8 MiB of line text, because a
browser could not load more and a long run must not fill memory. A longer run shows reduced points,
and says so, while its table still covers every sample. The CSV is always the complete record.

In a recorded CSV, a line has the time it reached the recorder, so lines cannot be placed exactly
among samples that arrived in the same USB packet. A channel first seen partway through takes a new
column on the right, and earlier rows simply have fewer cells. The header is kept up to date as the
run goes, so a run that ends without finishing still has every column name, but no report. It ends
with one empty column, which is spare room for those names, so a spreadsheet shows a blank column
on the right.

Saved files hold whatever the board printed, which can include passwords, and the port name, which
on Linux can include the board's USB serial number. Check a file before you share it.

## Telemetry dashboard

| Tool | Tier | What it does |
| --- | --- | --- |
| `telemetry_dashboard` | `local` for `start`, `none` for `stop` and `status` | Serves a live chart of an open session in the browser and returns its URL. |

An assistant cannot draw a live chart in chat, so this tool serves one. Call it with `action`:

- `start` needs a `sessionId` and `confirm: true`. It begins parsing if `telemetry_start` has not,
  and leaves a running parser alone, so options you set there are kept. It returns the URL, and
  also opens the default browser if you pass `openBrowser: true`. If the browser cannot be opened,
  the tool still succeeds and returns the URL to open by hand.
- `status` lists each session's URL and how many pages are connected.
- `stop` stops the server and ends every link.

The page plots each channel on an auto-scaling axis, with pause and resume, a toggle per channel,
a 10 s, 1 min or all window, the current value of each channel and CSV download. Beneath the
chart it shows the lines that did not parse as numbers, such as boot messages. It is not the full
serial log: read that with `serial_read`. The page keeps the latest 200,000 samples and works
offline. It stops itself after ten minutes with no page connected, and keeping a page open
counts as using the session, so the idle sweep leaves that session open.
When channels differ in size by more than 100 times, the page stacks them in up to four panels
over one time axis, so a small signal is not flattened by a large one. Units a board prints appear
beside each value.
See [Safety](../README.md#the-telemetry-dashboard) for how it is protected.

**Split channels** gives each channel its own panel, up to four, on the page and in a saved report.
With more than four channels, those closest in size share a panel. Your browser remembers the
choice, but the dashboard's port changes each time it starts, so on the live page it lasts until
the dashboard restarts.

The log shows binary noise from a restarting board in a shortened, readable form. Only the display
changes: saved files keep what the board sent.

A board that prints each reading on its own line, such as `temp:21` then `hum:40`, starts drawing
once that order has repeated. Lines from before that show in the log as well, because they could
not be told from a log until then. If the order is longer than 8 lines or never settles, the chart stays
on "Waiting for numeric data": call `telemetry_start` with `parser: "labelled"` first. That gives
one sample per line, which draws as joined lines, because a line that lacks a channel is not a
fault.

## Arduino

Adapter id `arduino`. Needs arduino-cli.

| Tool | Tier | What it does |
| --- | --- | --- |
| `arduino_list_boards` | `none` | Lists the ports arduino-cli sees and which it identified as a board. |
| `arduino_board_details` | `none` | Describes a board by FQBN. |
| `arduino_search_boards` | `none` | Searches known boards, including ones with no core installed. |
| `arduino_list_cores` | `none` | Lists installed cores. |
| `arduino_install_core` | `local` | Installs a core. |
| `arduino_lib_search` | `none` | Searches the library index. |
| `arduino_lib_list` | `none` | Lists installed libraries. |
| `arduino_lib_install` | `local` | Installs a library. |
| `arduino_resolve_libraries` | `none` | Compiles a sketch and works out which library provides each missing header, with candidates and why. `install: true` also needs `confirm: true`: it installs from the library index only, for headers with one clear answer, with the dependencies the plan lists, and compiles again. Anything less clear comes back as a question. Writes a build folder. |
| `arduino_compile` | `none` | Builds a sketch and returns diagnostics, section sizes and binary paths. Writes a build folder. |
| `arduino_upload` | `normal` | Compiles the current sources and uploads that build. Needs `port`, or `noPort: true` for a board that has none. If an esp32 upload to a native-USB port (vendor `303a`) fails because esptool's stub got no serial data, the error says so and points at `esp_flash` with `noStub: true`, since arduino-cli cannot be given `--no-stub`. A named port that `board list` identifies as another platform than the FQBN (`esp32:esp32` against `arduino:avr`) is refused with `BOARD_MISMATCH`, in a dry run too, unless `confirm: true`. A port with no identified board is allowed and the result says it was unchecked. |
| `arduino_chip_info` | `none` | **Resets.** Reads the signature an AVR bootloader reports and, by default, the whole flash, and compares the bootloader with the stock one. This does not identify the physical chip. Writes nothing. Needs `port`. Has its own `dryRun`, which can suggest one. |
| `arduino_doctor` | `none` | Checks arduino-cli, cores, the sketchbook and what is connected. |
| `arduino_ide_status` | `none` | Reports the Arduino IDE 2.x install, what it has open, whether its Serial Monitor is running, and a sketch's files. |
| `arduino_sketch_write` | `local` | Creates or updates source files in a sketch folder, with backups, and can open the sketch in the IDE. |

## ESP

Adapter id `espidf`. Needs ESP-IDF for builds, and esptool for device work.

| Tool | Tier | What it does |
| --- | --- | --- |
| `esp_build` | `none` | Runs `idf.py build` and returns diagnostics, sizes, memory use and images. Writes a build folder. |
| `esp_set_target` | `local` | Runs `idf.py set-target`, which replaces `sdkconfig`. The old file is copied first. |
| `esp_flash` | `normal` | Writes a built project, or raw images at offsets. Raw images also need `confirm: true`. |
| `esp_chip_info` | `none` | **Resets.** Reports chip model, revision, MAC and flash size. Writes nothing. Has no dry run. |
| `esp_erase_flash` | `high` | Erases the whole flash, including the bootloader and stored data. |
| `esp_decode_backtrace` | `none` | Turns panic text and an ELF into function, file and line. Touches no hardware. |
| `esp_doctor` | `none` | Explains why the ESP tools do or do not work. |

`esp_flash` and `esp_chip_info` take `noStub: true`, which adds esptool's `--no-stub` so only the
ROM loader is used. It is slower, and it is the fix when a chip on its own USB (Espressif VID
`303a`, e.g. an ESP32-C3 over USB-Serial-JTAG) fails with "No serial data received". On such a
port a failed first attempt with that text is retried once automatically with `--no-stub
--before usb-reset`, and the result says so. The retry is skipped when `noStub` is already set,
when `before` is `no-reset`, or when `chip` names a part without USB-Serial/JTAG.

`esp_erase_flash` never uses the ROM loader, which has no erase command. `noStub: true` is refused
with an explanation, and on a native-USB port whose stub gets no data it fails fast instead of
retrying. `esp_flash` with `images` and `noStub: true` still works there and overwrites only the
regions it is given; a true full erase needs the chip put into download mode by hand.

## STM32

Adapter id `stm32`. Needs STM32CubeProgrammer, and STM32CubeIDE for `stm32_build`. Tools
that reach a chip need `probe`, or `port` for the ROM bootloader.

| Tool | Tier | What it does |
| --- | --- | --- |
| `stm32_list_probes` | `none` | Lists ST-Link probes, their serial ports and any chip in USB DFU mode. |
| `stm32_info` | `none` | Attaches without resetting the chip and reports its name, flash, voltage and readout-protection level. |
| `stm32_build` | `none` | Builds an STM32CubeIDE project headlessly and returns diagnostics and memory use. Writes a build folder. |
| `stm32_flash` | `normal` | Writes `.elf`, `.hex`, `.srec` or `.bin` through an ST-Link or the ROM bootloader, and verifies it. |
| `stm32_erase` | `high` | Erases sectors or pages by number. Whole-chip erase also needs `EMBEDDED_MCP_ALLOW_MASS_ERASE`. |
| `stm32_reset` | `normal` | Resets the chip without touching flash, or leaves the ROM bootloader. |

## PlatformIO

Adapter id `platformio`. Needs PlatformIO Core.

| Tool | Tier | What it does |
| --- | --- | --- |
| `pio_boards` | `none` | Searches the boards PlatformIO supports. |
| `pio_init` | `local` | Creates a project for a board, or adds the board to one. Can download a toolchain. |
| `pio_build` | `none` | Builds a project and returns diagnostics, memory use and the firmware path. Refuses a project whose `targets` names fuses, erase or similar. Writes a build folder. |
| `pio_upload` | `normal` | Builds, then uploads firmware only. Needs `port`, or a stated debug probe. |

## Raspberry Pi Pico and UF2 boards

Adapter id `pico`. A `.uf2` on a UF2 drive needs no tools. picotool adds `.elf`, `.bin` and
resets.

| Tool | Tier | What it does |
| --- | --- | --- |
| `pico_list` | `none` | Finds UF2 drives, boards in BOOTSEL and running boards with USB serial. |
| `pico_info` | `none` | Identifies a firmware file, a UF2 drive or a board in BOOTSEL. Never resets a board. |
| `pico_flash` | `normal` | Copies a `.uf2` to a drive, or loads a file with picotool, after checking its family against the target. A real picotool load requires the board serial. |
| `pico_reboot` | `normal` | Moves a board between its application and BOOTSEL, with picotool or a 1200-baud touch. |

## MicroPython and CircuitPython

Adapter id `micropython`. MicroPython boards need mpremote. CircuitPython boards use their
CIRCUITPY drive. With two boards attached the second mounts under a numbered name, such as
`CIRCUITPY 1` on macOS or `CIRCUITPY1` on Linux, and both are found. On Windows each board is
its own drive letter. Numbered names are `[R]`: no second board has been tried.

No tool chooses between drives. With more than one mounted, `mpy_ls` stops with
`PORT_AMBIGUOUS` and lists each path and the board on it. `mpy_put` only writes to a drive named
in `drive`. With one mounted and no `drive` given, `mpy_ls` says which drive it listed.

| Tool | Tier | What it does |
| --- | --- | --- |
| `mpy_info` | `none` | **Stops the program** on the board named by `port`, and does not restart it. Reports firmware, board and free memory. With no `port` it opens nothing and lists candidates. |
| `mpy_ls` | `none` | **Stops the program** over a serial port, and does not restart it. Lists a directory. Reading a CIRCUITPY drive disturbs nothing. |
| `mpy_put` | `normal` | Copies a file or folder to the board, overwriting files of the same name. It cannot delete. A `boot.py` or `main.py` is `high` and needs `confirm: true`. |
| `mpy_run` | `high` | Runs a local `.py` file or a short snippet without saving it, and returns output and tracebacks. A real run needs `confirm: true`. Not for CircuitPython. |

## Debug probes

Adapter id `probe`. Needs probe-rs. OpenOCD is a fallback for `probe_flash` only. Tools that
reach a chip need `probe`.

| Tool | Tier | What it does |
| --- | --- | --- |
| `probe_list` | `none` | Lists attached debug probes of any vendor. Without probe-rs it says it cannot tell. |
| `probe_info` | `none` | Attaches through a probe and reports the chip it detects. Needs probe-rs. |
| `probe_flash` | `normal` | Writes `.elf`, `.hex` or `.bin` through a probe, with probe-rs or fixed OpenOCD templates. |
| `probe_reset` | `normal` | Resets the target without touching flash. Needs probe-rs. |

## Raspberry Pi computers

Adapter id `rpi`. Needs OpenSSH and key-based login. These are Linux computers, so nothing
is flashed.

| Tool | Tier | What it does |
| --- | --- | --- |
| `rpi_info` | `none` | Reports model, OS, temperature, throttling, memory, disk and enabled interfaces, locally or by one fixed script over SSH. |
| `rpi_deploy` | `high` | Copies a file or folder to a Pi with `scp` after confirmation. Runs and restarts nothing. Refuses `~/bin`, `~/sbin`, `~/.local` and a folder named `bin` deployed into a home directory, because those are on the login PATH. `/opt` and `/var/www` are allowed, but a service may execute what lands there. |
