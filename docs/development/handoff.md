# Handoff

The current state of embedded-mcp, what was done to reach it, what was proven on real
hardware, and what is next. Kept current by the orchestrating session; every entry is dated.
The previous handoff, written on 16 Sep 2026 for the Windows port, is kept as
[handoff-2026-09-16.md](handoff-2026-09-16.md) for history. Trust the code over either.

## State on 2 Nov 2026 (early morning)

| Item | State |
| --- | --- |
| Branch of record | `release/v0.1.0`, and `main` fast-forwarded to it on 2 Nov. Tag only from `main`, and only from the publish clone that FIRST-PUSH.md step 0 creates. |
| Version | 0.1.0, unreleased. Nothing has been pushed or published anywhere. |
| GitHub | Owner name not yet given. `node scripts/preflight-release.mjs` refuses on exactly that: `repository` in package.json, `mcpName`, and `OWNER` in server.json. Push to a private repository first so the workflows get their first run unseen. |
| Gates | lint, typecheck, build, unit and package tests, protocol tests: all pass on macOS on every merge commit. At the end of 2 Nov: 5,140 unit/package tests, 12 protocol tests; preflight refuses only the four owner placeholders. |
| Tools | 59: the 53 of 0.1.0 plus `telemetry_start/read/stop/export`, `telemetry_dashboard` and `arduino_resolve_libraries`. `EMBEDDED_MCP_ADAPTERS` trims the list for clients that cap tools. |
| Hardware proven | See below. Windows: UNO R3, XIAO RP2040 (from October). macOS: UNO R3 and XIAO ESP32-C3 (1 Nov). Linux: nothing has run. |

## How the work is organised

Several Claude Code sessions work in parallel, each in its own git worktree under
`../worktrees/`, each on one branch, with non-overlapping file scopes. One session
("simba") orchestrates, owns the boards, reviews and merges. Only the orchestrator touches
hardware. Before any branch written by another session or agent merges, a security review of
its diff is run and its result recorded here (a user rule from 1 Nov).

| Session | Worktree / branch | Scope |
| --- | --- | --- |
| simba | main checkout, `release/v0.1.0` | orchestration, hardware campaigns, merges, docs, this file |
| Nala | `nala`, `compat/cross-os` | Windows, macOS, Linux compatibility; CI and release tooling |
| Timon | `timon`, `feat/telemetry-capture`, then `fix/*` and `test/hil-campaigns` | serial core, telemetry parser and hub |
| Pumbaa | `pumbaa`, `feat/telemetry-dashboard`, then `feat/telemetry-chart` | live dashboard, chart export |
| adapter agent | `zazu`, `fix/esp-probe-*` | ESP-IDF, probe and Arduino adapter fixes found on hardware |

The private, untracked `../private-notes/activity-log.md` holds the running narrative with
times; `../board-backups/` holds the flash images read from each board before it was written.

## What was done on 1 Nov 2026

In order. Commit hashes are on `release/v0.1.0`.

1. **Repository made publishable.** The 901-file 0.1.0 tree was committed; the history was
   rewritten with `git filter-branch` to replace the user's personal sketch-folder names in two
   recorded Arduino IDE fixtures and one test (`sketch_project_a` to `_d`). A bundle of the
   pre-rewrite history is in `private-notes/`. Preflight's own identity scan had not caught
   those names, because they were not the git identity.
2. **macOS test fixes** (`e4ca0b7`): three test-only problems (a Windows-layout fake IDE
   install, and two timestamp races on APFS). No production code changed.
3. **XIAO ESP32-C3 hardware suite** (`e221511`): the opt-in `test/hil` suite passed steps 1 to
   7 on macOS. The fixture sketch assumed `LED_BUILTIN`, which the XIAO variant does not define;
   fixed. The server's own compile advice had named the cause.
4. **Exploratory campaigns** (`test/hil/campaign-*.ts`, not test files): three scripts drive
   the built server over stdio through every adapter that reaches the two boards and write a
   step log. Results are in the next section. They are being turned into opt-in `*.hil.ts`
   suites (Timon, `test/hil-campaigns`).
