# Changelog

All notable changes to this project are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and
this project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Verified on hardware on macOS, 1 Nov 2026: `esp_flash`, `esp_erase_flash`, `esp_chip_info`,
  `pio_upload`, `mpy_info`, `mpy_ls`, `mpy_run` and `mpy_put` on a Seeed XIAO ESP32-C3, and
  `arduino_upload` and `pio_upload` on an Arduino UNO R3, with both boards attached at once.
  Serial reads kept every byte at 921600 baud from the ESP32-C3 (110,920 lines in 10 s) and at
  1,000,000 baud from the UNO.
- `scripts/set-owner.mjs` fills in the GitHub owner in one step, and
  `.github/FIRST-PUSH.md` lists the commands for putting the project on GitHub.
- Telemetry: `telemetry_start`, `telemetry_read`, `telemetry_stop` and `telemetry_export`
  turn numeric serial output (CSV, `label:value` and JSON lines) into channels, and
  `serial_open` takes `telemetry: true` to start from the first line. Tested only against the
  scripted serial backend, never on a board. 57 tools.
- Telemetry reads trailing units such as `temp:21.5C`, `v=3.3V` and `12.5 ms`, and reports them
  per channel in `units`. Units come from a fixed list, so `12345 bytes` stays a log line.

### Changed

- The allowed-root check moved from the Arduino adapter to `src/core/paths.ts`.
- CircuitPython: numbered drives are found, such as `CIRCUITPY 1` on macOS and `CIRCUITPY1` on
  Linux. Tools still refuse to choose between drives. They now say which board is on each path,
  and which drive `mpy_ls` used when none was named. The numbered names have not been seen on
  real boards.
- CI tests Node 26 in every test job alongside 22 and 24, and runs Arduino integration on
  Intel macOS. Every action in `ci.yml` is pinned to a commit. No workflow has run.
- Releases: a new `check-tag` job refuses a tag whose commit is not on `main`, before anything
  holds a publish permission. It catches mistakes, because a tag can carry an edited workflow,
  so `RELEASING.md` also asks for a tag ruleset limiting who can create `v*` tags.
- Releases: prerelease versions no longer go to the MCP Registry, which has no equivalent of
  npm's `next` and could show one as latest. npm, GitHub and the registry now read one answer
  to whether a tag is a prerelease.
- `smoke-tarball --tarball` now runs the forbidden and required file checks on that tarball,
  and refuses a missing value or several matches rather than guessing.
- Preflight now checks `packaging/mcpb/manifest.json` for the `OWNER` placeholder and a missing
  repository.
- Preflight's history scan names the commit behind each finding and lists every commit a
  rewrite has to cover, and it no longer treats the configured owner's name as personal.
- `set-owner` and preflight ignore `GIT_DIR` and similar variables, so a hook cannot point
  them at another repository.
- Dependabot opens no pull requests until the repository is public.

### Fixed

- `serial_open` no longer reports `resetLikely: false` for a board that resets anyway. A XIAO
  ESP32-C3 restarted on open with `dtr: false` and `rts: false`, so the answer now comes from the
  port's USB identity. It can be `true`, `false` or `"unknown"`, and `resetReason` says why.
- macOS: the USB probe found no devices on macOS 27, where `SPUSBDataType` is empty even
  with a board attached. It now reads `SPUSBHostDataType` as well, links a `usbmodem` port
  named after a one-digit location, and can identify a board with no native serial binding.
- macOS: two hosts could keep port locks in different folders, because `TMPDIR` does not
  always reach the server. Every process of a user now reaches the same folder, whatever
  its environment holds. Set `EMBEDDED_MCP_LOCK_DIR` to use another one.
- macOS: tools installed with `pip` into the python.org Python are found without `PATH`,
  and so is OpenOCD from the Apple-silicon build of STM32CubeIDE. Neither has been seen
  with those tools installed.
- Linux, from reading the code and not yet run there: brltty is detected for USB ids with
  a leading zero such as FTDI's, snap advice names the snap and not its command, and
  plugdev advice covers Arch and Fedora, which have no such group.
- macOS: MicroPython discovery no longer runs `/usr/bin/python3` unless the Command Line Tools
  are installed, because without them that path opens an install dialog rather than failing.
  Homebrew and python.org interpreters are now tried first.
- Linux, from reading the code and not yet run there: snaps under `/var/lib/snapd/snap` are
  detected, as on Fedora, and the Raspberry Pi UART advice names both `/boot/firmware/config.txt`
  and `/boot/config.txt`.

### Security

- Linux: the udev rules gave anyone at the machine raw access to unrelated devices, such as
  a keyboard behind a hub. Each device is now matched by its own vendor and product id, and
  `hidraw` is limited to named debug probes (ST-Link, J-Link, DAPLink). A board with an
  unlisted id loses access until a line is added: see `packaging/linux/README.md`. These
  rules have not been loaded on Linux.
- Port locks: another local user could block a port for ever by planting a lock file, or
  have a symlink changed through the shared folder. Locks now live in a private folder for
  each user, `/tmp/embedded-mcp-<uid>/locks`, which is refused if another user owns it, it is
  a symlink, or others can write to it. A lock owned by someone else no longer blocks a port,
  and lock files are read with a size limit and never through a symlink. Two users on one
  machine no longer see each other's locks.
- Releases: `github-release` and `mcp-registry` now need the same `release` environment as
  the npm publish, and `RELEASING.md` makes the tag ruleset required, because the workflow
  cannot enforce these on its own. No workflow has run.
- Releases: the MCPB tool is pinned by the lockfile rather than fetched by `npx`, checkouts
  keep no credentials, and the package job installs without lifecycle scripts. Dependabot
  waits 7 days before proposing a new version.
