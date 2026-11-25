# Contributing

Thanks for looking. This document covers how the project is put together and
what a change needs to satisfy before it can land.

## Getting set up

Requires Node 22 or newer.

```bash
npm ci
npm run build
npm test
```

If `npm ci` installs binaries for the wrong platform, check your `~/.npmrc` for
an `os=` or `cpu=` line. Those force every package with platform-specific
binaries to resolve for the wrong system, and the symptom is confusing: esbuild,
rollup, the TypeScript compiler and the serial bindings all fail to load at once.

## The shape of the codebase

```
src/mcp/        the tool registrar and result types
src/core/       process, discovery, serial, ports, boards, firmware, config, errors, OS
src/adapters/   one directory per toolchain family
src/tools/      MCP tools that belong to no single toolchain
```

Two boundaries matter, and reviews will enforce them.

**Only `src/mcp/`, `src/server.ts` and `src/index.ts` import the SDK.** Adapters
register through our own `ToolRegistrar` and receive our own `ToolContext`. This is
what keeps an SDK upgrade to four files.

**Every subprocess goes through `ProcessRunner`.** It never uses a shell, and its
executable parameter is a branded type that only the toolchain locator or
explicit user configuration can produce. A tool argument can therefore never
become the thing that gets executed. If you find yourself wanting to bypass it,
that is the thing to discuss in the issue first.

## Rules every change keeps

On top of those two boundaries, reviews hold every change to these:

- **Anything that writes to a device** has a destructive tier, supports `dryRun`, and
  takes a port lease, so an open serial monitor is suspended and resumed around it.
- **Some operations are never exposed**, whoever asks: eFuses, secure boot, flash
  encryption, STM32 RDP level 2, Nordic APPROTECT, option-byte writes, an arbitrary
  shell, and free-form CLI arguments or debugger commands. `SECURITY.md` treats a way
  to reach one as a vulnerability.
- **`[R]` means "read, not run":** the behaviour came from documentation or source and
  has not been executed. Keep the marker until it has been seen for real, say which
  machine saw it, and never describe `[R]` behaviour as tested.
- **Fixtures never contain** a contributor's name, an e-mail address, a home path or a
  serial number. Library and board maintainer names from the public package indexes may
  stay. The Fixtures section below has the rest.

`docs/development/handoff.md` records the current state, what was verified and what is
next, with dates; `docs/decisions.md` holds the decision records.

## Writing a toolchain adapter

Implement `ToolchainAdapter` from `src/adapters/types.ts` in a new directory
under `src/adapters/`. In practice that means five pieces.

**Discovery.** Add a `ToolSpec` with the locations the tool actually installs
itself on Windows, macOS and Linux. Searching `PATH` is not enough: desktop MCP
hosts launch servers from the GUI session, which never sources a shell profile,
so a Homebrew or ESP-IDF path from a `.zshrc` is invisible. A candidate is
accepted only once its version probe exits cleanly, because a broken shim fails
later and further from the cause than a missing binary.

**Argument building.** One function per subcommand, returning an argv array.
Prefer a machine-readable output flag over parsing human text.

**Parsing.** Turn tool output into the `Diagnostic` type so the model gets a file
and a line rather than a wall of text. Write the parser against a recorded
fixture, never against memory of what the tool prints.

**Classification.** Give every tool a `destructive` tier. Anything that writes to
a device is at least `normal`; anything that erases or unlocks is `high`. The
gate is enforced by this server, not delegated to the client, because no client
is verified to act on the `destructiveHint` annotation.

**Tests.** Use `FakeProcessRunner` and fixtures. A contributor without an ESP32
on their desk must still be able to run and extend your tests.

Then connect it, so users can reach it:

1. Add your id to `ADAPTER_IDS` in `src/core/config/schema.ts`. If the adapter
   brings a new executable, add a `toolPaths` entry there and its environment
   override in `src/core/config/load.ts`.
2. Add the adapter to `ALL` in `src/adapters/registry.ts`.
3. Add the id to the `adapters` description in `packaging/mcpb/manifest.json`. A
   packaging test fails until you do, because that text is the only list desktop
   users see.
