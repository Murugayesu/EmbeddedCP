# Handoff

The current state of embedded-mcp, what was done to reach it, what was proven on real
hardware, and what is next. Every entry is dated. The previous handoff, written on
16 Sep 2026 for the Windows port, is kept as [handoff-2026-09-16.md](handoff-2026-09-16.md)
for history. Trust the code over either.

## If you are new to this repository

1. Read `CONTRIBUTING.md`: the rules every change has to keep, the architecture
   boundaries, how to write an adapter, and style.
2. Build and run the doctor:

   ```bash
   npm ci && npm run build && node dist/index.js --doctor
   ```

3. Run the full gate before any commit:

   ```bash
   npm run lint && npm run typecheck && npm run build && npm test && npm run test:mcp
   ```

4. `docs/tools.md` lists every tool; `docs/telemetry.md` explains the serial capture,
   dashboard and recordings; `docs/clients.md` shows how each AI client registers the server;
   `docs/decisions.md` holds the decision records.

## State on 26 Nov 2026

| Item | State |
| --- | --- |
| Branch of record | `release/v0.1.0`, with `main` fast-forwarded to it on 26 Nov. It now holds the 10 to 12 Nov safety fixes (`fix/safety-guards`) and the 25 to 26 Nov release blockers (`fix/release-blockers`), merged after the security review recorded below. |
| Version | 0.1.0, unreleased. Nothing has been published. |
| GitHub | The private repository `Murugayesu/EmbeddedCP` exists and is empty. `node scripts/set-owner.mjs Murugayesu --repo EmbeddedCP` fills every address; the npm package and the MCP Registry name stay `embedded-mcp`. |
| CI | Every job in `ci.yml` is skipped while the repository is private, by the owner's choice: private runners are billed, public ones are free. The first CI run happens after going public. No workflow has run yet. |
| Gates | Windows 11, 26 Nov: lint, typecheck, build, 5,317 unit and package tests (31 skipped, 0 failed), 12 protocol tests and `smoke:tarball` all pass. macOS has not run since 2 Nov, and Linux never has. |
| Bundled dependencies | The MCP SDK (2.4.0) and zod (4.6.7) are bundled into `dist/`, so `npm audit --omit=dev` and every user's own audit cannot see them. Check their advisories by hand before each release. Still open, dev-only and not shipped: `@anthropic-ai/mcpb`'s own dependency tree, which has no fixed release. |
| Tools | 59, unchanged. |
| Hardware | Unchanged since 2 Nov. None of the fixes listed below has run on a board. |

### What was done on 25 and 26 Nov

A production-readiness review on Windows rechecked every 9 Nov finding against the code, ran
the gates, and found these blockers, all now fixed on `fix/release-blockers`:

- **Bundled dependencies with advisories**: the MCP SDK went from 2.0.0 to 2.4.0 and zod from
  4.5.4 to 4.6.7, both pinned exactly.
- **`smoke:tarball` failed on Windows every time**: it deleted its temporary folder while the
  server it had killed was still exiting inside it.
- **UF2 drives were never found on Linux or a stock Mac**: Linux read `/proc/mounts` through
  a no-follow open, and macOS emptied the mount table on its own autofs lines. Both are `[R]`.
- **`arduino_compile` passed path values into compiler recipes unfiltered**: a `"` in a folder
  name could add compiler arguments on macOS and Linux. Quotes and control characters are now
  refused everywhere, `'`, `$` and the backtick on macOS and Linux, and `arduino_sketch_write`
  no longer creates `build_opt.h`.
- **A client disconnecting during a build crashed the server** before shutdown could release
  the port lease. Progress is now best effort, and a process-level guard runs shutdown.
- **A timing-sensitive dashboard test** got room for a slow runner.
- **A cancelled tool no longer starts its program** once a port frees, and on Windows a
  cancelled tool no longer waits on pipes held by an orphaned grandchild.
- **PlatformIO project folders are resolved through links** before the roots check.
- `set-owner --repo`; CI skipped while private; FIRST-PUSH updated to match; the rules every
  change keeps moved into `CONTRIBUTING.md`.

The review's remaining findings, ranked P1 and P2, are in the maintainer's private review
notes. Fix or triage them before the first public tag.

## State on 3 Nov 2026

