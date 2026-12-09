# embedded-mcp

An MCP server that lets an AI assistant discover boards, build firmware, flash it and
read serial output on Windows, macOS and Linux. It drives the command-line toolchains
you already have, and it installs none of them itself.

## Verification status

**Read this before you rely on anything below. Most of the 59 tools and 150 cataloged
boards have never touched physical hardware (see
[docs/release-readiness-2026-12-09.md](docs/release-readiness-2026-12-09.md)).**

| Level | What it covers |
| --- | --- |
| **December 2026 Windows hardware runs (post-remediation)** | Two boards on Windows (`win32-x64`), each restored and verified after testing: **Arduino UNO R3** (`arduino_upload`, `arduino_chip_info`, serial read/write/disconnect, Firehose, PlatformIO), and **Seeed XIAO ESP32-C3** (`xiao-c3.hil.ts` `21/21` and `xiao-c3-adapters.hil.ts` `22/22` selected: `esp_flash`, `esp_erase_flash`, `esp_chip_info`, `pio_upload`, `mpy_*`, `probe_list`, `100/100` telemetry lines in 10 s with `0` dropped, and `100,292/100,292` Firehose lines in 10 s at `921,600` baud / `568.4 KiB/s` with `0` missing/dropped/corrupt/reversed; original 4 MiB flash restored and SHA-256 verified). `probe_info` and `probe_reset` were excluded on Windows C3 because inbox `WINUSB` on `MI_02` lacked `DeviceInterfaceGUIDs` in the host registry. |
| **Historical hardware runs (Oct/Nov 2026)** | Pre-remediation baselines (not re-run on the current candidate): Seeed XIAO RP2040 on Windows (`pico_flash`, `arduino_upload`), and macOS (1 Nov 2026) UNO R3 + XIAO ESP32-C3 including two-board `telemetry.hil.ts`. |
| **Compiled for real, nothing flashed** | A real toolchain built for named targets on Windows: AVR, megaAVR, Renesas, SAMD, **Arduino UNO Q** (`arduino:zephyr:unoq`), ESP8266, ESP32 through ESP32-P4, STM32F1, STM32F4, RP2040, RP2350 and Teensy. |
| **Not verified on this candidate** | Full 59-tool physical coverage. Physical `probe_info`/`probe_reset`/`probe_flash`, `stm32_flash`, `picotool`, UNO Q physical HIL, C3 ESP-IDF (`idf.py`), multi-board `telemetry.hil.ts`, Raspberry Pi, and any physical run on Linux. |

`stm32_flash` and `probe_flash` have not written to a real board.
Their tests use scripted subprocesses and recorded or hand-written tool output.

The first Arduino-only version was developed on a Mac. That says nothing about the code
as it stands now.

In the source and the docs, `[R]` means "read, not run": the behaviour came from
documentation or source and has not been executed. [docs/boards.md](docs/boards.md) gives
the level for each family.

## Supported boards

The catalog has 150 boards. The table shows the tool path for each family and the best
level reached so far. [docs/boards.md](docs/boards.md) has the full matrix and its gaps.

