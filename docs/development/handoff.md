# Handoff: porting embedded-mcp to Windows and continuing development

> **Status note, added 2026-10-31.** This document describes the state as of 16 Sep 2026.
> Much of it is out of date, including the tool count, the adapter list and what has been
> verified. For what has changed, see the [README](../../README.md) and
> [docs/decisions.md](../decisions.md). Trust the code over this document.

Written 2026-09-16. Everything here was verified on macOS 27 (arm64, Node 22.14)
unless it says otherwise. Where something is unverified, it says so, because on
this project the unverified parts are concentrated exactly where you are going
next.

---

## 1. What this is

`embedded-mcp` is an open-source MCP server for embedded development. It lets an
AI assistant discover boards, build firmware, flash it, and read serial output by
driving the command-line toolchains you already have installed, while your IDE
stays open for editing.

It is deliberately **not** tied to one AI vendor. MCP is an open protocol, and
this server is verified to work with clients on both the current and the previous
protocol handshake.

### Why it exists

A prior-art audit on 2026-09-08 examined seven existing MCP servers for embedded
work. None covered more than one toolchain, none was Windows-ready, and none had
meaningful tests around the parts that touch hardware. The strongest of them
(`hardware-mcp/arduino-mcp-server`) is Arduino-only, has Ubuntu-only CI, and is
roughly 2,600 lines in a single file.

Forking was rejected. The decision was a fresh TypeScript build with a shared
core and pluggable toolchain adapters, with Windows and macOS CI from the first
commit.

### The three problems it takes seriously

**Your PATH is not the server's PATH.** Desktop MCP hosts launch servers from the
GUI session, which never sources a shell profile. A Homebrew or ESP-IDF path
exported in `.zshrc` is invisible. Discovery therefore searches known install
locations as a first-class strategy, and records every place it looked so a
failure can be explained rather than merely reported.

**Flashing and monitoring fight over the same port.** An upload attempted while a
serial monitor is open fails with a message naming neither. The port coordinator
suspends the monitor, flashes, and resumes it.

**Some operations cannot be undone.** Erasing a chip or writing option bytes is
gated behind explicit confirmation, and every device write supports a dry run
that shows the exact command first.

---

## 2. Current state, honestly

| Gate | Result |
| --- | --- |
| Lint (Biome) | 0 findings |
| Typecheck (TypeScript 7) | Clean |
| Build (tsup) | Clean |
| Tests | 335 passing, 27 files |

Source: 51 files, ~9,900 lines. Tests: ~4,800 lines. 40 fixture files.

### What works

- **Core**: process runner, toolchain discovery, config, diagnostics, MCP layer.
- **Serial**: buffered sessions with cursor-based polling, port coordinator,
  cross-process advisory locks.
- **Device diagnosis**: USB probing that tells "no board connected" apart from
  "board connected, driver missing".
- **Arduino**: discovery, compile, boards, cores, libraries. Verified against the
  real `arduino-cli` 1.5.1.

Eighteen tools are registered. A real Blink compile for `arduino:avr:uno`
succeeds through the protocol and reports 924 of 32,256 bytes used plus the five
binaries produced. A syntax error comes back as a structured diagnostic with
file, line and column.

### What does not work yet

- **Upload has never written to a board.** It is covered by tests and a dry run
  only. This is the single largest gap.
- **ESP-IDF and STM32 adapters do not exist.**
- **The Windows USB probe has never run on Windows.** Its fixtures are
  hand-written from documented output shapes, not captured. See §5.

### The four `[R]` markers

These are places in the code where a flag was read from `--help` but never
executed, marked so a future reader knows the difference:

| File | What is unverified |
| --- | --- |
| `src/adapters/arduino/argv.ts:71` | `--skip-post-install` / `--no-overwrite` on `core install` |
| `src/adapters/arduino/wire.ts:128` | The populated `matching_boards` shape, never seen with a board attached |
| `src/adapters/arduino/tools/cores.ts:106` | Install progress is reported as text, not parsed |
| `src/adapters/arduino/tools/upload.ts:111` | The upload argv parses, but no upload has run |

---

## 3. Getting it onto Windows

### 3.1 Copy the project

Copy everything **except** `node_modules/` and `dist/`. Both are platform
specific and must be rebuilt. `.gitignore` already excludes them.