| Item | State |
| --- | --- |
| Branch of record | `release/v0.1.0`, and `main` fast-forwarded to it on 2 Nov. Tag only from `main`, and only from the publish clone that FIRST-PUSH.md step 0 creates. |
| Version | 0.1.0, unreleased. Nothing has been pushed or published anywhere. |
| GitHub | Owner name not yet set. `node scripts/preflight-release.mjs` refuses on exactly that: `repository` in package.json, `mcpName`, and `OWNER` in server.json. Push to a private repository first so the workflows get their first run unseen. |
| Gates | lint, typecheck, build, unit and package tests, protocol tests: all pass on macOS on every merge commit. At the end of 2 Nov: 5,140 unit/package tests, 12 protocol tests; preflight refuses only the four owner placeholders. On 9 Nov, the first Windows run since then found 33 Windows-only failures; with `fix/windows-green` the whole gate passes on Windows 11 too (5,158 tests, 31 skipped, 0 failed; 12 protocol tests). |
| Tools | 59: the 53 of 0.1.0 plus `telemetry_start/read/stop/export`, `telemetry_dashboard` and `arduino_resolve_libraries`. `EMBEDDED_MCP_ADAPTERS` trims the list for clients that cap tools. |
| Hardware proven | See below. Windows: UNO R3, XIAO RP2040 (October). macOS: UNO R3 and XIAO ESP32-C3 (1 to 2 Nov). Linux: nothing has run. |

## How the work was organised

The 1 to 2 Nov push was done as several parallel work streams, each on its own branch in its
own git worktree with non-overlapping file scopes. One maintainer owned the boards, ran the
reviews and did every merge. Only that maintainer touched hardware. Before any branch merged,
a security review of its diff was run and its result recorded in the table further down.
That is now a project rule: **no agent-written or parallel-stream code merges without a
recorded security review.**

| Stream | Branches | Scope |
| --- | --- | --- |
| Integration | `release/v0.1.0` | hardware campaigns, reviews, merges, docs, this file |
| Cross-OS and release | `compat/cross-os` | Windows, macOS, Linux compatibility; CI and release tooling; port locks; udev rules |
| Serial and telemetry core | `feat/telemetry-capture`, `feat/telemetry-capacity`, `fix/*`, `test/hil-campaigns`, `feat/arduino-resolve-libraries` | serial core, telemetry parser and hub, hardware suites, library resolution |
| Dashboard and reports | `feat/telemetry-dashboard`, `feat/telemetry-chart`, `docs/telemetry-guide` | live dashboard, recordings, HTML reports, telemetry guide |
| Adapters | `fix/esp-probe-*`, `fix/adapter-security-review` | ESP-IDF, probe, Arduino, Pico and MicroPython fixes found on hardware and in review |

Two folders are kept outside the repository by the maintainer and are not part of the
handoff: a private activity log with times, and the flash images read from each test board
before it was first written. Ask the maintainer if you need either.

## What was done on 1 Nov 2026

In order. Commit hashes are on `release/v0.1.0`.

1. **Repository made publishable.** The 901-file 0.1.0 tree was committed; the history was
   rewritten with `git filter-branch` to replace personal sketch-folder names in two recorded
   Arduino IDE fixtures and one test (`sketch_project_a` to `_d`). Preflight's identity scan had
   not caught those names, because they were not the git identity.
2. **macOS test fixes** (`e4ca0b7`): three test-only problems (a Windows-layout fake IDE
   install, and two timestamp races on APFS). No production code changed.
3. **XIAO ESP32-C3 hardware suite** (`e221511`): the opt-in `test/hil` suite passed steps 1 to
   7 on macOS. The fixture sketch assumed `LED_BUILTIN`, which the XIAO variant does not define;
   fixed. The server's own compile advice had named the cause.
4. **Exploratory campaigns** (`test/hil/campaign-*.ts`, not test files): three scripts drive
   the built server over stdio through every adapter that reaches the two boards and write a
   step log. Results are in the next section. They were turned into the opt-in `*.hil.ts`
   suites.
5. **Cross-OS stream merged** (two rounds): macOS USB probe fixed for macOS 27 (`SPUSBDataType`
   is empty there; `SPUSBHostDataType` read as well, with real captured fixtures), one lock
   directory whatever `TMPDIR` says, python.org and Apple-silicon CubeIDE search paths, three
   Linux diagnoses fixed from reading, a guard against running the macOS `python3` stub,
   numbered CircuitPython drives, Node 26 and Intel Mac CI cells, release only from tags on
   `main`, prereleases kept out of the MCP Registry, smoke-tarball checks.