- Releases: each MCPB bundle comes with `SHA256SUMS` and a build provenance attestation.
- Preflight: a scan that could not run now refuses rather than passing, the history scan
  reads merge commits, which it used to skip, and it also looks for GitLab tokens, JWTs,
  password assignments and bearer tokens.
- Port locks: breaking a stale lock could delete one another process had just taken, leaving
  two owners of one port. Creating and breaking a lock now take turns through a short-lived
  file for each port, and a lock that was displaced anyway is put back, including on volumes
  with no hard links. A relative `EMBEDDED_MCP_LOCK_DIR` is ignored with a warning, because it
  would mean a different folder to each process.
- macOS: a USB device could stop the probe with a malformed character reference in one of
  its strings, or claim another board's port with a short serial number.
- `npm test` and the install checks ran `--doctor` against the real machine, which ran
  `esptool version` beside any attached board. They now run it with no toolchain to find.

## [0.1.0] - 2026-10-31


Only three boards have been flashed on real hardware: on Windows, an Arduino UNO R3
through `arduino_upload` and a Seeed XIAO RP2040 through `pico_flash` and `arduino_upload`;
on macOS, a Seeed XIAO ESP32-C3 through `arduino_upload`. Everything else below is covered
by tests, or by real builds for the targets in `docs/boards.md`. The current code has never
run on Linux, and the GitHub workflows have never run.

### Added

- MCP server over stdio, serving both current and older protocol revisions. 53 tools.
- Arduino adapter on `arduino-cli`: board and library discovery, compile, upload,
  and companion tools for the Arduino IDE.
- ESP-IDF adapter: build, flash, whole-flash erase, chip identification, target
  management and panic decoding, with esptool 4 and 5.
- STM32 adapter on STM32CubeProgrammer and the STM32CubeIDE headless build, over an
  ST-Link or the ROM bootloader.
- PlatformIO adapter: board search, project creation, build and firmware upload.
- Raspberry Pi Pico and UF2 adapter: flashing through a UF2 drive or picotool, and
  rebooting between the application and BOOTSEL. Also covers other UF2 bootloaders.
- MicroPython and CircuitPython adapter: board information, file listing, copying files
  and running Python, through `mpremote` or a CIRCUITPY drive.
- Debug-probe adapter on probe-rs, with OpenOCD as a flashing fallback from a fixed
  template.
- Raspberry Pi computer adapter: reading facts and copying a project over OpenSSH.
- `board_find` and a catalog of 150 boards, with USB identification and a verification
  level per family.
- `EMBEDDED_MCP_ADAPTERS`, to limit the tool list for clients that cap the total.
- `arduino_chip_info`, which reads what an AVR board's bootloader reports and writes
  nothing. It cannot identify the physical chip, and opening the port resets the board.
- Serial monitoring with a native backend, and an `arduino-cli` fallback.
- Automatic discovery of toolchains in their real install locations on Windows,
  macOS and Linux, including for GUI-launched hosts that do not see the shell
  `PATH`.
- `--doctor`, which reports what is installed, with per-OS install steps for
  anything missing.
- Linux support in the doctor: USB probing through sysfs, and checks for serial group
  membership, udev rules, `brltty`, ModemManager, snaps and WSL.
- Stable `/dev/serial/by-id` and `/dev/serial/by-path` port names on Linux.
- udev rules for Linux in `packaging/linux`, included in the npm package.
- Server-enforced gates on tools that change a device, installed software or project
  files, with dry-run support and port leases that suspend and resume an open serial
  monitor.
- One-click MCPB bundle for desktop MCP hosts, with serial bindings for Windows,
  macOS and Linux on x64 and ARM64.
- MCP Registry metadata in `server.json`.
- Release tooling: a preflight check for leaks and version drift, and a tarball
  smoke test that installs the package into an empty directory.
- Documentation: setup guides for Windows, macOS, Linux and Raspberry Pi, a tool
  reference, a board matrix and a troubleshooting guide.

### Changed

- `arduino_upload` needs an explicit `port`, or `noPort: true` for a board that has none.
  It no longer takes the one matching board. A dry run may suggest a port.
- `esp_flash`, `esp_erase_flash` and `esp_chip_info` no longer open a port they detected
  by themselves. They need `port` or a configured default.
- `stm32_*` and `probe_*` tools that reach a device, and `arduino_chip_info`, need the probe
  or port named on a real run. A dry run may suggest one.
- `arduino_upload` compiles the current sources by default, and refuses stale binaries.
- CI is configured to cover Linux for the MCP and Arduino integration jobs, and adds ARM64
  Linux, ARM64 Windows and Intel macOS runners.
- Recorded tool output moved from `fixtures/` to `test/fixtures/`.

### Security

- Tools that write to a device or open its port refuse to pick a target by themselves. The
  exceptions are listed in the README's Safety section.
- `stm32_flash` and `probe_flash` refuse a firmware file that would write option bytes, OTP,
  UICR or FICR, on a dry run too.
- `pio_upload` refuses a project whose `targets` or upload settings reach fuses, erase or
  the bootloader.
- Port names must pass one strict whole-string check in every adapter, because some uploaders
  re-split or re-parse the port through a shell.
- `pio_build` and `pio_upload` need `confirm: true` when a project supplies its own code, such
  as `extra_scripts`, `!` values, `upload_command` or `upload_flags`.
- `arduino_upload` refuses the board options that erase the chip.
- OpenOCD runs from its scripts folder, so a config file planted in a project cannot be
  loaded in place of the real one.
- `rpi_deploy` refuses dotfiles, and `/home` or `/home/<user>` as a destination.
- Vulnerability reporting moved to `SECURITY.md`, through GitHub private advisories.