| Family | Tool path | Flash tools | Best level |
| --- | --- | --- | --- |
| AVR (UNO, Mega, Nano, Leonardo) | `arduino`, `platformio` | `arduino_upload`, `pio_upload` | Hardware, UNO R3 only (both tools) |
| megaAVR, Renesas (UNO R4), SAMD | `arduino` | `arduino_upload`, `pio_upload` | Compiled |
| SAM | `arduino` | `arduino_upload`, `pio_upload` | Unproven |
| Teensy | `arduino` | `arduino_upload`, `pio_upload` | Compiled |
| ESP32-C3 | `arduino`, `espidf`, `platformio`, `micropython` | `arduino_upload`, `esp_flash`, `pio_upload`, `mpy_put` | Hardware (XIAO ESP32-C3, all four) |
| ESP32, S2, S3, C2, C5, C6, H2, P4 | `espidf`, and `arduino` for most | `esp_flash`, and `arduino_upload` or `pio_upload` for most | Compiled |
| ESP8266 | `arduino` | `arduino_upload`, `pio_upload`, `mpy_put` | Compiled |
| STM32F1, F4 | `stm32` | `stm32_flash`, `arduino_upload`, `pio_upload`, `probe_flash` | Compiled |
| STM32F3, F7, G4, L4 | `stm32` | `stm32_flash`, `arduino_upload`, `pio_upload`, `probe_flash` | Unproven |
| STM32H7, U5 | `arduino`, `stm32` | `arduino_upload`, `pio_upload`, `stm32_flash`, `probe_flash` | Unproven |
| RP2040 | `arduino`, `pico` | `arduino_upload`, `pio_upload`, `pico_flash`, `mpy_put`, `probe_flash` | Hardware (XIAO RP2040) |
| RP2350 | `pico` | `pico_flash`, `arduino_upload`, `mpy_put`, `probe_flash` | Compiled |
| nRF52 | `arduino`, `probe` | `arduino_upload`, `pio_upload`, `probe_flash` | Unproven |
| nRF51, nRF53, nRF91 | `probe` | `probe_flash`, and `pio_upload` for nRF51 | Unproven |
| LPC, Kinetis, i.MX RT | `platformio` | `pio_upload`, `probe_flash` | Unproven |
| GD32V, K210 | `platformio` | `pio_upload` | Unproven |
| CH32V | `probe` | `probe_flash` | Unproven |
| Raspberry Pi computers | `rpi` | `rpi_deploy` copies files, it does not flash | Unproven |

A board missing from the catalog is not necessarily unsupported. `arduino_search_boards`
and `pio_boards` read the live lists, which are much longer.

The server has 59 tools. [docs/tools.md](docs/tools.md) lists each one.

To chart, record or save what a board prints, start with the
[telemetry guide](docs/telemetry.md).

## Quick start

`embedded-mcp` is not on npm yet, so `npm install` and `npx` return a 404. Install from a
clone. You need Node.js 22 or newer.

1. Build it, from a clone of this repository:

   ```bash
   npm ci
   npm run build
   ```

2. See what it finds on your machine. This prints a report and exits:

   ```bash
   node dist/index.js --doctor
   ```