6. **Telemetry stream merged** (three rounds): the telemetry subsystem (`src/core/telemetry`:
   line parser for CSV, `label:value` and JSON lines with auto-detect, record buffer with cursor
   and drop accounting, downsampling, CSV export, `TelemetryHub` tapping sessions) and the tools
   `telemetry_start`, `telemetry_read`, `telemetry_stop`, `telemetry_export`, plus
   `serial_open { telemetry: true }`; honest `resetLikely` with `resetReason` from the port's
   USB identity; trailing units (`temp:21.5C`) as `units`; `resolveInsideRoots` moved to
   `src/core/paths.ts`; a 110,920-line firehose replay test; the ring buffer no longer invents
   a blank line when eviction splits a CRLF, and `dropped` reconciles exactly.
7. **Adapter stream merged** (`cfafefa`): `noStub` on the ESP tools and an automatic
   ROM-loader retry on native-USB ports; MAC-formatted probe serials accepted;
   `arduino_upload` refuses a port whose detected board does not match the FQBN
   (`BOARD_MISMATCH`, overridable with `confirm: true`).
8. **Docs**: README, CHANGELOG and `docs/boards.md` record the hardware results; the support
   matrix in `src/core/boards/support.ts` lists the XIAO ESP32-C3 as a hardware-proven board.

## Hardware results, 1 to 2 Nov 2026, macOS 27.2, Apple silicon