This is not a git repository yet. Initialising one before you copy is worth it:

```bash
git init && git add -A && git commit -m "Initial commit"
```

### 3.2 Prerequisites on Windows

| Requirement | Install |
| --- | --- |
| Node.js 22 or newer | `winget install OpenJS.NodeJS.LTS` |
| Git | `winget install Git.Git` |
| arduino-cli | `winget install ArduinoSA.CLI` |

Verify with `node --version` before going further. The project sets
`engines.node: ">=22"` and the doctor fails the check below that.

### 3.3 Read this before running npm install

**A user-level `~/.npmrc` containing `os=` or `cpu=` will silently break the
install.** This is not hypothetical: it happened on the development Mac and cost
real debugging time.

A line like `os=linux` (a common leftover from building container images) makes
npm resolve **every** package's platform-specific `optionalDependencies` for that
platform. On the Mac it installed Linux builds of esbuild, rollup, the TypeScript
compiler and the serial bindings, all of which then failed to load, with four
unrelated-looking symptoms at once.

Check before installing:

```bash
npm config get os
npm config get cpu
```

Both should print an empty line. If either prints a platform name, remove that
line from `%USERPROFILE%\.npmrc`.

The project ships its own `.npmrc` with empty `os=` and `cpu=` values, which
resets an inherited setting to "detect the host". **Never put a concrete platform
there** — it would break every other machine.

### 3.4 Build and verify

```bash
npm ci
npm run build
npm test
node dist/index.js --doctor
```

Expected on a fresh Windows machine: tests pass, and the doctor reports
arduino-cli found, the serial backend loaded, no project directories configured,
and no board connected.

If the serial backend does not load, that is the `.npmrc` problem above. The
doctor's own remediation says so.

### 3.5 Register it with your AI client

`docs/clients.md` has a copy-paste block for twelve clients. The Windows-specific
warning applies to all of them: several clients spawn without a shell, and `npx`
is really `npx.cmd`. If a client reports `spawn npx ENOENT`:

```json
{ "command": "cmd", "args": ["/c", "npx", "-y", "embedded-mcp"] }
```

Installing globally avoids it entirely and starts faster:

```bash
npm i -g embedded-mcp
```

---

## 4. Windows behaviour already handled in code

These were written cross-platform from the start and are unit-tested from macOS
by injecting an `OsInfo` for `win32`. You should not need to write them, but you
should know they exist.