3. Install a toolchain for your board, if the doctor did not find one. See
   [What each toolchain needs](#what-each-toolchain-needs).

4. Register the server with your client. Use the absolute path to `dist/index.js` in your
   clone. For Claude Code:

   ```bash
   claude mcp add embedded-mcp --env EMBEDDED_MCP_PROJECT_ROOTS=/path/to/firmware \
     -- node /path/to/embedded-mcp/dist/index.js
   ```

   `EMBEDDED_MCP_PROJECT_ROOTS` is the folder holding your firmware projects. Build and
   flash tools refuse to run without it.

5. Ask your assistant to work with a board. A normal first session on an Arduino is:

   | Step | Tool | Why |
   | --- | --- | --- |
   | 1 | `embedded_doctor` | Check the toolchain and the project folder |
   | 2 | `port_list` | See what is attached, without opening anything |
   | 3 | `board_find` | Learn how this board is built and flashed |
   | 4 | `arduino_compile` | Build the sketch |
   | 5 | `arduino_upload` with `dryRun: true` | See the exact command and target |
   | 6 | `arduino_upload` with `port` | Write it, once you have confirmed the board |
   | 7 | `serial_open`, then `serial_read` | Watch it run |

After the first npm publish, `npx embedded-mcp` will work, and that is the form
[docs/clients.md](docs/clients.md) shows.

## Client registration

MCP is an open protocol, so this works with any client that can start a local process.
[docs/clients.md](docs/clients.md) has a block to copy for each client, with Windows,
macOS and Linux notes. None of those blocks is recorded as tested on that client.

| Client | Config | Note |
| --- | --- | --- |
| Claude Desktop | `claude_desktop_config.json` | `mcpServers` |
| Claude Code | `claude mcp add` or `.mcp.json` | `--` before the command is required |
| VS Code (Copilot) | `.vscode/mcp.json` | Top-level key is `servers` |
| Cursor | `~/.cursor/mcp.json` | Reported to cap tools at about 40, see below |
| Codex CLI, ChatGPT desktop | `~/.codex/config.toml` | Raise `startup_timeout_sec` |
| Gemini CLI | `~/.gemini/settings.json` | Keep the hyphen in the server name |
| Antigravity | `~/.gemini/config/mcp_config.json` | |
| Windsurf | `~/.codeium/windsurf/mcp_config.json` | |
| Zed | `context_servers` in settings | May need `"source": "custom"` |
| JetBrains, Continue | In-app settings, `config.yaml` | JetBrains needs AI Assistant 2026.1 or newer |

ChatGPT on the web cannot use this server, because its connectors need a remote HTTPS
endpoint. The ChatGPT desktop app can.

**Too many tools.** 59 tools is more than the roughly 40 that some clients allow across
all servers, and the extra tools are dropped without warning. Enable only what you use
with `EMBEDDED_MCP_ADAPTERS`:

| Value | Tools |
| --- | --- |
| `arduino` | 28 |
| `arduino,espidf` | 35 |
| `arduino,platformio` | 32 |
| `espidf` | 20 |
| `stm32,probe` | 23 |
| `pico,micropython` | 21 |
| `platformio` | 17 |

Thirteen tools are always on: `embedded_doctor`, `port_list`, `board_find`, the five
`serial_*` tools and five `telemetry_*` tools, including `telemetry_dashboard`. The ids are
`arduino`, `espidf`, `stm32`, `platformio`, `pico`, `micropython`, `probe` and `rpi`.
An unknown id prevents startup with a configuration error. `auto` or `all` enables
every adapter.

## What each toolchain needs

You only need the ones for your boards. The server does not install any of them. Desktop
clients often do not pass your shell's `PATH`, so the server also searches the usual
install locations, and the doctor reports every place it looked.

| Tool path | Needs | Windows | macOS | Linux |
| --- | --- | --- | --- | --- |
| `arduino` | arduino-cli, or Arduino IDE 2.x which bundles it | `winget install ArduinoSA.CLI` | `brew install arduino-cli` | Install script |
| `espidf` | ESP-IDF, which brings esptool | `winget install Espressif.EIM-CLI`, then `eim install` | `brew install eim`, then `eim install` | EIM from Espressif's package repository, then `eim install` |
| `stm32` | STM32CubeProgrammer, and STM32CubeIDE for `stm32_build` | ST installer | ST installer | ST installer and ST's udev rules |
| `platformio` | PlatformIO Core, on Python 3.9 or newer | `python get-platformio.py` | `brew install platformio` | `python3 get-platformio.py` |
| `pico` | Nothing for a `.uf2` on a UF2 drive. picotool for `.elf` and `.bin` | pico-sdk-tools release. RP2040 needs WinUSB | `brew install picotool` | `sudo apt install picotool` on Debian 13, plus udev rules |
| `micropython` | mpremote. Nothing for a CIRCUITPY drive | `pipx install mpremote` | `pipx install mpremote` | `pipx install mpremote` |
| `probe` | probe-rs, or OpenOCD as a flashing fallback | Installer script, or xPack OpenOCD | `brew install probe-rs`, `brew install open-ocd` | Installer script, or `sudo apt install openocd`, plus udev rules |
| `rpi` | OpenSSH `ssh` and `scp`, with key-based login | Usually included | Included | Usually included |

The full steps, USB drivers and permissions are in the guides for
[Windows](docs/platforms/windows.md), [macOS](docs/platforms/macos.md),
[Linux](docs/platforms/linux.md) and [Raspberry Pi](docs/platforms/raspberry-pi.md).
Those guides say which steps were run and which were only read. The macOS guide says
what has run on a Mac. The Linux and Raspberry Pi guides were not run at all.

## Configuration

Settings come from four places. Later ones win: built-in defaults, a JSON config file,
environment variables, command-line flags.

Everything is optional except the project roots.

### Environment variables

| Variable | Meaning |
| --- | --- |
| `EMBEDDED_MCP_PROJECT_ROOTS` | Folders the server may build and flash from. Separate them with `;` on Windows and `:` on macOS and Linux. With none set, every tool that takes a project path refuses to run. |
| `EMBEDDED_MCP_ADAPTERS` | Comma-separated adapters to enable, or `auto` for all. See [Too many tools](#client-registration). |
| `EMBEDDED_MCP_CONFIG` | Path to a JSON config file. Default `config.json` in `%APPDATA%\embedded-mcp` on Windows, or `~/.config/embedded-mcp` on macOS and Linux. On Linux, `XDG_CONFIG_HOME` replaces `~/.config` when it is set. |
| `EMBEDDED_MCP_CONFIRM` | `destructive` (default) gates `local` and `high` tier tools. `never` removes that gate. `always` adds `normal` tier tools, so a real run of a device write needs `confirm: true`. |
| `EMBEDDED_MCP_ALLOW_MASS_ERASE` | Set to `1`, `true`, `yes` or `on` to allow `stm32_erase` with `all: true`. Off by default. |
| `EMBEDDED_MCP_DEFAULT_PORT` | Port used by `serial_open`, `esp_flash`, `esp_erase_flash` and `esp_chip_info` when none is passed. It counts as naming a port, so set it only if that port always holds the same board. Other tools ignore it. |
| `EMBEDDED_MCP_DEFAULT_BAUD` | Default for `serial_open`. Default 115200. |
| `EMBEDDED_MCP_SERIAL_BACKEND` | `auto` (default), `native` or `arduino-cli`. The `arduino-cli` backend cannot control DTR or RTS. |
| `EMBEDDED_MCP_MAX_RESULT_CHARS` | Ceiling on one tool result. Default 40000. |
| `EMBEDDED_MCP_CACHE_DIR` | Where discovery results, captured ESP-IDF environments and sketch backups go. |
| `EMBEDDED_MCP_LOCK_DIR` | Where cross-process port locks live. Every copy of the server must use the same folder. |
| `EMBEDDED_MCP_LOG_LEVEL` | `silent`, `error`, `warn`, `info` (default), `debug` or `trace`. Logs go to stderr. |
| `EMBEDDED_MCP_LOG_FORMAT` | `pretty` (default) or `json`. |
| `EMBEDDED_MCP_DEFAULT_FQBN` | Read into the configuration, but no tool uses it yet. |
| `EMBEDDED_MCP_DEFAULT_TIMEOUT_MS` | Read into the configuration, but no tool uses it yet. |
| `EMBEDDED_MCP_ALLOW_IRREVERSIBLE` | Read into the configuration, but no tool uses it. It does not unlock anything in the never-exposed list. |

**Note on `always`.** Every `normal` tier tool takes a `confirm` input. Under
`EMBEDDED_MCP_CONFIRM=always`, a call without `confirm: true` is refused, and a dry run still
works without it.

### Tool locations

Set these when discovery cannot find a tool.

| Variable | Tool |
| --- | --- |
| `ARDUINO_CLI_PATH` | arduino-cli |
| `ARDUINO_IDE_PATH` | Arduino IDE 2.x, read by the tool search rather than the config loader |
| `IDF_PATH` | ESP-IDF checkout |
| `ESPTOOL_PATH` | esptool |
| `STM32_PROGRAMMER_CLI_PATH` | STM32CubeProgrammer CLI |
| `STM32CUBEIDE_PATH` | STM32CubeIDE launcher, read by the tool search rather than the config loader |
| `OPENOCD_PATH` | OpenOCD |
| `PIO_PATH` | PlatformIO |
| `PICOTOOL_PATH` | picotool |
| `MPREMOTE_PATH` | mpremote |
| `PROBE_RS_PATH` | probe-rs |
| `SSH_PATH`, `SCP_PATH` | OpenSSH client |
| `NRFUTIL_PATH` | nrfutil. Accepted, but no adapter drives it yet |

### Command-line flags

| Flag | Meaning |
| --- | --- |
| `--allowed-root <dir>` | A folder the server may use. Repeat it for several. `--project-root` is the same. |
| `--tool-path <id>=<path>` | An explicit path for a tool, such as `arduino-cli=/opt/tools/arduino-cli`. |
| `--config <file>` | Read settings from this JSON file. |
| `--log-level <level>` | Same values as `EMBEDDED_MCP_LOG_LEVEL`. |
| `--doctor` | Report what is installed, then exit. Add `--json` for machine-readable output. |
| `--version`, `--help` | Print and exit. |

## Safety

The confirmation gates are enforced by the server, because no client can be relied on to
act on tool annotations. A dry run writes nothing and takes no port lease. Every tool refuses
an argument it does not declare, so a misspelled `dry_run` is an error rather than a real
write.

| Tier | Meaning | Gate |
| --- | --- | --- |
| `none` | Reads, and builds that stay in the project | Runs freely. Some tools in this tier still reset a board by opening its port: see [docs/tools.md](docs/tools.md) |
| `local` | Writes files or installs software, touches no hardware | Needs `confirm: true` |
| `normal` | Writes to or resets a device | Accepts `dryRun: true` to preview the exact command. `esp_flash` also needs `confirm: true` for raw images |
| `high` | Erases, overwrites remote files, or runs arbitrary code on a device | Needs `confirm: true`, and accepts `dryRun: true` |

### Tools must be told which device to use

Tools that write to a device or open its port refuse to pick a port or target by
themselves, and need one named. A dry run may show a suggested port, but only a later call
that names it will act on it.

This is stricter than usual because a tool that chooses its own port can overwrite the
wrong board. "Only one board matches" is not consent. A clone, a second project on the
desk and a board in use all look like the one you meant. Run `port_list` immediately
before any device command, because a board can be attached at any time.

| Tools | Name the target with | With nothing named |
| --- | --- | --- |
| `arduino_upload` | `port`, or `noPort: true` for a DFU or BOOTSEL board whose uploader takes no port | Stops before compiling and lists candidates, even if one board matches. A dry run may suggest the one match |
| `arduino_chip_info` | `port` | Stops without opening anything. A dry run may suggest the one board matching the FQBN |
| `esp_flash`, `esp_erase_flash`, `esp_chip_info` | `port`, or `EMBEDDED_MCP_DEFAULT_PORT` | Stops without opening anything. A dry run of the flash or erase may suggest the one ESP-style port |
| `stm32_flash`, `stm32_erase`, `stm32_info`, `stm32_reset` | `probe`, the ST-Link serial from `stm32_list_probes`, or `port` for the ROM bootloader | Stops, even if one ST-Link is attached. A dry run of the flash, erase or reset may suggest it |
| `probe_flash`, `probe_info`, `probe_reset` | `probe`, from `probe_list` | Stops, even if one probe is attached. A dry run of the flash or reset may suggest it |
| `pio_upload` | `port`, or a debug probe stated in `upload_protocol` or the `probe` argument | Stops. A project's own `upload_port` is not used by itself, because it may be out of date or a pattern |
| `pico_flash` | `volume` for a UF2 drive, or `serial` for picotool | Stops. A dry run may show the one attached drive or BOOTSEL board; a real picotool load needs the serial |
| `pico_reboot` | `port` or `serial` for a running board | picotool can reach only a board already in BOOTSEL. The serial touch stops |
| `mpy_put`, `mpy_run` | `port`, or `drive` for `mpy_put` on CircuitPython | Stops and lists candidates |
| `mpy_info`, `mpy_ls` | `port`, or `drive` for `mpy_ls` | `mpy_info` opens nothing and lists candidates. `mpy_ls` stops, except that it reads a single mounted CIRCUITPY drive, which disturbs nothing |
| `serial_open` | `port`, or `EMBEDDED_MCP_DEFAULT_PORT` | Stops |
| `rpi_deploy` | `host`, which is required | The call is invalid |

**Exceptions in the current code.** These tools do not yet follow the rule. Treat them
with care, and always pass the target.

| Tools | What they do |
| --- | --- |
| `probe_flash` through OpenOCD | OpenOCD cannot list probes, so it needs `openocdInterface` plus the probe's serial or `anyProbe: true`, and `anyProbe` takes the first match |
| `pio_upload` through a debug probe | PlatformIO takes the first such probe it finds, so unplug any others |

### Never exposed

No tool asks a toolchain to do these, and no setting or `confirm` value changes that:

- eFuse burning, secure boot and flash encryption. These are turned on by the firmware's
  first boot, so the build's `config/sdkconfig.json` is read and a build that enables them
  is refused by `esp_flash`, from a project or from images, and by `pio_upload` of an
  ESP-IDF project. Images with no build configuration beside them, such as a downloaded
  release, cannot be checked, and the dry run says so before you confirm
- STM32 readout protection level 2, RDP regression, option-byte and OTP writes, and
  external loaders. The firmware guard covers known protected ranges; the STM32WB0/WL3
  readout-protection location remains unverified, so do not rely on that guard as complete
  coverage for those chips
- Nordic APPROTECT and `nrf-recover`
- RP2350 OTP, and picotool's `otp`, `seal`, `encrypt`, `partition`, `erase` and `config`
- PlatformIO targets other than a build or a firmware upload, such as `fuses`, `erase`,
  `bootloader` and `uploadfs`
- Arbitrary shell, free-form CLI arguments and free-form debugger commands
- Remote execution on a Raspberry Pi. `rpi_deploy` only copies files, and `rpi_info` sends
  one fixed script

This list limits the commands the server sends. It does not limit the code you choose to
put on a device, because firmware you flash and Python you run can do whatever the chip
allows.

### Running Python on a MicroPython board

`mpy_run` runs arbitrary Python on the board, which is its purpose. It can do anything that
code can do: `import os; os.remove('main.py')` deletes a file, and `machine.mem32` reads and
writes registers. Depending on the chip, that can include settings on the list above. The
server does not read or filter the code, and the firmware guard below does not apply to it.

What the server does guarantee:

- `mpy_run` with `code` or `file` is gated like an erase (`high`): a real run needs `confirm: true`,
  because a snippet can reach protections this server refuses to expose (nRF UICR and
  APPROTECT, the ESP eFuse controller, STM32 option bytes) through `machine.mem32`. Running a
  Either form needs a named `port` and accepts `dryRun: true` to show the
  exact code first.
- There is no tool that deletes a file or opens a REPL. `mpy_info` sends one fixed script, and
  no input to `mpy_ls` or `mpy_info` can become code. Board paths and file names copied with
  mpremote cannot contain quotes, backslashes or control characters, because older mpremote
  versions paste paths into Python.
- `mpy_put` can overwrite files but not remove them. A `boot.py` or `main.py` it copies runs on
  every boot, which is the `code` form made permanent, so copying one (or naming one as the
  destination) is `high` and needs `confirm: true`.

### Other guards

- `stm32_flash` and `probe_flash` read a firmware file before using it, on a dry run too.
  A `.hex`, `.elf`, `.srec` or `.bin` that would write STM32 option bytes, OTP or system
  memory, Nordic UICR or FICR, or peripheral registers is refused. `probe_flash` applies the
  STM32 or Nordic ranges according to the chip it is given. There is no override: strip the
  section from the file instead.
- A `platformio.ini` can run code on your computer. `pio_build` and `pio_upload` stop and
  need `confirm: true` when a project sets `extra_scripts`, `!` values, `upload_command`,
  `upload_flags` or similar. A library fetched during the build can still run its own
  scripts, and this check cannot see those.
- Port names pass one strict check in every tool, because some uploaders re-parse them
  through a shell.
- Paths must sit inside the project roots, and are checked before anything runs.
- `rpi_deploy` refuses a folder holding any hidden file or folder, at any depth, on a dry
  run too. That keeps SSH keys and login scripts off the Pi and secrets such as `.env` on this
  machine, and it also means a folder with `.git` or `.venv` must be cleaned first. The remote
  path can be `~` or a folder under it, a folder below `/home/<user>/`, or a path under `/opt`,
  `/srv`, `/tmp`, `/mnt`, `/media` or `/var/www`, but never `/home` or `/home/<user>` itself.
- Subprocesses start from an argument array, never a shell string, so a filename with a
  space or a semicolon is data. On Windows, batch files have to go through `cmd.exe`, so
  unsafe arguments are rejected rather than escaped.
- The executable always comes from discovery or your configuration, never from a tool
  argument.
- `arduino_upload` compiles the current sources by default, and a failed compile writes
  nothing. With `compile: false` it refuses binaries that do not match the sources.
- A device write takes a port lease, so an open serial session on that port is suspended
  and resumed.

### The telemetry dashboard

`telemetry_dashboard` serves a live chart of a serial session from a small web server inside
this process. The page and its data stay on your computer. The
[telemetry guide](docs/telemetry.md#how-the-page-is-protected) covers this in more detail:

- It listens on `127.0.0.1` only, so nothing else on your network can reach it. It never binds
  another address, and the port is chosen at random.
- Each start makes a new random token, and the URL needs it. A request with a wrong token gets
  an empty 404. Starting again after a stop makes old links stop working.
- The page loads nothing from the internet: no CDN, no fonts, no analytics. No data leaves the
  machine. A strict content security policy blocks anything else, and text from the board is
  shown only as text, so a board cannot run script in the page.
- It starts only when asked, stops after ten minutes with no page connected, and stops with the
  server. Starting it needs `confirm: true`, because it opens a socket. `status` and `stop` do
  not.
- Treat the URL as a password while the dashboard runs, because anyone holding it can read the
  data. `openBrowser` never puts it on a command line, where another user on a shared computer
  could read it. The browser gets a separate link that works once, expires after 60 seconds and
  redirects to the page. Until the browser uses that link, another user who read it from the
  process list could use it first, so on a shared computer open the returned URL by hand.

### Saved telemetry files

`telemetry_export` and `recordTo` write files only inside your project roots and never overwrite
one. `recordTo` needs `confirm: true`, so nothing is saved unless a call asks for it.

An HTML report is meant to be opened later and passed around, so it is built to be safe to open:
its own content security policy lets it make no network connection, and text from the board stays
as data rather than page content. A board cannot make the file run script, or reach out to
anything.

That protects the person opening the file, not what is in it. Reports and CSV files hold whatever
the board printed, which can include Wi-Fi passwords or keys. A report also names the port, and on
Linux a by-id port path includes the board's USB serial number. Check a file before you share it.

## Troubleshooting

Run the doctor first. It reports every location it searched, not only the result.

```bash
node dist/index.js --doctor
```

[docs/troubleshooting.md](docs/troubleshooting.md) is organised by symptom and error code.

## Development

```bash
npm ci
npm run build
npm run lint
npm run typecheck
npm test              # unit and packaging tests (--maxWorkers=2), no hardware or toolchain needed
npm run test:mcp      # starts the built server and speaks MCP to it
```

| Command | What it does |
| --- | --- |
| `npm run test:integration` | Real toolchain builds. Skips what is not installed |
| `npm run test:hil` | Writes to a real board. Opt-in, see [CONTRIBUTING.md](CONTRIBUTING.md) |
| `npm run audit` | Full-tree dependency audit (records the dev-only `mcpb`/Zod 3 exception) |
| `npm run preflight` | Release preflight checks for leaks, manifest parity, and changelog |
| `npm run smoke:tarball` | Packs the package, installs it into an empty folder and runs it |
| `npm run build:mcpb` | Builds the MCPB bundle for desktop MCP hosts |

Only run the hardware tests against a board whose firmware you are happy to lose, with
any others unplugged.

[CONTRIBUTING.md](CONTRIBUTING.md) covers the architecture and how to write an adapter.
[docs/decisions.md](docs/decisions.md) records why things are the way they are, and
[SECURITY.md](SECURITY.md) explains how to report a vulnerability.

## License

MIT