Boards: Seeed XIAO ESP32-C3 (USB 303a:1001, FQBN `esp32:esp32:XIAO_ESP32C3`) and Arduino
UNO R3 (2341:0043). Both flashes were read in full before the first write (4 MB for the C3,
Seeed's WiFi-scan demo; 32 KB for the UNO). Both boards were left running
`test/fixtures/sketches/AnalogTelemetry`.

Proven through the server:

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
- **Recordings**: `serial_open { telemetry: true, recordTo }` on both boards for 40 s wrote
  CSV and HTML reports (400 and 395 samples); an unattended 11-minute recording on the C3
  wrote 6,597 rows at a steady 10 Hz with zero non-numeric lines.
- **Dashboards**: both boards opened with `telemetry: true`; auto-detect locked `labelled`
  at 10 Hz on each; two dashboards served from one loopback server; snapshots answered;
  reports rendered in headless Chrome.

Captured 2 Nov for fixtures: the ESP32-C3 ROM banner after a USB reset
(`ESP-ROM:esp32c3-api1-20210207`, `rst:0x15 (USB_UART_CHIP_RESET)`, four `load:`/`entry`
lines, then telemetry from 0.1 s); the UNO R3 emits 263 bytes of repeating non-UTF-8 noise
after a DTR reset with no terminator before the first `a0:` line, so that first reading is a
log line and telemetry locks on the next two. Both are in `test/fixtures/telemetry/` with
their README stating provenance.

Found on hardware and fixed the same day: `LED_BUILTIN` assumption in the fixture;
`resetLikely: false` was wrong for USB-Serial-JTAG boards (the host open resets them whatever
DTR says); esptool 4.6's flasher stub fails on the C3 with "No serial data received"
(worst under MicroPython) while the ROM loader (`--no-stub`) works; probe-rs prints a
MAC-formatted serial for the C3's USB-JTAG, which the probe tools rejected;
`arduino_upload` accepted a UNO FQBN aimed at the C3's port; the ring buffer invented a blank
line when a drop split a CRLF; the ROM loader cannot `erase_flash` on the C3, so the erase
tool now refuses clearly on that path and the suites restore with `esp_flash` + `noStub`;
`probe_reset` passed an unsupported `--method` flag to probe-rs 0.32; auto-detect now locks a
repeating cycle of labelled lines such as `temp:21` / `hum:40` (a sketch printing one label
twice per pass still needs `parser: "labelled"`).

Final suite results on the merged tree (`test/hil/*.hil.ts`, gated by `EMBEDDED_MCP_HIL=1`,
an exact FQBN and the board's USB identity):

| Suite | Result |
| --- | --- |
| `xiao-c3.hil.ts` | 21/21 |
| `xiao-c3-adapters.hil.ts` | 24/24 |
| `uno-r3.hil.ts` | 19 passed, 1 skipped (Servo library not installed) |
| `arduino-serial-echo.hil.ts` | 7 passed, 2 skipped (interactive) |
| `telemetry.hil.ts` | 10/10 with the UNO as primary, 10/10 with the XIAO as primary |

Not yet done on hardware: ESP-IDF `esp_build` (ESP-IDF is not installed on the test Mac);
STM32, nRF, RP2350 and any Linux host.

## Security reviews before merge

Project rule since 1 Nov. The built-in `/security-review` needs a GitHub remote, which does
not exist yet, so reviews ran as dedicated reviewer agents over `git diff` and their findings
are listed here with what was done about them.

| Date | Branch | Result |
| --- | --- | --- |
| 1 Nov, before the rule | `compat/cross-os` (2 rounds), `feat/telemetry-capture`, `fix/serial-hardware-findings`, `fix/ring-crlf-boundary`, `fix/esp-probe-hardware-findings` | merged without a separate review; covered by the retroactive review below |
| 2 Nov | `feat/telemetry-dashboard` (e559393) | 0 critical, 0 high, 1 medium (token in the browser launcher's argv on shared Linux hosts), 3 low (unbounded SSE clients, snapshot without a `max`, raw error echo). Loopback bind, Host check, nonce CSP, textContent-only rendering and cmd.exe allowlist found sound. All four fixed on the branch before merge (one-shot launch URL, 16-stream cap, snapshot `max`, fixed error body). |
| 2 Nov | `fix/esp-probe-round2` (c2c93af, 8883c9a) | 0 critical/high, 1 medium (probe-rs stderr into `error.message` unbounded and unsanitised), 2 low (retry trigger by substring; raw port echoed before resolution), 1 info (plausible real ST-Link serial in a test helper). All fixed in 07cb0be before merge. Retry stays a strict subset of the first argv inside the same lease; erase never spawns esptool with `noStub`. |
| 2 Nov | `compat/cross-os` round 3 (a93ad65) | 0 high/medium, 2 low (owner regex accepts homoglyphs; server.json only checked on `name`), 2 info. Every action SHA pin verified against GitHub; permissions least-privilege; no `pull_request_target`; no event context in `run:`. Lows folded into round 4. Merged. |
| 2 Nov | `feat/telemetry-dashboard` fixes (11ea43f, 08c782a, c1ec083) | the four findings above fixed with tests; one-shot `/go` link verified in headless Chrome; merged at 51eb285, 4,216 tests, 12 MCP. Remaining, documented: on a shared computer the launch link is readable in the process list until the browser loads it (60 s at most). |
| 2 Nov | `fix/telemetry-cycle-detect` | 2 medium (a one-key "cycle" dropped every other reading; an unlink-by-path after a failed containment proof), 2 low, 2 info; reviewer fuzzed 200k adversarial lines. All fixed in 649f272 and 8defeac; merged at c543fe7, 4,304 tests. |
| 2 Nov | `fix/arduino-upload-esp-stub-hint` (091f9a7) | clean; merged at 690c351. |
| 2 Nov | `fix/adapter-security-review` (ten fixes for M1-M3, M8-M10, L1, L7-L9) | 3 medium (Windows UF2 path has no symlink refusal since O_NOFOLLOW is undefined there; macOS `mount` parse spoofable by a newline in a volume name; `code.py` missing from the autorun gate), 4 low. Sent back; merge waited. |
| 2 Nov | `fix/adapter-security-review` review fixes (2494a90..1efe87b) | the three mediums and four lows fixed with tests; Windows FAT check through `fsutil` is [R]. Verified on the merged tree; merged at 5cbe56b, 4,429 tests. |
| 2 Nov | `fix/hil-restore-without-erase` (7ebff6c, test-only) | self-checked; merged at 5872475; proven on the boards (24/24, 19/20). |
| 2 Nov | `feat/telemetry-capacity` | 0 high; 1 medium (resize of a full wide buffer blocked the loop and doubled memory), 3 low, 3 info; reviewer ran a differential fuzz against an array model with no mismatch. Fixed in 4368ef4 (chunk-wise TypedArray copy, cell-based memory assertion, single-pass downsampling, `truncated` on an export cut short); merged at 0403b6a, 4,502 tests. |
| 2 Nov | `docs/telemetry-real-output` (28ab8e2, fixtures/tests/comments only) | self-checked; merged at 89a6eaf. Real ESP32-C3 boot banner replaces the from-memory one; Print.cpp read from the installed cores: AVR 1.8.6 and esp32 3.0.5 both print `nan`, `inf`, `ovf`, never `-inf`. |
| 2 Nov | `feat/telemetry-chart` (87057ec) | 0 critical/high; 1 medium (report memory capped by rows, not cells), 3 low, 1 info. Sent back; merge waited. |
| 2 Nov | `feat/telemetry-chart` fixes (341c216, ea3458b, 597e75e) + merge with capacity | all five findings fixed with mutation-checked tests; merged at e5828ed, 4,701 tests. Proven on both boards right after: 40 s recordings on the XIAO and the UNO wrote `<label>-<stamp>.csv` and `.html`; reports render in headless Chrome; relative `recordTo` refused. |
| 2 Nov | `compat/cross-os` rounds 4-5 (a75500b, 16 commits: udev rewrite, per-user locks, scanner fail-closed, release environments, set-owner, FIRST-PUSH.md) | 0 high; 2 medium (same-user break-then-create race in lock acquisition; set-owner inherits GIT_DIR), 8 low/info. Folded into round 6 on the same branch. |
| 2 Nov | `fix/recording-idle-touch` (9520bf2, ~20 lines) | self-reviewed; merged at 97defbe. Proven on hardware: an 11-minute unattended recording on the XIAO stayed open and wrote 6,597 rows (the idle sweep would have closed it at 10 minutes before the fix). |
| 2 Nov | `fix/csv-header-after-data` (97c8f7e) | self-reviewed (header only before the first row; comma/tab only); merged at b110198. |
| 2 Nov | `docs/telemetry-guide`, `fix/export-dropped` | docs-only and ~30 lines, self-reviewed; merged at 9e63860 and b30994e. |
| 2 Nov | `feat/arduino-resolve-libraries` (review: 1 medium, 23 author e-mails in new fixtures; 4 low) | fixed, then squash-merged as 2ca5edf so the addresses never enter history. A later round scrubbed the five older fixtures that still carried addresses. |
| 2 Nov | `test/hil-telemetry` (test-only) | merged at df9fd7d; passed 10/10 with the UNO as primary and 10/10 with the XIAO as primary (upload, labelled lock, 20 s of reads with zero dropped, CSV and HTML export, recordTo files, dashboard token/Host checks, two boards recording at once). |
| 2 Nov | `compat/cross-os` round 6 (eb8fa61) | 2 medium in stale-lock breaking (hard-link-less volumes; the break/create race only narrowed), 4 low, 2 info. Round 7 added a per-port breaker (`<lock>.break`, 'wx', pid/time/host) with real-process contention tests; its review found 2 medium (`release()` outside the breaker; silent no-breaker fallback directory) and 4 low, fixed in round 8. Merged as 612f415 (rounds 4-8, 26 commits); 5,140 tests; XIAO adapters 24/24, UNO 19/20, telemetry 10/10 on the boards through the new lock directory and breaker. Remaining, documented: in a lock directory shared between machines, `inspect` still judges liveness by local pid. |
| 2 Nov | `main...release/v0.1.0` retroactive (everything merged on 1 Nov) | 0 critical. **1 high**: `packaging/linux/99-embedded-mcp.rules` granted seat users `hidraw` access on vendor-only matches (keystroke-capture surface). **10 medium**: Pico UF2 and CircuitPython volume copies followed symlinks on non-FAT volumes (M1, M2); `mpy_run` arbitrary code at tier `normal` (M3); shared 1777 `/tmp` lock dir allowed a local DoS and symlink tricks (M4); `github-release` and `mcp-registry` jobs lacked `environment: release` (M5); `npx` mcpb tree unlocked in the release job (M6); secret/history scanner failed open (M7); deploy trees copied symlink targets past the dotfile check (M8); `rpi_deploy` could plant `~/bin` executables (M9); PlatformIO `lib_deps` git specs ran host code at tier `none` (M10). 10 low, 6 info. **No argv injection anywhere**; the ProcessRunner/argv rule holds in every adapter. All fixed and merged the same day across the cross-OS, adapter and telemetry streams. |
| 2 Nov | `test/hil-campaigns` (200df2f) | 0 high. 2 medium: a non-XIAO second board got a real upload after only a port-exists check; `303a:1001` is every native-USB Espressif chip, so the erase suite never confirmed a C3. 1 medium pre-existing: the echo suite had no FQBN gate. 4 low. All fixed in bac6748 and fce241a (identity map for FQBN2, `esp_chip_info` target check before any XIAO write, echo suite identity-gated, bridge vendors need an AVR named by arduino-cli, probe bound to the port's serial, per-suite unit guards). Merged at fa8b82d. |
| 9 Nov | `fix/windows-green` (the 33 Windows failures: Pico's FAT check used `fsutil`, which a standard user cannot run, so no UF2 drive was ever found; the rest test-only or timing) | Reviewer agent, two rounds over the staged diff. Round 1: no security defect; 1 medium (the first replacement, .NET `DriveInfo`, is refused under PowerShell Constrained Language Mode, so managed PCs would still find no UF2 drive), 5 low (refused drives reported as "no UF2 drive"; scan-deadline docblock stale; lock-contender stall unbounded, its signal file outside the temp folder; `createInsideRoots` docblock overstated; fixture layout), 4 info. All fixed: a `Win32_LogicalDisk` query that works unelevated and in that mode, network drives excluded, refusals named with their reason, `powershellPath` accepts only an absolute `X:\` SystemRoot. Round 2: 2 low (the query listed every drive, so a dead mapped drive could stall it; the doctor still said "no UF2 drive"), both fixed (filtered by WMI; the doctor names refused drives). Left open: the same `SystemRoot ?? windir` pattern at five other call sites; requiring a removable drive waits until a real UF2 drive's `DriveType` has been seen. The FAT query is [R] for a FAT drive: run on this PC's C: and an empty letter only. |
| 25-26 Nov | `fix/safety-guards` and `fix/release-blockers` (`309c2f4..c851939`: firmware guard, ESP eFuse refusal, Arduino fuse confirmation, MicroPython boot files, serial DTR/RTS, process cancel, PlatformIO links, Arduino recipe paths, UF2 on Linux and macOS, SDK and zod, crash guard, CI skipped while private, `set-owner --repo`) | Reviewer agent, three rounds. Round 1: 1 high (on Windows a path with no space reaches the ESP32 core's `cmd /c` hooks unquoted, and a build path of `C:\x\q,calc,` ran `calc`; the cmd.exe half was run), 2 medium (on macOS and Linux a path ending in `\` escaped the closing quote of the `bash -c` hooks, run in bash; the ESP eFuse refusal covers `esp_flash` project mode only), 3 low (shutdown after an uncaught exception kept serving; a tag pushed while private would skip the gates; an ignore rule for personal settings files was dropped), 1 info (the programmer-erase check reads the default upload properties). Round 2: the high was only partly fixed, because cmd.exe also splits on Unicode spaces that nothing quotes; the other findings were fixed. Round 3: every space but U+0020 refused on Windows, self-checked against the reviewer's list of code points. Dependencies: every changed `resolved` URL is on registry.npmjs.org with an integrity hash, and the SDK's licence is now Apache-2.0, which the generated notices show. Left open, to fix before the v0.1.0 tag: the eFuse refusal for `esp_flash` `images` mode and for PlatformIO ESP-IDF uploads, and the programmer-erase check. |

## Decisions taken for push day (for the owner to confirm)

- The history is rewritten once more before the first push (FIRST-PUSH.md step 0, in a
  publish clone): two headset model names in older commits, and a two-word Windows profile
  placeholder (since replaced by `Jane Doe`) in three commits of 2 Nov (9b5e9a6, ca1dc66,
  5d6bc74), which the identity scan reads as a name. The tree is clean; preflight's history
  scan names the commits.
- One full CI run on a private repository first (estimated $8-14 of Actions minutes on a
  free plan; all six runner labels work privately). Rulesets, environments, vulnerability
  reporting and npm provenance need the repository public, so no tag before going public.
- Dependabot stays at `open-pull-requests-limit: 0` during the private phase, raised after.
- At tag time the `[Unreleased]` notes fold into `[0.1.0]` with the tag date; the version
  stays 0.1.0 because nothing was ever published.
- `.github/FIRST-PUSH.md` is the ordered checklist; `node scripts/set-owner.mjs Murugayesu`
  fills every placeholder and runs preflight.
- The very first `npm publish` must be done by hand so npm can trust the workflow afterwards,
  and the `release` GitHub environment needs a required reviewer. Both are in `RELEASING.md`.

## Where things stand (3 Nov 2026)

Every stream's branches are merged into `release/v0.1.0` after review, and `main` equals it
at `fac1f97`. The five gated hardware suites pass on both boards from the merged tree. The
worktrees under `../worktrees/` are idle; every branch they hold is merged and they can be
removed with `git worktree remove`.

## Next steps, in order

Updated 26 Nov 2026.

1. **First push.** Merge `fix/release-blockers` into `release/v0.1.0` and `main`, then
   follow `.github/FIRST-PUSH.md` from step 0, in a publish clone, with
   `set-owner Murugayesu --repo EmbeddedCP`. Push `main` to the private repository. CI
   skips while private.
2. **Before going public:** work through the remaining review findings. Run the gates on
   macOS, and on Linux if one is available, because CI cannot show cross-OS failures until
   the repository is public.
3. **Public, first CI run, release.** FIRST-PUSH steps 8 to 12, then `RELEASING.md`.
   Publish `0.1.0-rc.0` by hand to claim the name, then tag `v0.1.0` within two days, so
   0.1.0 itself goes out with provenance.
4. **On hardware:**
   - UF2 on Linux and macOS;
   - `serial_open {dtr: false}` on a CP2102 or CH340 ESP32 DevKit;
   - the Nano Every fuse confirmation;
   - the Arduino path refusals on macOS.

Earlier steps, from 3 Nov, still to do:

1. **Owner name, then first push.** Done on 26 Nov as step 1 above.
2. **Update `docs/boards.md` and the README verification table** with the suite results
   above (the support matrix already lists the three boards).
3. **Windows hardware pass.** Work through [windows-verification.md](windows-verification.md)
   (16 checks of the telemetry, recording and dashboard `[R]` items, with exact calls and what
   a pass looks like; item 16, Safari, needs a Mac), then the five hardware suites per
   [windows-hardware-rerun.md](windows-hardware-rerun.md).
4. **README comparison section.** Espressif ships an MCP server inside ESP-IDF 6.0
   (`idf.py mcp-server`, one toolchain, one project), an on-chip `mcp-c-sdk` component that
   makes an ESP32 itself an MCP server, and hosted documentation and component-registry
   servers. Community Arduino servers wrap arduino-cli for compile, upload and serial. This
   project differs by covering eight toolchains in one server with port leases, tiers, dry
   run, telemetry and recordings, and a reviewed security model.
5. **ESP-IDF 6.0 awareness** in the esp adapter and the doctor: detect the version and
   mention the built-in server where it applies.
6. **Re-verify `docs/clients.md`** (researched 8 Sep) and test the Claude Desktop MCPB bundle
   install for real, so at least one client is recorded as tested.
7. **Linux hardware run** on any Linux host, to turn the udev and lock work from `[R]` into run.
8. **Candidates for 0.2**: a telemetry client for ESP32 boards running the on-chip MCP SDK,
   multi-board recording in one dashboard, threshold alerts during long runs.

## Rules learned the hard way

- "No board is connected" is never a standing fact. List ports immediately before any device
  command and pass an explicit port. A test sketch once overwrote a board on Windows because
  an agent trusted a stale brief (31 Oct).
- Back up a board's flash before the first write. Both Mac boards were read in full first.
- Keep `[R]` markers until the behaviour is seen for real, and say which machine saw it.
- A fixture's provenance (real capture, redacted, synthetic) goes in its folder's README.
- Never run `git rebase --exec`, or any git command with `GIT_DIR` exported, near a shared
  repository or its worktrees. A replay gate once leaked `GIT_DIR` into a test's `git init`
  and set `core.bare` on the main checkout. Replays belong in an independent clone.
- Squash-merge any branch whose history holds content that was later redacted, so the
  redacted content never enters `main`.
- esptool's flasher stub is unreliable on the ESP32-C3 over native USB; the server retries
  with the ROM loader (`--no-stub`) on 303a ports, and erase is refused on that path.
