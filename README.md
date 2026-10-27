# embedded-mcp

An MCP server for embedded development. It lets an AI assistant discover boards,
build firmware, flash it, and read serial output by driving the command-line
toolchains you already have installed, while your IDE stays open for editing.

Works on **macOS and Windows**, with **any MCP client** — Claude Desktop, Claude
Code, VS Code, Cursor, Codex CLI, the ChatGPT desktop app, Gemini CLI,
Antigravity, Windsurf, Zed, JetBrains and Continue. MCP is an open protocol and
nothing here is specific to one vendor: both the current and the older protocol
handshakes are served, and every result carries a plain-text answer alongside
the structured one, so clients that read only text still work.

> **Status: early but usable for Arduino.** Discovery, diagnostics, serial
> sessions, port coordination and the Arduino toolchain work and are tested.
> ESP-IDF and STM32 are not built yet. See [Roadmap](#roadmap).

## Why

Existing MCP servers for embedded work cover one toolchain, run on one operating
system, and mostly have no tests around the parts that touch hardware. This one
is built the other way round: a shared core with a real test suite, and
toolchain adapters plugged into it.

Three problems it takes seriously:

- **Your PATH is not the server's PATH.** Desktop MCP hosts launch servers from
  the GUI session, which never sources a shell profile. A Homebrew or ESP-IDF
  path exported in `.zshrc` is invisible. So discovery searches known install
  locations directly, and reports every place it looked when it fails.
- **Flashing and monitoring fight over the same port.** An upload while a serial
  monitor is open fails, confusingly. The port coordinator suspends the monitor,
  flashes, and resumes it.
- **Some operations cannot be undone.** Erasing a chip or writing option bytes is
  gated behind an explicit confirmation, and every write supports a dry run that
  shows the exact command first.

## Install

Requires **Node.js 22 or newer**.

```bash
npx -y embedded-mcp --doctor
```

That prints what it can find on your machine and exits. Then register it with
your client — [docs/clients.md](docs/clients.md) has a copy-paste block for each
one.

| Client | Config | Notes |
| --- | --- | --- |
| Claude Desktop | `claude_desktop_config.json` | `mcpServers` |
| Claude Code | `claude mcp add` or `.mcp.json` | `--` before the command is required |
| VS Code (Copilot) | `.vscode/mcp.json` | top-level key is `servers` |
| Cursor | `~/.cursor/mcp.json` | caps total tools around forty |
| Codex CLI, ChatGPT desktop | `~/.codex/config.toml` | raise `startup_timeout_sec` |
| Gemini CLI | `~/.gemini/settings.json` | keep the hyphen in the server name |
| Antigravity | `~/.gemini/config/mcp_config.json` | |
| Windsurf | `~/.codeium/windsurf/mcp_config.json` | |
| Zed | `context_servers` in settings | may need `"source": "custom"` |
| JetBrains, Continue | in-app settings | JetBrains needs AI Assistant 2026.1+ |

ChatGPT on the **web** cannot use this or any local MCP server; its connectors
require a remote HTTPS endpoint. The ChatGPT desktop app is fine.

For a faster and more reliable startup than `npx`, install it once:

```bash
npm i -g embedded-mcp
```

then use `embedded-mcp` as the command. On Windows, if a client reports
`spawn npx ENOENT`, use `"command": "cmd", "args": ["/c", "npx", "-y", "embedded-mcp"]`.

You also need at least one toolchain. The server does not install these for you:

| Toolchain | macOS | Windows |
| --- | --- | --- |
| Arduino | `brew install arduino-cli` | `winget install ArduinoSA.CLI` |
| ESP-IDF | [Espressif installer](https://docs.espressif.com/projects/esp-idf/en/stable/esp32/get-started/) | [Espressif installer](https://docs.espressif.com/projects/esp-idf/en/stable/esp32/get-started/) |
| STM32 | `brew install open-ocd` plus STM32CubeProgrammer | xPack OpenOCD plus STM32CubeProgrammer |

Installing the Arduino IDE 2.x is enough on its own for the Arduino toolchain:
the server finds the `arduino-cli` bundled inside it.

## Configuration

Everything is optional except the project roots, which are required before any
build or flash tool will run.

| Variable | Meaning |
| --- | --- |
| `EMBEDDED_MCP_PROJECT_ROOTS` | Directories the server may build and flash from, separated by `:` (`;` on Windows). Required for build tools. |
| `EMBEDDED_MCP_LOG_LEVEL` | `silent`, `error`, `warn`, `info`, `debug`, `trace`. Logs go to stderr. |
| `EMBEDDED_MCP_CONFIRM` | `destructive` (default), `always`, or `never`. |
| `EMBEDDED_MCP_ALLOW_MASS_ERASE` | Set to `1` to permit whole-chip erase. Off by default. |
| `EMBEDDED_MCP_SERIAL_BACKEND` | `auto`, `native`, or `arduino-cli`. |
| `EMBEDDED_MCP_MAX_RESULT_CHARS` | Ceiling on a single tool result. Default 40000. |
| `ARDUINO_CLI_PATH`, `IDF_PATH`, `ESPTOOL_PATH`, `OPENOCD_PATH`, `STM32_PROGRAMMER_CLI_PATH`, `NRFUTIL_PATH` | Explicit tool locations, when discovery cannot find them. |

Command-line flags: `--allowed-root <dir>` (repeatable), `--tool-path <id>=<path>`,
`--config <file>`, `--log-level <level>`, `--doctor [--json]`, `--version`, `--help`.

## Safety

Tools are classified, and the classification is published in the MCP annotations
so a client can warn before running one.

| Class | Examples | Behaviour |
| --- | --- | --- |
| Read-only | `embedded_doctor`, `port_list` | Run freely. |
| Local writes | installing a core or library | Need `confirm: true`. |
| Device writes | upload, flash | Support `dryRun: true`. Require an explicit port unless exactly one candidate matches. |
| Destructive | erase, mass erase, recover, option bytes | Need `confirm: true` as well as a dry run. |

Some operations are never exposed at all: burning eFuses, enabling secure boot or
flash encryption, STM32 readout protection level 2, permanent Nordic access-port
protection, and arbitrary shell or free-form debugger commands.

Two invariants hold throughout. Subprocesses are always started with an argument
array, never a shell string, so a filename containing a space or a semicolon is
data rather than syntax. And the executable is always a path produced by
discovery or by your own configuration, never by a tool argument.

## Troubleshooting

Run the doctor first. It reports every location it searched, not just the result.

```bash
npx -y embedded-mcp --doctor
```

A few recurring causes:

- **macOS blocks Desktop, Documents and Downloads.** If a project directory
  reports "permission denied", grant your MCP host access under System Settings,
  Privacy and Security, Files and Folders, or move the project elsewhere.
- **Windows shows the board but no COM port.** That is a missing USB-to-serial
  driver: CH340, CP210x and FTDI each need their own.
- **A charge-only USB cable carries no data.** A board that never appears on any
  port is often just the cable.
- **npm installed the wrong platform binaries.** If the serial backend will not
  load, check for an `os=` or `cpu=` line in `~/.npmrc`; it forces every package
  with platform-specific binaries to resolve for the wrong system.

## Roadmap

| Stage | Scope | State |
| --- | --- | --- |
| Core | process runner, discovery, config, diagnostics, MCP layer | done |
| Serial | buffered sessions, port coordinator, cross-process locks | done |
| Device diagnosis | USB probing, driver detection on Windows and macOS | done |
| Arduino | detect, compile, upload, libraries and cores via `arduino-cli` | done, upload not yet hardware-tested |
| ESP-IDF | build and flash via `idf.py` and `esptool` | next |
| STM32 and ARM | OpenOCD, STM32CubeProgrammer, nrfutil | planned |

Eighteen tools are registered today: diagnostics and port listing, five serial
tools, and eleven Arduino tools. Everything except upload has been exercised
against the real toolchain; upload is covered by tests and a dry run, and is
waiting on a board.

## Porting and continuing development

[HANDOFF.md](HANDOFF.md) is the full picture: current state, what is verified
versus assumed, Windows setup, what needs a real Windows machine, the
architecture, and what to build next.

## Development

```bash
npm ci
npm run build
npm test              # unit tests, no hardware needed
npm run test:mcp      # spawns the built server and speaks MCP to it
npm run typecheck
npm run lint
```

Hardware-in-the-loop tests are opt-in:

```bash
EMBEDDED_MCP_HIL=1 EMBEDDED_MCP_HIL_PORT=/dev/cu.usbserial-0001 \
  EMBEDDED_MCP_HIL_FQBN=arduino:avr:uno npm run test:hil
```

## License

MIT