| Concern | Where | What it does |
| --- | --- | --- |
| `.bat` and `.cmd` cannot be spawned | `src/core/process/bat.ts` | Node refuses to spawn them without a shell (the CVE-2024-27980 fix). Routes through `cmd.exe /d /s /c` with verbatim quoting, and **rejects** arguments containing cmd.exe metacharacters rather than escaping them, because escaping cmd.exe correctly is not reliably possible. |
| Killing a build tree | `src/core/process/kill-tree.ts` | Windows has no process groups. Uses `taskkill /T /F`; POSIX uses a negative PID. |
| `COM10` and above | `src/core/os/ports.ts` | Needs the `\\.\` device-namespace prefix to open, but CLI tools only accept the plain `COM10`. Both forms are produced from one canonical key. |
| `PATHEXT` | `src/core/os/platform.ts` | PATH is scanned by hand rather than shelling out to `where.exe`, applying PATHEXT the way Windows actually resolves a bare command name. |
| Config and cache directories | `src/core/os/platform.ts` | `%APPDATA%` and `%LOCALAPPDATA%` on Windows, XDG and `~/Library` elsewhere. |

---

## 5. What needs a real Windows machine (priority order)

This is the actual work waiting for you. Everything here is either unverified or
untestable from macOS.

### 5.1 The USB device probe — highest priority

`src/core/serial/probes/windows-pnp.ts` invokes PowerShell to enumerate USB
devices and diagnose missing drivers. **It has never run.** Its five fixtures in
`test/fixtures/os/win32/` are hand-written from documented output shapes, and
`test/fixtures/os/README.md` says so explicitly.

The design insight it encodes is worth preserving: it filters on **known USB
vendor IDs regardless of device class**, not on `PNPClass='Ports'`. A CH340 with
no driver does not appear under Ports at all; it sits under an unknown class with
`ConfigManagerErrorCode = 28`. That device is precisely the one the user needs
told about.

What to do:

1. Plug in a CH340 board, a CP210x board and an ST-Link.
2. Run the PowerShell command the probe builds and capture the real output.
3. Replace the hand-written fixtures with real captures and update the README's
   provenance table.
4. Fix whatever the parser gets wrong.

Also test the case with **no driver installed**, which may mean deliberately not
installing the CH340 driver first. That is the whole point of the module.

### 5.2 Upload to a real board

Works on either platform, but it is the largest functional gap. `SerialEcho.ino`
in `test/fixtures/sketches/` exists for this: it prints
`embedded-mcp serial-echo ready uptime=<n>` every second and answers `ping` with
`pong`.

The sequence to verify:

1. `port_list` shows the board with its chip and VID/PID.
2. `arduino_compile` builds SerialEcho.
3. `arduino_upload` with `dryRun: true` shows the resolved port and command.
4. `arduino_upload` succeeds and the board resets.
5. `serial_open`, then `serial_read` with `until` matching the banner.
6. `serial_write` `ping` produces `pong`.
7. **With the session still open**, upload again. The session must suspend,
   the upload succeed, and the session resume showing a fresh banner. This is the
   port coordinator's entire reason for existing.
8. Open the Arduino IDE serial monitor on the same port, then upload. Expect a
   clear `PORT_BUSY_EXTERNAL` naming the holder, not a hang.
9. Unplug mid-session. Expect `SERIAL_DISCONNECTED` and a released lock.

### 5.3 Long paths

Windows builds fail past 260 characters. The plan calls for passing
`--build-path` under `%LOCALAPPDATA%\Temp\embedded-mcp\<hash>` when a project
path is long. **This is not implemented.** Reproduce it first, then fix it.

### 5.4 Driver-present-but-wrong cases

Zadig assigns WinUSB to a device for JTAG use and the COM port disappears. ST-Link
must **not** be Zadig'd, because that breaks STM32CubeIDE, while CMSIS-DAP v2
needs it. The probe should distinguish these. Untested.

---

## 6. Architecture

```
Claude Desktop / Code / VS Code / Cursor / Codex / Gemini / ...
                      │  stdio JSON-RPC
                      ▼
              src/index.ts          CLI flags, or serve
                      │
              src/server.ts         assembles context, registers tools
                      │
   src/mcp/*  ◄── the ONLY code that imports the MCP SDK
   registrar.ts  result.ts
                      │  ToolRegistrar / ToolContext (our own types)
        ┌─────────────┴──────────────┐
        ▼                            ▼
   src/tools/*                  src/adapters/*
   doctor, ports, serial        arduino/ (espidf/, stm32/ to come)
        │                            │
        └──────────┬─────────────────┘
                   ▼
              src/core/*
   config  errors  logging  diagnostics
   os/{platform,ports}      process/{runner,bat,kill-tree,output-collector}
   serial/{session,manager,ring-buffer,backends,probes,enumerator,usb-ids}
   ports/{coordinator,lockfile}      toolchain/{locator,candidates}
```

### Two boundaries a review must enforce

**Nothing outside `src/mcp/` imports the SDK.** Adapters register through our own
`ToolRegistrar` and receive our own `ToolContext`. This is what keeps an SDK
upgrade to four files.

**Every subprocess goes through `ProcessRunner`.** It never uses a shell, and its
executable parameter is a branded `ResolvedExecutable` that only the toolchain
locator or explicit user configuration can produce. A tool argument therefore
cannot become the thing that gets executed.

### The contracts

Four files define the boundaries everything else implements. Treat changes to
them as API changes:

- `src/adapters/types.ts` — `ToolchainAdapter`, `AdapterContext`, `Diagnostic`
- `src/core/serial/types.ts` — `SerialBackend`, `SerialSessionManager`
- `src/core/ports/types.ts` — `PortCoordinator`, `Lease`
- `src/mcp/registrar.ts` — `ToolDefinition`, the destructive tiers

---

## 7. The tool surface

Eighteen tools. Tiers come from `src/mcp/registrar.ts`: `none` runs freely,
`local` needs `confirm`, `normal` supports `dryRun`, `high` needs both.

| Tool | Tier | Notes |
| --- | --- | --- |
| `embedded_doctor` | none | Run this first when anything fails |
| `port_list` | none | Empty is a normal answer, not an error |
| `serial_open` | normal | Opening asserts DTR, which resets many boards |
| `serial_read` | none | Cursor-based polling, optional `until` regex |
| `serial_write` | normal | |
| `serial_close` | none | Annotated not-read-only, since it changes state |
| `serial_list` | none | |
| `arduino_list_boards` | none | |
| `arduino_board_details` | none | |
| `arduino_search_boards` | none | |
| `arduino_list_cores` | none | |
| `arduino_install_core` | local | |
| `arduino_lib_search` | none | |
| `arduino_lib_list` | none | |
| `arduino_lib_install` | local | |
| `arduino_compile` | none | Annotated not-read-only: it writes a build directory |
| `arduino_upload` | normal | **Never run against hardware** |
| `arduino_doctor` | none | |

---

## 8. Decisions and why

Full records with evidence are in `docs/decisions.md`. The ones that will shape
your next decisions:

**MCP SDK v2, behind a four-file seam.** `@modelcontextprotocol/sdk` 1.30 is the
*maintenance* line for the previous major version. The current line is the split
`@modelcontextprotocol/server` / `client` / `core` at 2.0.0. Starting a new
project on a maintenance branch would mean a forced migration within a year. The
risk is that the new line is young, so it is confined to `src/mcp/`.

**Both protocol eras are served.** `serveStdio` is passed `legacy: 'serve'`
explicitly, and `test/mcp/legacy-era.mcp.ts` proves it with **raw JSON-RPC**
rather than the SDK client, so the SDK cannot quietly satisfy both ends.

**TypeScript 7 for checking only; no declaration emit; Biome for linting.**
TypeScript 7 is a Go implementation that ships **no compiler API** — verified by
inspection; importing it yields only a version string. Three things normally need
it: declaration emit (not needed, this ships an executable), type-aware ESLint
(replaced by Biome, which has its own parser), and `tsc --noEmit` (works, and is
fast). If something ever truly needs the API, `@typescript/typescript6` installs
alongside without downgrading the checker.

**Native serial primary, with a fallback.** `serialport` 13 is an
`optionalDependency`, imported lazily inside a try/catch. It is preferred because
it reports USB vendor and product IDs and allows DTR/RTS control, which is
required for ESP32 and AVR reset behaviour. **It does ship a `win32-arm64`
prebuild** (contrary to an early assumption), so Windows on ARM is covered. The
module must stay **external** to the bundle: bundling it makes esbuild emit a
`require` shim that throws `Dynamic require of "stream" is not supported`, and
the only symptom is that serial silently stops working.

**Logging goes to stderr, never the protocol.** The SDK marks `ctx.mcpReq.log`
deprecated as of protocol revision 2026-07-28, directing stdio servers to stderr.
`installStdoutGuard` redirects any stray `console.log`, including from a
dependency, because one stray write corrupts the JSON-RPC stream.

**Client portability rules are enforced in code, not left to review**, because
each fails silently: tool names are capped at 40 characters and restricted to
`[a-z0-9_]` (clients prefix names with a server identifier then truncate at 64);
every result carries a text block alongside structured content (no client
documents whether it reads structured output); result size is capped server-side
(there is no cross-client convention).

---

## 9. Things the real tools taught us

These came from running `arduino-cli` 1.5.1 rather than reading its docs, and
they are the reason fixtures are captured rather than written from memory.

- **`board list --json` with no board is not empty.** It returns the Mac's
  pseudo-ports with no `matching_boards` key. "No board" means "no port carries a
  matching board", not "empty array".
- **Failing subcommands print their JSON error envelope on stderr, not stdout.**
  `compile` is the exception: it keeps its envelope on stdout either way.
- **On a flash overflow, `executable_sections_size` is `null`** — exactly when the
  numbers matter most. The sizes exist only as prose in `compiler_out`, so the
  parser scrapes them as a fallback.
- **A missing header's structured message has no `fatal error:` prefix.** It reads
  `Servo.h: No such file or directory` with `severity: "FATAL"`. The prefix
  appears only in `compiler_err`.
- **A link failure yields `diagnostics: null`**, confirming the regex fallback is
  load-bearing rather than defensive.
- **`board listall --json` unfiltered is 11 MB**, because each board re-embeds its
  platform's whole board list.

---

## 10. Development workflow

```bash
npm run build          # tsup bundle to dist/
npm run typecheck      # tsc --noEmit
npm run lint           # biome check
npm run lint:fix       # biome check --write
npm test               # unit + package, no hardware
npm run test:mcp       # spawns the built server, speaks the protocol
npm run dev            # tsx src/index.ts
node dist/index.js --doctor [--json]
npx @modelcontextprotocol/inspector node dist/index.js
```

Before any pull request:

```bash
npm run lint && npm run typecheck && npm run build && npm test && npm run test:mcp
```

Hardware tests are opt-in:

```bash
set EMBEDDED_MCP_HIL=1
set EMBEDDED_MCP_HIL_PORT=COM3
set EMBEDDED_MCP_HIL_FQBN=arduino:avr:uno
npm run test:hil
```

CI (`.github/workflows/ci.yml`) defines lint, typecheck and build on Ubuntu, and a
release preflight on Ubuntu. Unit and package tests, MCP smoke tests and a
packaged-install test each run on Ubuntu, macOS and Windows, on x64 and ARM64, including
Intel macOS, across Node 22 and 24. Unit and package tests and MCP smoke tests also run
on Node 26. An Arduino integration job runs on x64 Ubuntu, ARM64 Ubuntu, Apple silicon
and Intel macOS, and x64 Windows, and installs the AVR core and compiles Blink. These
workflows have never run yet, so none of this is a result.

---

## 11. House style

**Comments explain why, never what.** If a comment would restate the code, rename
something instead. Reserve comments for constraints a reader cannot infer: a
hardware quirk, a platform difference, a protocol rule, a workaround and the bug
it addresses. Every module gets a short docblock saying what it is for and what
problem it solves.

Enforced settings that will bite you otherwise: `noUncheckedIndexedAccess` means
array access yields `T | undefined`, narrow it rather than asserting; non-null
assertions (`!`) are rejected by Biome; `verbatimModuleSyntax` means type-only
imports need `import type`. Keep files under about 400 lines.

One gotcha in the tool API: **annotate the `summarize` parameter explicitly**
(`summarize: (data: MyData) => ...`). TypeScript infers the generic from every
mention at once, and that one sits in a contravariant position, so leaving it
bare collapses inference to `unknown`.

---

## 12. Subagents

Three agent definitions live in `.claude/agents/` and carry the project's rules,
so they do not have to be restated:

| Agent | Use for |
| --- | --- |
| `embedded-core-dev` | `src/core/` work not tied to one toolchain |
| `embedded-adapter-dev` | `src/adapters/` — a new toolchain adapter |
| `embedded-test-writer` | Tests and fixture capture; does not change behaviour |

Parallel agents worked well here, but only because of one precaution: **the
shared contracts were written first and declared off-limits**, and each agent was
given a strictly non-overlapping file list. Integration files (`server.ts`,
`index.ts`, `src/mcp/`) were kept out of every agent's hands, so a broken
intermediate state in one could not cascade.

Three agents running concurrently produced the serial layer, the Arduino adapter
and the device probe in roughly half an hour of wall time.

---

## 13. What to do next

In the order I would do it:

1. **Set up Windows and run the test suite.** Confirms the port before anything
   new is built. Expect issues in path handling first.
2. **Capture real Windows USB probe fixtures** and fix the parser (§5.1). This is
   the biggest block of unverified code in the project.
3. **Complete the upload path against a real board** (§5.2), including the
   upload-while-monitoring case.
4. **Fix long-path builds** (§5.3).
5. **Build the ESP-IDF adapter.** The hard part is capturing the toolchain
   environment: prefer `idf_tools.py export --format key-value`, which is
   shell-free and cross-platform, over sourcing `export.bat`. Cache it keyed on
   the script's mtime, because it takes seconds. Note that esptool v5 renamed its
   subcommands to hyphenated forms (`write-flash`) while v4 uses underscores, and
   the Arduino ESP32 core bundles v4, so the adapter must probe the version and
   translate.
6. **Build the STM32 adapter** (OpenOCD, STM32CubeProgrammer, nrfutil).
7. **Package and release**: the MCPB bundle for Claude Desktop, npm publish with
   provenance, and a GitHub release workflow.

Keep the total tool count under about thirty. Some clients cap the number of
tools across all servers a user has installed, and drop the excess silently.

---

## 14. Reference

| Document | Contents |
| --- | --- |
| `README.md` | What it is, install, configuration, safety, troubleshooting |
| `docs/clients.md` | Setup for twelve MCP clients, with per-client quirks |
| `docs/decisions.md` | Decision records, with what was verified versus assumed |
| `CONTRIBUTING.md` | Architecture boundaries, adapter authoring, portability rules |
| `test/fixtures/os/README.md` | Fixture provenance: real capture versus hand-written |

### Dependency versions (all stable, no betas)

| Package | Version |
| --- | --- |
| `@modelcontextprotocol/server` + `client` | 2.0.0 |
| `typescript` | 7.0.2 |
| `zod` | 4.5.4 |
| `vitest` | 5.0.0 |
| `serialport` | 13.0.0 (optional) |
| `@biomejs/biome` | 2.5.12 |
| `tsup` | 8.5.1 |
| `@types/node` | 22.x |
| Node engine | >= 22 |

### Environment variables

| Variable | Meaning |
| --- | --- |
| `EMBEDDED_MCP_PROJECT_ROOTS` | Directories the server may build and flash from, `;`-separated on Windows. **Required** for build tools. |
| `EMBEDDED_MCP_LOG_LEVEL` | `silent`, `error`, `warn`, `info`, `debug`, `trace`. Logs go to stderr. |
| `EMBEDDED_MCP_CONFIRM` | `destructive` (default), `always`, `never`. |
| `EMBEDDED_MCP_ALLOW_MASS_ERASE` | `1` to permit whole-chip erase. Off by default. |
| `EMBEDDED_MCP_SERIAL_BACKEND` | `auto`, `native`, `arduino-cli`. |
| `EMBEDDED_MCP_MAX_RESULT_CHARS` | Ceiling on one tool result. Default 40000. |
| `EMBEDDED_MCP_ADAPTERS` | Comma-separated subset, to shrink the tool list. |
| `EMBEDDED_MCP_LOCK_DIR` | Where cross-process port locks live. |
| `ARDUINO_CLI_PATH`, `IDF_PATH`, `ESPTOOL_PATH`, `OPENOCD_PATH`, `STM32_PROGRAMMER_CLI_PATH`, `NRFUTIL_PATH` | Explicit tool locations when discovery fails. |

---

## 15. Session log

What happened, in order, on 2026-09-08.

**Audit and planning.** Seven existing MCP servers were examined. Three planning
agents researched core architecture, toolchain adapters, and delivery and
testing. The plan was approved covering six milestones.

**Scaffolding.** Package configuration, TypeScript 7, tsup, Vitest 5, Biome. The
`~/.npmrc` `os=linux` problem was found here, after `tsc` failed to resolve its
own platform binary; it had also silently installed Linux builds of esbuild,
rollup and the serial bindings.

**Core.** Errors with remediation, stderr logging with a stdout guard, OS
abstraction, the process runner with tree-kill and bounded output, the batch-file
path, the toolchain locator, configuration, diagnostics.

**MCP layer.** The registrar with destructive tiers and the confirmation gate, the
result envelope, the server assembly, the entry point.

**Verification.** The doctor found arduino-cli **with Homebrew removed from PATH**,
validating the design's central bet. Protocol tests were written, including one
driving raw JSON-RPC on the older handshake.

**Client neutrality.** Twelve MCP clients were researched. Three changes followed:
explicit older-era support, tool-name limits enforced in code, and a text block on
every result.

**Parallel agents.** Contracts were written and frozen, then three agents built
the serial layer, the Arduino adapter, and the USB device probe concurrently on
non-overlapping files.

**Integration.** Each agent's work was verified independently rather than accepted.
Four corrections followed: a session-limit case reporting a busy port when the
port was free; compile advertising itself as read-only despite writing a build
directory; shutdown ordering that could orphan a lock; and the doctor now asking
the OS what USB hardware it can see before concluding nothing is connected.

Final state: 18 tools, 335 tests, all gates clean, a real Blink compile working
end to end through the protocol.
