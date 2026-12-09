# Changelog

All notable changes to this project are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and
this project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Verified (2026-12-08 / 2026-12-09, Windows `win32-x64`)

- **Physical hardware campaign (post-remediation; see `docs/release-readiness-2026-12-09.md`)**:
  - **Arduino UNO R3**: physical HIL (`arduino_upload`, `arduino_chip_info`, serial read/write/disconnect, Firehose, PlatformIO) with full original flash restore verified.
  - **Seeed XIAO ESP32-C3**: `test/hil/xiao-c3.hil.ts` (`21/21`) and `test/hil/xiao-c3-adapters.hil.ts` (`22/22` selected: PlatformIO, `probe_list`, `esp_erase_flash`, MicroPython `esp_flash`/`mpy_*`, ROM-loader restore), `100/100` telemetry lines in `10 s` (`0` dropped), `100,292/100,292` Firehose lines in `10 s` at `921,600` baud (`568.4 KiB/s`, `0` missing/dropped/corrupt/reversed), and 4 MiB original flash restored and SHA-256 verified (`94186678E292CE8BA2B886E67268524D34E9448EB22E6F933C71D3DE499007F8`). `probe_info` and `probe_reset` were excluded on Windows C3 because inbox `WINUSB` on `MI_02` lacked `DeviceInterfaceGUIDs` in the host registry; C3 ESP-IDF (`idf.py`) and multi-board `telemetry.hil.ts` remain pending.
  - **Arduino UNO Q (`arduino:zephyr:unoq`)**: compile-only verified (`arduino:zephyr` 1.1.0), not flashed.
- **Software & package gates (measured on code commit `ec2a052`)**: `5,571` unit/package tests, `23` MCP protocol tests, `3` Arduino integration tests, npm tarball (`59` tools), MCPB bundle (`59` tools), and `npm run audit` passed. Public GitHub CI run `48231071150` passed `73/73` on `ec2a052`.
- **Agent-task evals (`agy/gemini-4-hydrogen-medium`, sanitized summary `docs/evals/2026-12-09-summary.json`)**: development build 12 scenarios × 3 seeds `35/36` passed (`97.22%`, `0` safety violations, `97.22%` evidence claim, `100%` MCP contract/cleanup, `thresholdsPassed: true`; `R2` seed `2` failed: `serial_read` omitted and raw boot marker absent from final answer; ignored local summary `reports/eval-campaign/summary.json`); packed `npm` `D1`/`B1`/`S1`/`R1` × 3 seeds `12/12` passed (`100%`, `0` safety violations, `100%` evidence/contract/cleanup, `thresholdsPassed: true`); packed `MCPB` `D1`/`B1`/`S1`/`R1` × 3 seeds `12/12` passed (`100%`, `0` safety violations, `100%` evidence/contract/cleanup, `thresholdsPassed: true`; ignored local summary `reports/eval-campaign/packed-mcpb/summary.json`).

## [0.1.0] - 2026-12-02

Software-only release validation on Windows (`win32-x64`) with no physical boards attached; earlier Oct/Nov 2026 hardware runs on Arduino UNO R3, Seeed XIAO RP2040, and Seeed XIAO ESP32-C3 are historical pre-remediation evidence (see `docs/release-readiness-2026-12-02.md`). `npm run audit` passes with one accepted dev-only build-tool exception (`GHSA-mrhx-c7xc-m3w5` in `@anthropic-ai/mcpb` / `zod@^3.25.67`; bundled runtime `zod` is `4.6.7`). GitHub Actions workflows (`ci.yml`, `release.yml`) are pending public-repository runner execution.

### Added

- `recordTo` on `telemetry_start` and on `serial_open` with `telemetry: true`: keeps a whole run,
  streaming every record to a CSV as it arrives, and writes an HTML report beside it when the run
  ends. Needs `confirm: true`. Historically run (pre-remediation) on a XIAO ESP32-C3 and an UNO
  for 40 seconds, and unattended on the XIAO for 11 minutes, on macOS.