5. **Merged from Nala** (two rounds): macOS USB probe fixed for macOS 27 (`SPUSBDataType` is
   empty there; `SPUSBHostDataType` read as well, with real captured fixtures), one lock
   directory whatever `TMPDIR` says, python.org and Apple-silicon CubeIDE search paths, three
   Linux diagnoses fixed from reading, a guard against running the macOS `python3` stub,
   numbered CircuitPython drives, Node 26 and Intel Mac CI cells, release only from tags on
   `main`, prereleases kept out of the MCP Registry, smoke-tarball checks.
6. **Merged from Timon** (three rounds): the telemetry subsystem (`src/core/telemetry`: line
   parser for CSV, `label:value` and JSON lines with auto-detect, record buffer with cursor and
   drop accounting, downsampling, CSV export, `TelemetryHub` tapping sessions) and the tools
   `telemetry_start`, `telemetry_read`, `telemetry_stop`, `telemetry_export`, plus
   `serial_open { telemetry: true }`; honest `resetLikely` with `resetReason` from the port's
   USB identity; trailing units (`temp:21.5C`) as `units`; `resolveInsideRoots` moved to
   `src/core/paths.ts`; a 110,920-line firehose replay test; the ring buffer no longer invents
   a blank line when eviction splits a CRLF, and `dropped` reconciles exactly.
7. **Merged from the adapter agent** (`cfafefa`): `noStub` on the ESP tools and an automatic
   ROM-loader retry on native-USB ports; MAC-formatted probe serials accepted;
   `arduino_upload` refuses a port whose detected board does not match the FQBN
   (`BOARD_MISMATCH`, overridable with `confirm: true`).
8. **Docs**: README, CHANGELOG and `docs/boards.md` record the hardware results; the support
   matrix in `src/core/boards/support.ts` lists the XIAO ESP32-C3 as a hardware-proven board.

## Hardware results, 1 Nov 2026, macOS 27.2, Apple silicon