4. Add a line to `CHANGELOG.md` under `[Unreleased]`.

Keep an eye on the total. Some clients cap the tools across every server a user
has installed and drop the excess silently, so aim for fewer, broader tools.

## Adding a board

Most boards need no code, because the toolchain already knows them. Arduino boards
are addressed by FQBN, and everything else about them is read from `arduino-cli
board details`, so a new core works as soon as it is installed. ESP-IDF targets
come from the installed IDF in the same way.

`board_find` reads the catalog in `src/core/boards/catalog-*.ts`.
[Adding a board](docs/boards.md#adding-a-board) says how to extend it.

USB IDs live in `src/core/boards/usb/`, one file per vendor group, and
`src/core/serial/usb-ids.ts` looks them up. A row maps a USB vendor and product ID
to what a person would recognise, and it is how the server turns a bare `COM7` into
"CP2102, probably an ESP32 board", or works out that a driver is missing. To add a
USB ID:

1. Get its IDs from `node dist/index.js --doctor --json` with the board plugged in.
2. Add a `[vid, pid, info]` row to the matching file, giving `chip` and `vendor`,
   plus `commonBoards` if the same bridge appears on several boards.
3. Add `drivers` for each platform where the OS does not bind the device by
   itself.
4. Set `serialPort: false` for an endpoint that never exposes a serial port, such
   as a debug probe or a DFU bootloader. Its absence from the port list is then
   reported as correct behaviour rather than a fault.
5. Cover it in `test/unit/core/serial/usb-ids.test.ts`.

UF2 boards also need their family ID in `src/adapters/pico/families.ts`, if it is
not there already.

In your pull request, say whether you tried it on the real board. If the IDs came
from a datasheet, mark them `[R]`, which means read but not run.

## Fixtures

Recorded CLI output lives under `test/fixtures/<tool>/<version>/<os>/`. Record from
the real tool where you can, and redact `$HOME`, usernames, e-mail addresses,
serial numbers and MAC addresses. Note the exact command and tool version
alongside each fixture.
Where the tool is not installed on your machine, take the sample from its
official documentation and say so in a README in that directory, so a later
reader knows which fixtures have been seen in the wild.

Fixtures stay byte-exact. `.gitattributes` marks them `-text`, because Windows
captures hold real CRLF line endings and the parsers are tested on exactly that.
Everything else in the repository is LF on every OS.

## Tests

| Command | What it covers |
| --- | --- |
| `npm test` | Unit and packaging, after `npm run build`. No hardware, no toolchain. |
| `npm run test:mcp` | Spawns the built server and speaks the protocol to it. |
| `npm run smoke:tarball` | Packs the package, installs it into an empty directory and runs it. |
| `npm run test:integration` | Real toolchain builds. Skips what is not installed. |
| `npm run test:hil` | Hardware in the loop. Opt-in, see below. |

A test name should state the guarantee. Not `it('works')` but
`it('kills the whole process tree on timeout, not just the direct child')`.

The behaviour of each OS is tested from any host by injecting an `OsInfo` for
`win32`, `darwin` or `linux`, with `path.win32` or `path.posix` to match. Please
do not skip a test by host OS when it could be written this way instead.

Hardware tests are opt-in and need a board attached. They write to it, so name
the port of a board whose firmware you are happy to lose, and unplug any others:

```bash
EMBEDDED_MCP_HIL=1 EMBEDDED_MCP_HIL_PORT=<port> \
  EMBEDDED_MCP_HIL_FQBN=arduino:avr:uno npm run test:hil
```

`<port>` looks like `COM7` on Windows, `/dev/cu.usbserial-0001` on macOS and
`/dev/ttyUSB0` on Linux.

That command runs every suite in `test/hil/` that accepts the board. Name a file
to run one suite:

```bash
EMBEDDED_MCP_HIL=1 EMBEDDED_MCP_HIL_PORT=<port> \
  EMBEDDED_MCP_HIL_FQBN=esp32:esp32:XIAO_ESP32C3 npm run test:hil -- test/hil/xiao-c3.hil.ts
```

| Suite | Board | What it writes |
| --- | --- | --- |
| `arduino-serial-echo.hil.ts` | An `arduino:avr` FQBN, or `esp32:esp32:XIAO_ESP32C3` | Uploads a sketch. |
| `xiao-c3.hil.ts` | `esp32:esp32:XIAO_ESP32C3` | Flashes raw images and sketches. |
| `xiao-c3-adapters.hil.ts` | `esp32:esp32:XIAO_ESP32C3` | Erases the whole chip, then restores a sketch. |
| `uno-r3.hil.ts` | `arduino:avr:uno` | Uploads sketches, and installs the Servo library for your user. |
| `telemetry.hil.ts` | `esp32:esp32:XIAO_ESP32C3` or `arduino:avr:uno` | Uploads `AnalogTelemetry`, to each board named. Recordings and exports stay in a temporary folder. |

Each campaign suite skips unless `EMBEDDED_MCP_HIL_FQBN` names its board. Before its
first step every suite then checks the port, and stops if the board is wrong:

- The USB id has to match the FQBN. A generic bridge (WCH, Silicon Labs, FTDI) also needs
  arduino-cli to name an AVR board on that port, which most clones will not pass.
- The XIAO suites also ask esptool for the chip, because every native-USB ESP32-C3, S3, C6
  and H2 reports the same USB id. They stop if esptool is missing, and the query resets the
  board once.

Steps skip, with the reason, when something optional is missing:

| Variable | What it enables |
| --- | --- |
| `EMBEDDED_MCP_HIL_PORT2`, `EMBEDDED_MCP_HIL_FQBN2` | The two-board steps of `uno-r3.hil.ts` and `telemetry.hil.ts`. The second board gets one sketch upload, and has to be a XIAO ESP32-C3 or an UNO. A XIAO must already be running Arduino firmware, not MicroPython. `telemetry.hil.ts` uses them too. |
| `EMBEDDED_MCP_HIL_MPY_FIRMWARE` | The MicroPython steps. Point it at a `.bin` for the board. |
| `EMBEDDED_MCP_HIL_BOOT_APP0` | Overrides where `boot_app0.bin` is found. Normally it comes from the installed esp32 core. |

The PlatformIO, MicroPython and probe-rs steps skip when `pio`, `mpremote` or `probe-rs`
is missing. The `campaign-*.ts` scripts beside the suites are exploratory and are not run
by CI.

## Style

Comments explain **why**, never what. If a comment would restate the code,
rename something instead. Reserve them for constraints a reader cannot infer:
a hardware quirk, a platform difference, a protocol rule, a workaround and the
bug it addresses. Every module gets a short docblock saying what it is for and
what problem it solves.

Formatting and linting are Biome's job, not yours or a reviewer's:

```bash
npm run lint:fix
```

Some settings are deliberate and enforced. `noUncheckedIndexedAccess` means
array access yields `T | undefined`; narrow it rather than asserting. Non-null
assertions are rejected outright. `verbatimModuleSyntax` means type-only imports
need `import type`.

## Portability rules

These exist because breaking them fails silently in some clients rather than
loudly in all of them.

- Tool names use `[a-z0-9_]` only, at most 40 characters. Clients prefix names
  with a server identifier and truncate the result.
- Never put `anyOf`, `oneOf` or `allOf` at the root of an input schema.
- Always emit a text block, even alongside structured content. No client
  documents whether it reads structured output.
- Keep results under the configured character cap. There is no cross-client
  convention, so the server budgets its own output.

## Before opening a pull request

```bash
npm run lint && npm run typecheck && npm run build && npm test && npm run test:mcp
```

CI is configured to run lint and typecheck on Linux, and the tests on Windows, macOS
and Linux, on both x64 and ARM64. No workflow has run yet. If your change touches
upload, flash or serial code, please run the hardware tests too and say in the pull
request which board you used.

## Security

Please do not report a vulnerability in a public issue. [SECURITY.md](SECURITY.md)
explains how to report one privately, and what is in scope.

## Releasing

Maintainers: see [.github/RELEASING.md](.github/RELEASING.md).