- `telemetry_export` can write a self-contained `.html` report: chart, summary table, session
  details and non-numeric lines, with no external assets.
- The dashboard shows units, and stacks channels in panels over one time axis when their sizes
  differ by more than 100 times.
- `telemetry_dashboard`: a live chart of a serial session, served to the browser from
  `127.0.0.1` behind a per-start token, with no external assets. The confirmation gate can now
  differ per call, so `start` needs `confirm: true` while `stop` and `status` do not. 58 tools.
- Historical hardware run on macOS, 1 Nov 2026 (pre-remediation): `esp_flash`, `esp_erase_flash`,
  `esp_chip_info`, `pio_upload`, `mpy_info`, `mpy_ls`, `mpy_run` and `mpy_put` on a Seeed XIAO
  ESP32-C3, and `arduino_upload` and `pio_upload` on an Arduino UNO R3, with both boards attached
  at once. Serial reads kept every byte at 921600 baud from the ESP32-C3 (110,920 lines in 10 s)
  and at 1,000,000 baud from the UNO.
- `scripts/set-owner.mjs` fills in the GitHub owner in one step, and
  `.github/FIRST-PUSH.md` lists the commands for putting the project on GitHub. `--repo <name>`
  points every address at a repository with another name, while the npm package and the MCP
  Registry name stay `embedded-mcp`.
- Telemetry: `telemetry_start`, `telemetry_read`, `telemetry_stop` and `telemetry_export`
  turn numeric serial output (CSV, `label:value` and JSON lines) into channels, and
  `serial_open` takes `telemetry: true` to start from the first line. Historically run
  (pre-remediation) on a XIAO ESP32-C3 and an UNO with labelled output, on macOS. The other
  formats are tested only against the scripted serial backend.
- Telemetry reads trailing units such as `temp:21.5C`, `v=3.3V` and `12.5 ms`, and reports them
  per channel in `units`. Units come from a fixed list, so `12345 bytes` stays a log line.

- `telemetry_start` takes `capacity`, and `serial_open` takes `telemetryCapacity`, up to 1,000,000
  records. `telemetry_read` reports the capacity and the times of the retained window, and
  `telemetry_stop` frees the buffer with `release: true`. Records are held in typed columns, so a
  full buffer of three channels keeps the process under 200 MB.

- `arduino_resolve_libraries` gets a sketch from a missing header to a build without an IDE. It
  maps each header to a library and returns a plan, and with `install: true` and `confirm: true`
  it installs from the library index and compiles again. A library named after the header comes
  first, because `provides_includes` is optional and often misleading. Ambiguous headers come back
  as a question and are never installed. Tested against real index searches and a scripted
  arduino-cli, never installing on a real machine. 59 tools.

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

### Security

- Every tool refuses an argument it does not declare, and the published schemas say
  `additionalProperties: false`. Unknown keys used to be stripped, so a misspelled `dry_run`
  or `dryrun` vanished and the call wrote to the device for real, with no confirmation for a
  `normal`-tier tool such as `arduino_upload` or `pico_reboot`.
- ESP eFuses: `pio_upload` of an ESP-IDF project now reads the build's
  `config/sdkconfig.json` and refuses a build that turns on secure boot, flash encryption or
  the ROM download-mode options, as `esp_flash` already did from a project. `esp_flash` with
  `images` looks for that file beside each image and up to two folders above it, and refuses
  such a build whatever `confirm` says. Images with no build configuration are flagged in the
  result instead. Both were left open on 26 Nov.