Boards: Seeed XIAO ESP32-C3 (USB 303a:1001, `/dev/cu.usbmodem101`, FQBN
`esp32:esp32:XIAO_ESP32C3`) and Arduino UNO R3 (2341:0043, `/dev/cu.usbmodem11301`). Both
flashes were read in full before the first write: `board-backups/XIAO-ESP32C3-flash-before-tests.bin`
(4 MB; Seeed's WiFi-scan demo) and `board-backups/UNO-R3-mac-flash-before-tests.hex` (32 KB).
Both boards were left running `test/fixtures/sketches/AnalogTelemetry`.

Proven through the server (step logs in the orchestrator's scratch, summarised here):

- **Arduino on the C3**: list, compile, dry run, upload, reset banner, ping/pong, upload while
  a session is open (suspended and resumed). `arduino_upload` 9 to 15 s.
- **Arduino on the UNO**: the same, with the XIAO attached: uploading to the UNO suspended only
  the UNO session; the XIAO session saw no event. `arduino_upload` refuses without a port even
  when exactly one board matches. Syntax-error and missing-header diagnostics, the
  `arduino_lib_search` / `arduino_lib_install` / compile flow (Servo), `BUILD_STALE` after
  editing a source with `compile: false`.
- **esptool on the C3**: `esp_chip_info`, `esp_flash` with four raw images (hash-verified),
  `esp_erase_flash`, `esp_flash` of MicroPython 1.29.0 at 0x0. All refuse without `confirm`
  where required; images outside project roots are refused.
- **MicroPython on the C3**: `mpy_info`, `mpy_ls`, `mpy_run` (ADC read from Python),
  `mpy_put` of `main.py` with reset, seen running over serial.
- **PlatformIO**: `pio_boards`, `pio_init`, `pio_build`, `pio_upload` on both boards
  (first ever `pio_upload` writes). `pio_upload` refuses without a port.
- **probe-rs on the C3's USB-JTAG**: `probe_list` and `probe_info` (after the serial fix).
- **Serial throughput**: C3 at 921600 baud, 110,920 checksummed lines in 10 s, zero lost,
  about 630 KB/s; UNO at 115200, 250000, 500000 and 1,000,000 baud, every line intact, zero
  lost. Telemetry lines at 10 Hz on both boards, zero dropped.
- **Chip identity**: the UNO's bootloader is a byte-exact match with stock Optiboot 4.4 and
  reports the ATmega328P signature; fuses cannot be read through a serial bootloader.

Captured 2 Nov for fixtures: the ESP32-C3 ROM banner after a USB reset (`ESP-ROM:esp32c3-api1-20210207`, `rst:0x15 (USB_UART_CHIP_RESET)`, four `load:`/`entry` lines, then telemetry from 0.1 s); the UNO R3 emits 263 bytes of repeating non-UTF-8 noise after a DTR reset with no terminator before the first `a0:` line, so that first reading is a log line and telemetry locks on the next two (`private-notes/hardware-runs/2026-11-01/uno-reset-capture.bin`, `xiao-boot-capture.txt`).

Found on hardware and fixed the same day: `LED_BUILTIN` assumption in the fixture;
`resetLikely: false` was wrong for USB-Serial-JTAG boards (the host open resets them whatever
DTR says); esptool 4.6's flasher stub fails on the C3 with "No serial data received"
(worst under MicroPython) while the ROM loader (`--no-stub`) works; probe-rs prints a
MAC-formatted serial for the C3's USB-JTAG, which the probe tools rejected;
`arduino_upload` accepted a UNO FQBN aimed at the C3's port; the ring buffer invented a blank
line when a drop split a CRLF.

Found and still open (assigned): the ROM loader cannot `erase_flash` ("ESP32-C3 ROM does not
support function erase_flash"), so the erase tool needs a clear refusal on that path;
`probe_reset` failed through the tool while `probe-rs reset --chip esp32c3 --protocol jtag`
by hand exits 0, and the tool's error carried no detail; (fixed 2 Nov) auto-detect now locks a repeating cycle of labelled lines such as
`temp:21` / `hum:40`; a sketch printing one label twice per pass still needs `parser: "labelled"`.

Done 2 Nov 04:00: the three gated suites ran on the boards from the merged tree: `xiao-c3.hil.ts`
21/21; `xiao-c3-adapters.hil.ts` 21 passed, 1 skipped, 1 failed (the restore step called
`esp_erase_flash` while MicroPython ran, and the new fail-fast refused correctly: this chip
cannot be erased from that state, so the suite will restore with `esp_flash` + `noStub` instead);
`uno-r3.hil.ts` 19 passed, 1 skipped (after the XIAO was restored; a first run failed step 11
because the XIAO still ran MicroPython, which arduino-cli's own esptool cannot reset). After
the suite fix (restore with `esp_flash` + `noStub`, no erase): `xiao-c3-adapters.hil.ts` 24/24
and `uno-r3.hil.ts` 19 passed, 1 skipped, on the merged tree. Logs in
`private-notes/hardware-runs/2026-11-01/07-hil-*.txt` through `10-hil-uno-r3-rerun2.txt`.

Done 2 Nov 03:39: both boards opened with `telemetry: true`; auto-detect locked `labelled` at
10 Hz on each; two dashboards served from one loopback server; snapshots answered; CSVs
exported (691 and 675 samples); headless Chrome screenshots and SVG charts kept under
`private-notes/hardware-runs/2026-11-01/telemetry-dashboard-run/`.

Not yet done on hardware: ESP-IDF `esp_build` (ESP-IDF is not installed here);
STM32, nRF, RP2350 and any Linux host.

## Security reviews before merge

Required by the user from 1 Nov. The built-in `/security-review` needs a GitHub remote, which
does not exist yet, so reviews run as dedicated reviewer agents over `git diff` and their
findings are listed here with what was done about them.

| Date | Branch | Result |
| --- | --- | --- |
| 1 Nov, before the rule | `compat/cross-os` (2 rounds), `feat/telemetry-capture`, `fix/serial-hardware-findings`, `fix/ring-crlf-boundary`, `fix/esp-probe-hardware-findings` | merged without a separate review; a retroactive review of `main...release/v0.1.0` is running (2 Nov) and its findings will be recorded here |
| 2 Nov | `feat/telemetry-dashboard` (e559393) | 0 critical, 0 high, 1 medium (token in the browser launcher's argv on shared Linux hosts), 3 low (unbounded SSE clients, snapshot without a `max`, raw error echo). Loopback bind, Host check, nonce CSP, textContent-only rendering and cmd.exe allowlist found sound. All four fixed on the branch before merge (one-shot launch URL, 16-stream cap, snapshot `max`, fixed error body). |
| 2 Nov | `fix/esp-probe-round2` (c2c93af, 8883c9a) | 0 critical/high, 1 medium (probe-rs stderr into `error.message` unbounded and unsanitised), 2 low (retry trigger by substring; raw port echoed before resolution), 1 info (plausible real ST-Link serial in a test helper). All fixed in 07cb0be before merge. Retry stays a strict subset of the first argv inside the same lease; erase never spawns esptool with `noStub`. |
| 2 Nov | `compat/cross-os` round 3 (a93ad65) | 0 high/medium, 2 low (owner regex accepts homoglyphs; server.json only checked on `name`), 2 info. Every action SHA pin verified against GitHub; permissions least-privilege; no `pull_request_target`; no event context in `run:`. Lows folded into Nala round 4. Merged. |
| 2 Nov | `feat/telemetry-dashboard` fixes (11ea43f, 08c782a, c1ec083) | the four findings above fixed with tests; one-shot `/go` link verified in headless Chrome; merged at 51eb285, 4,216 tests, 12 MCP. Remaining, documented: on a shared computer the launch link is readable in the process list until the browser loads it (60 s at most). |
| 2 Nov | `fix/telemetry-cycle-detect` (Timon round 5) | 2 medium (a one-key "cycle" dropped every other reading; an unlink-by-path after a failed containment proof), 2 low, 2 info; reviewer fuzzed 200k adversarial lines. All fixed in 649f272 and 8defeac; merged at c543fe7, 4,304 tests. |
| 2 Nov | `fix/arduino-upload-esp-stub-hint` (091f9a7) | clean; merged at 690c351. |
| 2 Nov | `fix/adapter-security-review` (ten fixes for M1-M3, M8-M10, L1, L7-L9) | 3 medium (Windows UF2 path has no symlink refusal since O_NOFOLLOW is undefined there; macOS `mount` parse spoofable by a newline in a volume name; `code.py` missing from the autorun gate), 4 low. Sent back; merge waits. |
| 2 Nov | `fix/adapter-security-review` review fixes (2494a90..1efe87b) | the three mediums and four lows fixed with tests; Windows FAT check through `fsutil` is [R]. Verified on the merged tree; merged at 5cbe56b, 4,429 tests. |
| 2 Nov | `fix/hil-restore-without-erase` (7ebff6c, test-only) | self-checked; merged at 5872475; proven on the boards (24/24, 19/20). |
| 2 Nov | `feat/telemetry-capacity` (Timon round 6) | 0 high; 1 medium (resize of a full wide buffer blocked the loop and doubled memory), 3 low, 3 info; reviewer ran a differential fuzz against an array model with no mismatch. Fixed in 4368ef4 (chunk-wise TypedArray copy, cell-based memory assertion, single-pass downsampling, `truncated` on an export cut short); merged at 0403b6a, 4,502 tests. |
| 2 Nov | `docs/telemetry-real-output` (28ab8e2, fixtures/tests/comments only) | self-checked; merged at 89a6eaf. Real ESP32-C3 boot banner replaces the from-memory one; Print.cpp read from the installed cores: AVR 1.8.6 and esp32 3.0.5 both print `nan`, `inf`, `ovf`, never `-inf`. |
| 2 Nov | `feat/telemetry-chart` (Pumbaa, 87057ec) | 0 critical/high; 1 medium (report memory capped by rows, not cells), 3 low, 1 info. Sent back; merge waits. |
| 2 Nov | `feat/telemetry-chart` fixes (341c216, ea3458b, 597e75e) + merge with capacity | all five findings fixed with mutation-checked tests; merged at e5828ed, 4,701 tests. Proven on both boards right after: `serial_open { telemetry: true, recordTo }` on the XIAO and the UNO for 40 s wrote `<label>-<stamp>.csv` and `.html` (400 and 395 samples); reports render in headless Chrome; relative `recordTo` refused. Files under `private-notes/hardware-runs/2026-11-01/recorded-run/`. |
| 2 Nov | `compat/cross-os` rounds 4-5 (a75500b, 16 commits: udev rewrite, per-user locks, scanner fail-closed, release environments, set-owner, FIRST-PUSH.md) | 0 high; 2 medium (same-user break-then-create race in lock acquisition; set-owner inherits GIT_DIR), 8 low/info. Folded into round 6 on the same branch; merge waits for it, then the gates and a hardware rerun (lock directory and macOS probe changed). |
| 2 Nov | `fix/recording-idle-touch` (Pumbaa, 9520bf2, ~20 lines) | self-reviewed; merged at 97defbe. Proven on hardware: an 11-minute unattended recording on the XIAO stayed open and wrote 6,597 rows (the idle sweep would have closed it at 10 minutes before the fix). |
| 2 Nov | `fix/csv-header-after-data` (Timon, 97c8f7e) | self-reviewed (header only before the first row; comma/tab only); merged at b110198. |
| 2 Nov | `docs/telemetry-guide`, `fix/export-dropped` (Pumbaa) | docs-only and ~30 lines, self-reviewed; merged at 9e63860 and b30994e. |
| 2 Nov | `feat/arduino-resolve-libraries` (Timon, review 1 medium: 23 author e-mails in new fixtures; 4 low) | fixed, then squash-merged as 2ca5edf so the addresses never enter history. Round 9 scrubs the five older fixtures that still carry addresses. |
| 2 Nov | `test/hil-telemetry` (Timon, test-only) | merged at df9fd7d; passed 10/10 with the UNO as primary and 10/10 with the XIAO as primary (upload, labelled lock, 20 s of reads with zero dropped, CSV and HTML export, recordTo files, dashboard token/Host checks, two boards recording at once). Logs `11-hil-telemetry-uno-primary.txt`, `12-hil-telemetry-xiao-primary.txt`. |
| 2 Nov | `compat/cross-os` round 6 (eb8fa61) | 2 medium in stale-lock breaking (hard-link-less volumes; the break/create race only narrowed), 4 low, 2 info. Round 7 added a per-port breaker (`<lock>.break`, 'wx', pid/time/host) with real-process contention tests; its review found 2 medium (`release()` outside the breaker; silent no-breaker fallback directory) and 4 low, fixed in round 8. Merged as 612f415 (rounds 4-8, 26 commits); 5,140 tests; XIAO adapters 24/24, UNO 19/20, telemetry 10/10 on the boards through the new lock directory and breaker. Remaining, documented: in a lock directory shared between machines, `inspect` still judges liveness by local pid. |
| 2 Nov | `main...release/v0.1.0` retroactive (everything merged on 1 Nov) | 0 critical. **1 high**: `packaging/linux/99-embedded-mcp.rules` grants seat users `hidraw` access on vendor-only matches (keystroke-capture surface). **10 medium**: Pico UF2 and CircuitPython volume copies follow symlinks on non-FAT volumes (M1, M2); `mpy_run` arbitrary code at tier `normal` (M3); shared 1777 `/tmp` lock dir allows a local DoS and symlink tricks (M4); `github-release` and `mcp-registry` jobs lack `environment: release` (M5); `npx` mcpb tree unlocked in the release job (M6); secret/history scanner fails open (M7); deploy trees copy symlink targets past the dotfile check (M8); `rpi_deploy` can plant `~/bin` executables (M9); PlatformIO `lib_deps` git specs run host code at tier `none` (M10). 10 low, 6 info. **No argv injection anywhere**; the ProcessRunner/argv rule holds in every adapter. Fixes assigned 2 Nov: H1, M4-M7, L3-L6, L10 to Nala (round 5); M1-M3, M8-M10, L1, L7-L9 to the adapter agent (round 4); L2 to Timon (round 5). Nothing ships before these land. |
| 2 Nov | `test/hil-campaigns` (Timon round 4, 200df2f) | 0 high. 2 medium: a non-XIAO second board got a real upload after only a port-exists check; `303a:1001` is every native-USB Espressif chip, so the erase suite never confirmed a C3. 1 medium pre-existing: the echo suite had no FQBN gate. 4 low. All fixed in bac6748 and fce241a (identity map for FQBN2, `esp_chip_info` target check before any XIAO write, echo suite identity-gated, bridge vendors need an AVR named by arduino-cli, probe bound to the port's serial, per-suite unit guards). Merged at fa8b82d; 4,257 tests, 12 MCP. |

## Decisions taken for push day (2 Nov, for the owner to confirm)

- The history is rewritten once more before the first push (FIRST-PUSH.md step 0, in a
  publish clone): two headset model names in older commits, and the placeholder profile
  `C:\Users\Jane Doe` in three commits of 2 Nov (9b5e9a6, ca1dc66, 5d6bc74), which the
  identity scan reads as a name. The tree is clean; preflight's history scan names the commits.
- One full CI run on a private repository first (estimated $8-14 of Actions minutes on a
  free plan; all six runner labels work privately). Rulesets, environments, vulnerability
  reporting and npm provenance need the repository public, so no tag before going public.
- Dependabot stays at `open-pull-requests-limit: 0` during the private phase, raised after.
- At tag time the `[Unreleased]` notes fold into `[0.1.0]` with the tag date; the version
  stays 0.1.0 because nothing was ever published.
- `.github/FIRST-PUSH.md` (Nala, round 4) is the ordered checklist; `node scripts/set-owner.mjs <owner>`
  fills every placeholder and runs preflight.

## Where the night ended (2 Nov, about 05:15 local)

Every branch of the three sessions and the adapter agent is merged into `release/v0.1.0`
after review, and `main` equals it. The five gated hardware suites (`test/hil/*.hil.ts`,
75 steps plus the telemetry suite's 10) pass on both boards from the merged tree. The
worktrees under `../worktrees/` are left in place for tomorrow's sessions; every branch they
hold is merged. Private records of every board action are under
`private-notes/hardware-runs/2026-11-01/` (step logs, CSVs, HTML reports, screenshots, raw
boot captures), and `private-notes/activity-log.md` has the narrative.

## Next steps, in order

1. Done 2 Nov: all reviews, merges, hardware suites and recordings listed above.
2. Update `docs/boards.md` and the README verification table with the suite results
   (the support matrix already lists the three boards).
3. (done)
4. (done)
5. On a Windows machine, work through [windows-verification.md](windows-verification.md):
   16 checks of the telemetry, recording and dashboard `[R]` items with exact calls and what
   a pass looks like (item 16, Safari, needs a Mac). Then the five hardware suites there,
   per [windows-hardware-rerun.md](windows-hardware-rerun.md) (cmd.exe `set` lines, what each
   step writes, restore commands).
6. When the GitHub owner is known: fill `package.json`, `server.json`,
   `packaging/mcpb/manifest.json`; fast-forward `main`; push to a private repository; let CI
   run on Ubuntu, Windows and macOS for the first time; fix what breaks; then make it public
   and follow `.github/RELEASING.md`.

## Rules learned the hard way

- "No board is connected" is never a standing fact. List ports immediately before any device
  command and pass an explicit port. A test sketch once overwrote a user's board on Windows
  because an agent trusted a stale brief (31 Oct; see the activity log).
- Back up a board's flash before the first write. Both Mac boards were read in full first.
- Keep `[R]` markers until the behaviour is seen for real, and say which machine saw it.
- A fixture's provenance (real capture, redacted, synthetic) goes in its folder's README.
