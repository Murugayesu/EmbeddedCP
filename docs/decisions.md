# Decisions

Short records of the choices that shaped this codebase, with what was actually
verified rather than assumed. Dated 2026-09-08 unless noted.

## 1. Target the MCP SDK v2 line, behind a four-file seam

`@modelcontextprotocol/sdk` 1.30.0 is the **maintenance** line for the previous
major version. The current line is the split `@modelcontextprotocol/server`,
`/client` and `/core` packages at 2.0.0, which require Node 20 or newer and
Zod 4 — matching this project's stack.

Starting a new project on a maintenance branch would mean a forced migration
inside the first year. The risk of the newer line is that it is young, so every
SDK type and call is confined to `src/mcp/` (four files). Adapters register
through our own `ToolRegistrar` and receive our own `ToolContext`. Reverting to
the 1.x line means rewriting those files and nothing else.

**Note, 2026-10-31.** The four files are `src/mcp/registrar.ts`, `src/mcp/result.ts`,
`src/server.ts` and `src/index.ts`, so two of them sit outside `src/mcp/`.

**Verified:** `serveStdio` takes a server *factory*, not a transport instance,
and returns a handle with `close()`. The tool handler's second argument exposes
`mcpReq.signal`, `mcpReq._meta.progressToken` and `mcpReq.notify`.

## 2. Serve both protocol eras

`serveStdio` accepts `legacy: 'serve' | 'reject'`. This server passes `'serve'`
explicitly. Clients that open with the 2025-era handshake are served rather than
turned away, which matters because MCP client support is spread across many
editors and CLI agents that update at different rates.

## 3. Log to stderr, not through the protocol

The SDK marks `ctx.mcpReq.log` deprecated as of protocol revision 2026-07-28,
directing stdio servers to stderr. That is what `src/core/logging.ts` does, and
`installStdoutGuard` redirects any stray `console.log` — including from a
dependency — away from stdout, because a single stray write corrupts the
JSON-RPC stream and drops the connection.

## 4. TypeScript 7 for checking; no declaration emit; Biome for linting

TypeScript 7.0 is a Go implementation distributed as platform-specific binaries,
and it **ships no compiler API**. Verified directly: importing `typescript`
yields only `default`, `version` and `versionMajorMinor`.

Consequences, and what was done about each:

| Needs the compiler API | Resolution |
| --- | --- |
| `.d.ts` emit (via `tsup`'s `dts` option) | Not needed. This package ships an executable, not a library. `dts: false`. |
| Type-aware ESLint rules | Replaced with **Biome**, which has its own parser and no TypeScript dependency. |
| `tsc --noEmit` type checking | Works, and is fast. This is the primary check. |

If a future need genuinely requires the API, `@typescript/typescript6` (6.0.2)
provides the classic compiler alongside, without downgrading the checker.

## 5. Native serial primary, with a fallback path

`serialport` 13 is an `optionalDependency`, imported lazily inside a try/catch.
It is preferred because it reports USB vendor and product identifiers, which is
what turns a meaningless `COM7` into a recognisable board, and because DTR and
RTS control is required for ESP32 and AVR reset behaviour.

**Correction to an earlier assumption:** the published package *does* contain a
`win32-arm64` prebuild, alongside `darwin-x64+arm64`, `win32-x64`, `win32-ia32`
and the Linux set. Windows on ARM is therefore covered, and the fallback exists
for genuinely unexpected load failures rather than for a known gap.

The module must stay **external** to the bundle. Bundling it makes esbuild emit
a `require` shim that throws `Dynamic require of "stream" is not supported`, and
the failure surfaces only at runtime as a missing serial backend.

## 6. One process runner, no shell, branded executables

Every subprocess in the project goes through `RealProcessRunner`. It never uses
`shell: true`, so an argument containing a space or a semicolon is data. The
executable parameter is a `ResolvedExecutable`, a branded type that only the
toolchain locator or explicit user configuration can mint, so a tool argument
can never become the thing that is executed.

Windows batch files are the one case needing `cmd.exe`, because Node refuses to
spawn them otherwise (the fix for CVE-2024-27980). Arguments are validated
against a conservative allowlist and **rejected** rather than escaped, since
escaping cmd.exe correctly is not reliably possible.

## 7. Discovery searches known locations as a first-class strategy

Desktop MCP hosts launch servers from the GUI session, which never sources a
shell profile, so a Homebrew or ESP-IDF path exported in `.zshrc` is invisible.

**Verified on this machine:** with Homebrew removed from `PATH`, discovery still
located `arduino-cli` 1.5.1 at `/opt/homebrew/bin/arduino-cli` through the
known-locations list. A candidate is accepted only once its version probe exits
cleanly, because a broken shim fails later and further from the cause than a
missing binary. Every candidate tried is recorded, so the doctor can explain a
failure rather than only report one.

## 8. Client neutrality

MCP is an open protocol and this server assumes no particular client.

- Every result carries **both** a text summary and structured content, so a
  client that ignores `structuredContent` still gets a usable answer.
- Result size is capped **server-side**. The `_meta` size hint is advisory; no
  client has to understand it.
- Tool names are `snake_case` with a namespace prefix, kept short because some
  clients prefix tool names with the server name and impose a total length cap.
- Destructive operations are gated by the server itself, not by trusting a
  client to honour `destructiveHint`.

## 9. A user-level npm setting can break platform binaries

Not a design decision, but worth recording because it cost real debugging time
and will recur.

A `~/.npmrc` containing `os=linux` (a common leftover from building container
images) makes npm resolve **every** package's platform-specific
`optionalDependencies` for Linux. On this machine that silently installed Linux
builds of esbuild, rollup, the TypeScript 7 compiler and the serialport
bindings, all of which then failed to load.

The project's `.npmrc` sets `os=` and `cpu=` to empty, which resets the
inherited value to "detect the host" and suits macOS, Windows and Linux hosts
alike. A platform must never be hardcoded there. The doctor's serial-backend
check names this as a possible cause when the native binding will not load.

## 10. Portability constraints taken from how clients actually behave

Researched across twelve MCP clients on 2026-09-08. These are enforced in code,
not left to reviewer discipline, because every one of them fails *silently*.

| Constraint | Why | Where enforced |
| --- | --- | --- |
| Tool names ≤ 40 characters | Clients prefix names with a server identifier (`mcp__<server>__<tool>`) and the Anthropic API rejects the result over 64. Gemini CLI truncates at 63. | `MAX_TOOL_NAME_LENGTH` in `src/mcp/registrar.ts`, with a test |
| Tool names use only `[a-z0-9_]` | The intersection of the current specification, the older SEP that also allowed `/`, and the sanitising several clients apply. A rewritten name breaks a user's allowlist. | `TOOL_NAME` regex, with a test |
| Server name `embedded-mcp`, hyphen not underscore | Gemini CLI splits tool names on the first underscore after its prefix, so an underscore in the server name misparses. | Documented in `docs/clients.md` |
| No `anyOf`, `oneOf` or `allOf` at an input schema root | The Anthropic API rejects root-level combinators, and Claude Code silently flattens the schema. | Inputs are plain `z.object` shapes |
| Always emit a text block | No client documents whether it reads `structuredContent`. Text is the only universally safe channel. | `okResult` and `errorResult` always emit one, with a test |
| Cap result size server-side | There is no cross-client convention and no spec-level limit. The strictest mainstream client warns at 10k tokens and hard-caps at 25k. | `limits.maxResultChars` |
| Stay well under thirty tools | Windsurf caps at 100 tools across all servers, Cursor reportedly around 40. This server is one of several a user has installed. | A roadmap constraint on adapter design. Replaced by decision 12. |
| Start in under ten seconds | Codex CLI's startup timeout defaults to 10s, and a cold `npx -y` download can exceed it. | Documented; global install recommended |

Two client behaviours are worth knowing but cannot be relied on. VS Code is the
only client verified to change its confirmation behaviour based on annotations,
and it keys on `readOnlyHint` rather than `destructiveHint`. No client is
verified to prompt because of `destructiveHint`. The annotations are set anyway
because they are correct and cheap, but **the confirmation gate is enforced in
this server**, never delegated to a client.

## 11. Tools that open a device need a named target

Dated 2026-10-31.

A tool that picks its own port can overwrite the wrong board's firmware. A board can be
plugged in after the last check, so an old observation says nothing about what is attached
now.

"Exactly one board matches" used to be enough for a tool to go ahead. It is not consent. A
clone, a second project on the desk and a board in use all look like the board that was
meant, and the bridge chip alone says nothing about what is behind it. So a real run now
needs its target named, and an omitted target comes back as a list of candidates with
nothing opened. A dry run writes nothing, so it may show a suggestion.

| Adapter | Rule in the code |
| --- | --- |
| Arduino | `arduino_upload` needs `port`, or `noPort: true` for an uploader that really takes no port. |
| ESP | Tools that open a port need `port`, or the configured default port. A detected port is only ever a suggestion. esptool's own port scan is never used. |
| PlatformIO | `pio_upload` needs `port`, or a debug probe stated by the project or the caller. A project's `upload_port` does not count, because it may be a pattern or out of date. |
| Pico | `pico_flash` needs `volume` for a UF2 copy or `serial` for a real picotool load. A dry run can inspect a BOOTSEL board without a serial. |
| MicroPython | Tools that reach a board need `port`, or `drive`. mpremote's `connect auto` is never used. |
| Serial | `serial_open` needs `port`, or the configured default port. |

`stm32_*` and `probe_*` need the probe named on a real run, and a dry run can suggest the
attached one. The chosen serial is passed to the tool, so a probe plugged in later cannot
become the target.

**Exceptions.** The README lists these. `arduino_chip_info` opens the one board that matches
its FQBN. It writes nothing, but opening the port resets that board.

**Note, 2026-10-31.** `arduino_chip_info` now follows the rule: a real run needs `port`, and
a dry run can suggest the one match. The exception above no longer applies.

**Verified:** by unit tests with scripted subprocesses, not against a real board.

## 12. Going past the thirty-tool limit

Dated 2026-10-31.

Decision 10 set a limit of about thirty tools, because some clients cap the total across
every server and drop the excess silently. The server now has 53.

The limit could only have held by merging tools across toolchains or by leaving families
out. The release has to cover Arduino, ESP, STM32, Raspberry Pi and other boards, so
leaving them out was not an option. Each adapter is already small, at two to fourteen
tools.

`EMBEDDED_MCP_ADAPTERS` is the mitigation. It keeps the eight core tools and only the
named adapters, so `arduino,espidf` is 29 tools and `pico,micropython` is 16.

The cost is that Cursor with the defaults may lose tools silently, because it is reported
to stop at about 40. That is why the setting is in the README and in the Cursor
entry of `docs/clients.md`. An unknown id is ignored, and a value with no valid id enables
everything, so a typo gives a larger tool list rather than an error.

**Verified:** the count of 53, by reading the registrations. The Cursor cap is a report,
not something measured here.

**Current note, 2026-12-01.** The server now has 59 tools, including 13 always-on tools.
Unknown adapter ids now fail configuration validation instead of enabling every adapter.
The counts in this dated decision describe its original state; use the README for current counts.

## 13. PlatformIO as the broad-coverage path

Dated 2026-10-31.

The vendor adapters cover the boards people ask for most, but each one is a project. A
separate adapter for LPC, Kinetis, i.MX RT, GD32V and K210 would not repay the work.
PlatformIO reaches well over a thousand boards through one CLI on every OS, so it takes
the long tail with four tools.

It is a second path, not a replacement. `esp_flash` and `stm32_flash` stay, because they
work without a PlatformIO project.

The risk is that PlatformIO does more than this server asks. A project's `targets` setting
can reach `fuses` or `erase`, and `upload_command`, `upload_flags` and `extra_scripts` can
run anything. So `targets` is checked against an allowlist, destructive upload settings are
refused, and whatever a project adds to the upload step is shown in the plan.

**Verified:** PlatformIO Core 6.2.0's flags and build behaviour, by running `pio` directly.
`pio_upload` itself has not been run: its tests script the subprocess.

## 14. No remote execution in `rpi_deploy`

Dated 2026-10-31.

A deploy tool that restarts a service is the obvious design, and it was rejected.
`rpi_deploy` copies files with `scp` and stops.

A restart would make a remote command depend on a tool input. The adapter's useful
property is that its only remote command is one constant, `sh -s`, with a fixed script on
stdin, which makes it easy to audit. A restart step would also work only where `sudo`
needs no password, and starting copied code is remote execution by another name.

Copying can reach the same place, so the path rules matter as much. Remote paths are held
to an allowlist, and dot-paths and system folders are refused, because copying into
`~/.ssh`, `~/.bashrc` or `/etc/cron.d` runs code or grants access. A leading-dot source is
refused too. Host keys are never relaxed, and `BatchMode=yes` turns a prompt into a
failure.

The cost is one extra step: the result tells the person to restart the service themselves.

**Verified:** that `--` stops a `-o` style host being read as an option, on the OpenSSH
clients available on Windows. No deploy has reached a real Pi.

## 15. Fixtures moved to `test/fixtures`

Dated 2026-10-31.

Recorded tool output moved from a top-level `fixtures/` folder to `test/fixtures/`, so
that test data sits with the tests that read it.

Fixtures are not ordinary source, and two rules now apply to that path. Biome skips it,
because a formatter would change recorded output. `.gitattributes` marks it `-text`,
because Windows captures hold real CRLF line endings and the parsers are tested on exactly
those bytes.

They are not in the npm package, because the `files` list in `package.json` does not name
them.

## 16. probe-rs first, OpenOCD from fixed templates

Dated 2026-10-31.

The vendor tools leave a gap: nRF, SAM, LPC and RP2 chips, and anyone on macOS or Linux who
will not install ST's tools. The probe adapter fills it. probe-rs is primary, because it is
one binary for ST-Link, J-Link and CMSIS-DAP, it can list probes, and it takes a chip name
rather than a script.

OpenOCD is a flashing fallback only, with tighter limits. Its `-c` argument runs Tcl, and
the `program` command parses a file path as Tcl a second time, so a free-form value could
run anything. It is therefore driven from one fixed template with validated values, and
paths holding Tcl metacharacters are refused. It also cannot list probes, and it opens the
first one matching the interface. So nothing is inferred on that path: the interface must
be named, plus the probe's serial or an explicit `anyProbe: true`.

The backend is chosen once, before anything runs, and is never swapped after a failure.
Flashing with a second tool after the first failed halfway would hide what happened.

nrfutil is not used. Its reference pages could not be read when this was written, and
second-hand reports say `device program` defaults to erasing the whole chip, which is too
dangerous to get wrong from a forum post.

**Verified:** OpenOCD's interface and target names by parsing config only, and the Tcl
injection by replaying the `program` proc's lines in the real interpreter. `program` has
never completed against a chip, and probe-rs has never been run here.

## 17. The dashboard reads by cursor and listens only for wake-ups

Dated 2026-11-01.

A chart has to stream, and MCP tools cannot, so the server serves a page of its own. It uses
`node:http` and Server-Sent Events with no new dependency, and the chart is canvas in one string
in the bundle, because users may be offline.

`TelemetrySource.subscribe` carries no position a client could resume from, so forwarding its
samples could not close the gap between a page's snapshot and its stream, or survive a reconnect.
Samples therefore always go through cursored `read()`, and an update only says that something
changed. The same choice gives backpressure for free: a slow page falls behind in the source's
buffer, and the server holds no samples per client.

Lines are the exception. The dashboard holds one subscription per session, from `start` to
`stop`, feeding a numbered ring of the last 2000 lines, and ignores the lines `read()` also
returns so that none can appear twice. A boot message stays visible however many samples follow
it, and because the ring belongs to the session rather than the page, a reload or a late page
still sees what was printed while nothing was connected.

The token is in the URL path, so a page needs no cookie or login, and it is why the page sets
`Referrer-Policy: no-referrer`. The Host check is there for DNS rebinding. The token alone does
not protect against that if it leaks, and the check costs one comparison.

`openBrowser` gives the launcher a single-use link rather than the real URL, because a process's
arguments are readable by other users, and on Linux the browser keeps them for as long as it
runs. The checks run before the link is spent, so a stray request cannot leave the opened browser
with a 404. A local user who reads the link and wins the race to it can still get in. That window
closes in the moment the browser loads the page, and is stated where a user will read it.

The tool has one name and three actions of different risk, so `tierForCall` picks the gate for
each call. Two tools would have cost a slot in a list some clients cap, and a check inside the
handler would have been a second copy of the gate.

Starting the dashboard also starts parsing if nothing else has, because `subscribe` creates a
pipeline without a parser, and a page on it would wait forever without saying why. It checks
first, because starting again with default options would discard a parser the user forced.

**Verified:** the page ran in headless Chrome 156 and Edge 148 on macOS against the real session
manager, `TelemetryHub` and server, with a scripted serial backend, from live to session closed,
with no console or CSP errors. It then ran on a XIAO ESP32-C3 and an UNO on macOS. Safari and
opening a browser on Windows and Linux are `[R]`.

## 18. Recordings stream to a file, and panels replace a second axis

Dated 2026-11-01.

The buffer holds 10,000 records, so an export taken after a long run has already lost its start,
and a run nobody exports is gone. Keeping every run therefore means writing as data arrives. It is
opt-in per call, with a confirmation, because a server that writes files without being asked is
worse than one that needs asking.

The CSV is the record and the HTML is a view of it. A day at 100 Hz is 8.6 million rows, which no
browser will load, so a report embeds at most 200,000 points. Above that they are per-bucket
minimums and maximums, labelled as reduced, and the summary table is computed from every record. A
reduced report offers no CSV download, because those points are not readings. The limit also counts
readings, at 2 million, because the data is held in memory once per recording and a row of 64
channels costs twenty times a row of three. Line text has its own 8 MiB cap for the same reason.

Every file is created through `createInsideRoots` and written only through its handle, which stays
on that file whatever happens to the path. Reading the CSV back at the end would mean trusting the
path again, and a swapped file could end up inside a report, so the report is built in memory as
records arrive. This also keeps what the CSV cannot: a reported nan stays a gap, and log text stays
as the board printed it, without the guard added for spreadsheets.

A recording counts as activity for the idle sweep, which is what lets it outlast the ten-minute
window with nobody reading. Only records count, so a board that goes silent is still swept and the
recording ends with its report, rather than a dead board holding the port for ever.

The recorder uses one `subscribe` call and needs no hook in the hub. Channels are not known in
advance and can appear partway through, and a file's first line cannot grow without moving
everything after it. So the header is a fixed 8 KiB, padded by a final empty cell, and is
overwritten in place when a channel appears. A killed run therefore keeps every column name, at
the cost of one blank column. Names that do not fit are left off the end, because columns are
positional and a file with no header would begin with a hole of NUL bytes. A long format with one
reading per row would avoid this, but it is not what a person expects to open in a spreadsheet.

A saved report has no server in front of it, so its protection has to travel with it: a content
security policy in the file with no `connect-src`, and device text held in a JSON block that is
escaped so a `</script>` in a log line stays data.

Mixed scales get stacked panels on one time axis rather than a second Y axis. How two scales line
up on one plot is arbitrary, so two axes imply correlations the data does not have, and they cannot
handle three scales. The panel split has hysteresis, because a live signal crossing the threshold
must not make the chart jump between frames. The 100 times trigger is deliberately high: real boards
measured at 5 times or less, and any trigger low enough to fire on those would split ordinary sensor
pairs, so Split channels is a button instead.

A dashboard snapshot opens on the newest records. An omitted cursor means the oldest, so with a
large buffer a capped read showed the start of the run. It reports no drops, because a window this
reader chose to start late has lost it nothing.

**Verified:** a real recording through the session manager and hub, with scripted serial bytes, gave
a report that matched its CSV and opened from `file://` in headless Chrome 156 and Edge 148 with no
console or CSP errors. Panels, units and Split channels ran on the live page in Chrome. On macOS,
recordings ran on a XIAO ESP32-C3 and an UNO for 40 seconds, and on the XIAO unattended for 11
minutes, 6,597 samples, past the idle window. Safari, Windows file behaviour and runs past 250,000
rows are `[R]`. The chip stuck on Reconnecting came from a real-board capture under virtual time. It was not
reproduced, and the fix was shown only by simulating that state.