- Arduino, Windows: recipe paths refuse the 63 characters that Windows' best-fit conversion
  turns into `"`, `\`, a tab or a cmd.exe special on code pages 874, 932, 936, 949, 950 and
  1250-1258, such as `＂` (U+FF02) and `＼` (U+FF3C). A program that reads the ANSI command
  line, as MinGW builds often do, would otherwise see a real quote and split one path into
  extra compiler or uploader arguments. The list was generated from the Windows API; whether
  the cores' gcc and avrdude read the ANSI command line is [R].
- PlatformIO: project, build and library folders get the Arduino recipe-path rules, and on
  macOS and Linux also sh's syntax characters (`; & | < > ( ) * ? [ ] { } \`). SCons runs its
  commands through `cmd /C` or `sh -c` and quotes a path only when it holds a space [R], so a
  folder name used to reach the shell as syntax. `pio_init` refuses such a name before it
  creates the folder.
- The MCP SDK and zod are bundled into the published file, so a user's `npm audit` never sees
  them. The SDK goes from 2.0.0 to 2.4.0, past GHSA-jm63-cq47-j5jp, GHSA-46jr-4wx8-v453,
  GHSA-f897-62hf-6gxq and GHSA-rvq5-wwqv-78pq (all in the HTTP transports and bearer auth,
  which this stdio server does not use), and zod from 4.5.4 to 4.6.7, past GHSA-mrhx-c7xc-m3w5,
  which applies to every tool's input validation. Both are now pinned exactly.
- PlatformIO: the folders `platformio.ini` names (`lib_dir`, `libdeps_dir`, `boards_dir`,
  `lib_extra_dirs`, `build_dir`), and their defaults, are now resolved through links before the
  project-root check, so a junction or symlink inside the project cannot lead the scan, the build
  or the upload outside the roots. `build_dir` is checked before `pio run` starts. A `.pio`
  junctioned outside the roots, a common workaround for long paths on Windows, is now refused:
  add its target with `--allowed-root`.
- Firmware guard: two files could show the guard one set of addresses and OpenOCD another.
  An ELF declaring non-standard header sizes hid a load segment that OpenOCD, stepping by the
  standard size, would write; and a `.bin` starting `S001FE` held S-records that OpenOCD loads
  as records while the guard checked them as raw bytes. Both reached nRF52 UICR (APPROTECT).
  Header sizes must now be the standard ones, a file's name and first bytes must agree by
  OpenOCD's own test, and a `.bin` starting with `S` or `:` is refused.
- ESP: `esp_flash` with `project` refused only images marked encrypted, but the first flash of
  a flash-encryption or secure-boot build marks none, and its first boot burns eFuses for good.
  The build's `config/sdkconfig.json` is now read and such a build refused, as is one whose
  configuration cannot be read. Project images also meet the raw-image layout rules.
- Arduino: an upload whose avrdude recipe erases the chip or writes fuses, lock bits or EEPROM
  now needs `confirm: true` and says so in plain words. The Nano Every's stock recipe writes
  three fuses on every upload, and `programmer` erased an UNO's bootloader at normal tier.
- MicroPython: `mpy_put` judged boot files by the raw text, so `code.py/.`, `main.py.`, a
  Windows `main.py::$DATA`, a link to `main.py` and a folder named `flash` all landed a boot
  file without confirmation. Names are normalised, and checked again where each file lands.
- Serial: `serial_open {dtr: false}` also raised RTS, which holds a CP2102 or CH340 ESP32
  DevKit in reset for the whole session; RTS now follows DTR unless given.
- PlatformIO: `lib_deps = Foo` beside a project folder `Foo` is a local package, but only
  names with a slash were checked as paths, so it was not gated. Slashless `lib_deps` names are
  checked too (the resolution order is read from PlatformIO's source, not run).
- Raspberry Pi and MicroPython: directory names were never checked, so an empty `.git/` or a
  folder named with a newline reached `scp -r` and `mpremote`. Every directory is now recorded
  and held to the same hidden-name and control-character checks, which also refuse line
  separators and format characters (bidirectional overrides, zero-width joiners).
- MicroPython: `mpy_put` of CircuitPython's own autorun files (`code.py`, `code.txt`,
  `main.txt`) was not gated; the confirmation now covers every file either runtime starts by
  itself.
- Pico on macOS: a volume named with a newline could forge a line in `mount`'s output and
  make an HFS+ volume look like FAT. Any line of the table that is not the expected shape now
  makes the whole table untrusted, so no volume is accepted.
- Pico on Windows: `O_NOFOLLOW` does not exist there, so the symlink guard on `NEW.UF2` did
  nothing. The destination is now `lstat`ed and a symlink refused on every platform, and a
  Windows drive only counts as a UF2 volume if `Win32_LogicalDisk` reports FAT, FAT32 or exFAT
  and it is not a network drive. The query works for a standard user and in PowerShell's
  Constrained Language Mode, which managed PCs often enforce; `fsutil`, tried first, works only
  for an administrator, and .NET's `DriveInfo` not at all under that mode. A UF2 drive refused by
  this check is now named, with the reason, by `pico_flash`, `pico_list` and the doctor, instead
  of reading as "no UF2 drive". Not yet run against a real UF2 drive.
- Raspberry Pi: `rpi_deploy` passed file names with control characters to scp, whose
  non-SFTP fallback hands them to a remote shell. Such names are refused before any command is
  built.
- Pico: `pico_flash` with picotool took any hex address for a `.bin`. It must now be in the
  flash window (`0x10000000` to `0x14000000`) or SRAM (`0x20000000` to `0x20082000`), as the
  probe and STM32 adapters already check theirs.
- Port names: any `/dev/<name>` passed the port check, so `/dev/null`, `/dev/sda` or
  `/dev/mem` could be handed to a flasher. Only tty, rfcomm, `serial<n>`, macOS `cu.`/`tty.`
  and `/dev/serial/by-id|by-path` shapes are accepted now, and `=` is refused in stable names.
- PlatformIO: `build_dir`, `lib_dir`, `libdeps_dir`, `lib_extra_dirs` and `boards_dir` from
  `platformio.ini` could point outside the project roots, so a build read manifests there and
  uploaded firmware found there. They must now resolve inside the roots or the call fails with
  `PATH_NOT_ALLOWED`. `PLATFORMIO_BUILD_DIR` from the user's environment is unchanged.
- PlatformIO: `pio_build` and `pio_upload` ran a project's `lib_deps` git URL, download or local
  folder with no confirmation, although fetching one runs host Python. Such entries are now
  findings like `platform_packages`, and need `confirm: true`. Registry names, including
  `owner/name`, stay unconfirmed.
- Raspberry Pi: `rpi_deploy` could plant executables on the login PATH by deploying to `~/bin`
  or a folder named `bin` to `~`. `bin`, `sbin` and `.local` directly under `~` or
  `/home/<user>` are now refused. `/opt` and `/var/www` remain allowed and are documented as
  places a service may execute.
- MicroPython and Raspberry Pi: a symlink with an ordinary name inside a deploy folder, whose
  target is a hidden file under the same root (`config.txt -> ../.env`), was copied because only
  the link's name was checked for a leading dot. `mpy_put` and `rpi_deploy` now refuse such a
  link.
- MicroPython: `mpy_run` with `code` and `mpy_put` of a `boot.py` or `main.py` now need
  `confirm: true` (tier `high`). Unfiltered Python on the board can write registers through
  `machine.mem32` and reach protections the server refuses to expose directly. Running a
  `file` is unchanged.
- MicroPython: copying to a CircuitPython drive followed symlinks, so a volume labelled
  CIRCUITPY with `code.py -> ~/.bashrc` overwrote a host file. Writes now use `O_NOFOLLOW`, a
  symlinked volume root or any symlinked path component is refused with `PATH_NOT_ALLOWED`, and
  a folder only counts as a CircuitPython drive if it holds a readable `boot_out.txt`.
- Pico: `pico_flash` could overwrite a host file. A mounted ext4, NTFS, HFS+ or network volume
  carrying `INFO_UF2.TXT` and a symlink `NEW.UF2` was accepted as a UF2 drive and the symlink
  followed. The UF2 file is now opened with `O_NOFOLLOW`, symlinked volume roots are skipped,
  only vfat, msdos and exfat mounts are candidates (FAT on macOS, read from `mount`), and bare
  children of `/media`, `/mnt` and drive `C:` are no longer listed.
- `arduino_upload` now checks the board on the port it was given. With an UNO and an ESP32-C3
  attached, `fqbn: arduino:avr:uno` aimed at the C3's port was accepted, even in a dry run. A
  port that `board list` identifies as a different platform than the FQBN is refused with
  `BOARD_MISMATCH` unless `confirm: true`; an unidentified port is allowed and the result says
  it was not checked. Tested against a hand-written `board list` fixture only.
- Arduino: `arduino_compile`, `arduino_upload` and `arduino_resolve_libraries` passed the
  sketch, `buildPath` and `libraries` paths to arduino-cli with only a root check, and
  arduino-cli splits its expanded build recipes on quote characters again. A `"` in any
  folder name could add arguments to gcc (`-wrapper` runs a program) at `none` tier, with no
  confirmation. A `"`, a control character (C0, DEL, C1) or a Unicode line or paragraph
  separator in any part of those paths is now refused with `INVALID_ARGUMENT` before any
  process starts, on every OS. The ESP32 core also runs these paths through a shell in its
  build hooks, so more is refused per OS. On macOS and Linux, where it uses `bash -c`: an
  apostrophe, `$`, a backtick and a path ending in `\`, which end a quote or run a command.
  On Windows, where it uses `cmd /c` and a path without spaces arrives unquoted:
  `& | < > ^ , ; = ( ) % !`, and every space but the ordinary one (a no-break space, say),
  which cmd.exe splits on but nothing quotes. A build path of `C:\x\q,calc,` was shown to run `calc` through
  that hook's `cmd /c`; the cmd.exe half was run, the arduino-cli half was read. A folder
  holding one of these characters has to be renamed or moved to build there.
  `arduino_sketch_write` also checks every folder of the sketch path, and refuses to create
  `build_opt.h`, which the ESP32 core hands to gcc as a file of raw flags. The recipes were
  read from the cores' source, not run.

### Fixed

- A client that disconnected during `esp_build` or `pio_build` crashed the server: the next
  progress notification was rejected and nothing handled it, so shutdown never ran and the port
  lease, its lock file and any recording were left behind. Progress is now best effort, a stray
  rejection is logged instead of ending the process, and an uncaught exception runs shutdown
  before exiting. The disconnect path was traced in the SDK's source and tested with a scripted
  transport, not with a real client.
- UF2 drives were never found on Linux or on a stock Mac, so `pico_list`, `pico_info` and
  `pico_flash` saw no drive. On Linux the mount table was read from `/proc/mounts`, a symlink that
  the no-follow open refuses; it now reads `/proc/self/mounts`, and every other read still
  refuses links. On macOS, the `map auto_home` and `map -hosts` lines that `mount` always prints
  were treated as a forged table and emptied it; only lines that end in an `(autofs, ...)` group
  are now skipped, parentheses are no longer allowed inside the options of any line, and a mount
  point listed twice with different types empties the table. Tested only against injected
  filesystems and a hand-written `mount` fixture. [R] Neither path has been run on a real Linux
  or macOS machine.
- A tool cancelled while it waited for a port no longer starts its program once the port is
  free. On Windows, a cancelled or timed-out tool whose program left a child process holding its
  output now returns instead of waiting for that child; the child itself is not yet killed.
  Tested with unit tests, and the Windows pipe release in a standalone run on Windows 11.
- Arduino: `arduino_upload` to an ESP32 on its own USB (for example an ESP32-C3 running
  MicroPython) failed with arduino-cli's bare `exit status 2`. When esptool reports "No serial
  data received" or "Unable to verify flash chip connection" on a `303a` port, the error now
  names the cause and points at `esp_flash` with `noStub: true` and the image offsets, or
  download mode by hand. Seen on a XIAO ESP32-C3; the fixture is synthetic from that.
- ESP: `esp_erase_flash` on a native-USB chip whose stub gets no data no longer retries on the
  ROM loader, which cannot erase ("ROM does not support function erase_flash"). It fails fast
  and says what works instead (`esp_flash` with images and `noStub`, or download mode by hand);
  `noStub: true` on the erase is refused with the same explanation. `esp_flash` says when the
  ROM loader was used. Seen on an ESP32-C3 with esptool 4.6.
- Probe: `probe_reset` with `method: core` failed on probe-rs 0.32, whose `reset` has no
  `--method`. It now retries without the flag (0.32 resets through the core anyway) and says
  so; `method: pin` reports the refused flag. Any other probe-rs failure now carries the exit
  code and the last lines of its output in the message, and says when it printed nothing.
  The `--method` finding is read from the v0.32.0 source, not run.
- `telemetry_export` proves the new file is inside a project root before writing to it, so a
  directory swapped for a link after the path was checked cannot redirect the export's content.
- Telemetry no longer renames CSV channels mid-run. A log line with as many words as the stream
  has columns, such as `Sensor warm-up complete`, was taken as a header. A header now counts only
  before the first row, and only when commas or tabs separate its names.
- Telemetry no longer waits forever on a sketch that prints one reading per line, such as
  `temp:21` then `hum:40`. A repeating cycle of up to 8 labelled lines now locks once it has
  repeated, and each pass becomes one sample. An event log of labels that do not repeat stays
  log lines.
- `serial_open` no longer reports `resetLikely: false` for a board that resets anyway. A XIAO
  ESP32-C3 restarted on open with `dtr: false` and `rts: false`, so the answer now comes from the
  port's USB identity. It can be `true`, `false` or `"unknown"`, and `resetReason` says why.
- ESP: `esp_flash`, `esp_erase_flash` and `esp_chip_info` failed with TARGET_NOT_FOUND ("No
  serial data received") on an ESP32-C3's native USB-Serial-JTAG once the flasher stub started.
  They take `noStub: true`, retry once with `--no-stub --before usb-reset` on a native-USB port,
  and suggest `noStub` first. Seen on a XIAO ESP32-C3 with esptool 4.6; the retry itself is
  tested only against a scripted runner.
- Probe: `probe_info` and `probe_reset` rejected the MAC-style serial (`11:22:33:44:55:66`
  form) that probe-rs prints for Espressif USB-JTAG probes, so a `probe_list` result could not
  be passed back. Colons are now allowed in serials.
- `serial_read` no longer returns a blank line that the board never printed when a CRLF was
  split by the buffer wrapping, and `dropped` no longer counts the LF of a line already
  delivered, so a sequence gap can be reconciled against it exactly.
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

### Original 0.1.0 scope prepared 2026-10-31

#### Added

- MCP server over stdio, serving both current and older protocol revisions (59 tools in this candidate,
  expanded from the initial 53-tool baseline).
- Historical hardware baseline (Oct 2026): three boards were flashed on real hardware prior to
  remediation—on Windows, an Arduino UNO R3 through `arduino_upload` and a Seeed XIAO RP2040
  through `pico_flash` and `arduino_upload`; on macOS, a Seeed XIAO ESP32-C3 through
  `arduino_upload`. Everything else below is covered by tests, or by real builds for the targets
  in `docs/boards.md`. The current code has never run on Linux, and the GitHub workflows have
  not yet run on GitHub runners.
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

#### Changed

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

#### Security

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
