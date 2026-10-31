# Setting up embedded-mcp in your client

MCP is an open protocol, so this server works with any client that can launch a
local process. Configuration formats differ, and a few clients have quirks worth
knowing before you debug the wrong thing.

These blocks and quirks come from each client's documentation, researched on
2026-09-08, and the Linux notes were read rather than run. None of them is recorded as
tested on that client, so treat a block as a starting point.

Four conventions apply everywhere:

- **Name the server `embedded-mcp`, with a hyphen.** Some clients split tool
  names on underscores in the server name and will misparse `embedded_mcp`.
- **`EMBEDDED_MCP_PROJECT_ROOTS` is required** before any build or flash tool
  will run. Separate multiple directories with `:` on Linux and macOS, and `;` on
  Windows.
- **`~` means your home folder.** On Linux and macOS, a path such as `~/.cursor/mcp.json`
  is used as written. On Windows it is `%USERPROFILE%\.cursor\mcp.json`.
- **Use absolute paths.** Clients do not start servers from your project folder.

If a client is not listed, look for whichever of `mcpServers`, `servers` or
`context_servers` it uses and follow the closest example below.

## Before the first npm release

`embedded-mcp` is not on npm yet, so `npx` returns a 404. The blocks below show the
`npx` form that will work after the first publish. Until then, build from a clone, and in
every block replace the command and arguments with `node` and the path to `dist/index.js`:

```json
{
  "command": "node",
  "args": ["/path/to/embedded-mcp/dist/index.js"]
}
```

On Windows, double the backslashes in JSON: `"C:\\path\\to\\embedded-mcp\\dist\\index.js"`.
On Linux and macOS, a client started from the desktop may not find a `node` from `nvm`, so
use the full path from `which node`.

## Claude Desktop

`~/Library/Application Support/Claude/claude_desktop_config.json` on macOS,
`%APPDATA%\Claude\claude_desktop_config.json` on Windows. This guide has no confirmed
config path for Linux. If you use a Linux build, check its documentation, or use one of
the other clients here.

```json
{
  "mcpServers": {
    "embedded-mcp": {
      "command": "npx",
      "args": ["-y", "embedded-mcp"],
      "env": {
        "EMBEDDED_MCP_PROJECT_ROOTS": "/Users/you/Projects/firmware"
      }
    }
  }
}
```

Restart the app fully after editing. Server logs land in
`~/Library/Logs/Claude/mcp-server-embedded-mcp.log`, or `%APPDATA%\Claude\logs`
on Windows. Paths in `args` must be absolute. On Windows, if the server fails
with `ENOENT`, add `"APPDATA": "C:\\Users\\you\\AppData\\Roaming\\"` to `env`.

## Claude Code

The same command works on Linux, macOS and Windows.

```bash
claude mcp add embedded-mcp --env EMBEDDED_MCP_PROJECT_ROOTS=/path/to/firmware \
  -- npx -y embedded-mcp
```

The `--` before the command is required. Put the server name *before* `--env`;
if it comes straight after, the CLI reads it as part of the environment pair.

For a project-scoped setup, `.mcp.json` in the repository root:

```json
{
  "mcpServers": {
    "embedded-mcp": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "embedded-mcp"],
      "env": { "EMBEDDED_MCP_PROJECT_ROOTS": "${PWD}" },
      "timeout": 600000
    }
  }
}
```

Raise `timeout` if you build large ESP-IDF projects; the default may be shorter
than a first full build.

## VS Code with GitHub Copilot

`.vscode/mcp.json` for a workspace, or the **MCP: Open User Configuration**
command for a global one, on Linux, macOS and Windows. Note the top-level key is
`servers`, not `mcpServers`.

```json
{
  "servers": {
    "embedded-mcp": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "embedded-mcp"],
      "env": { "EMBEDDED_MCP_PROJECT_ROOTS": "${workspaceFolder}" }
    }
  }
}
```

VS Code skips its confirmation dialog for tools marked read-only, and prompts
for everything else. This server marks its tools accordingly.

## Cursor

`~/.cursor/mcp.json` globally, or `.cursor/mcp.json` per project. The paths are the same
on Linux and macOS.

Cursor is reported to cap the total number of tools across all servers at around
forty, silently dropping the rest. This server has 57, so it can exceed that cap by
itself. Set `EMBEDDED_MCP_ADAPTERS` to the toolchains you use:

```json
{
  "mcpServers": {
    "embedded-mcp": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "embedded-mcp"],
      "env": {
        "EMBEDDED_MCP_PROJECT_ROOTS": "${workspaceFolder}",
        "EMBEDDED_MCP_ADAPTERS": "arduino,espidf"
      }
    }
  }
}
```

| `EMBEDDED_MCP_ADAPTERS` | Tools |
| --- | --- |
| `arduino` | 27 |
| `arduino,espidf` | 34 |
| `arduino,platformio` | 31 |
| `espidf` | 19 |
| `stm32,probe` | 22 |
| `pico,micropython` | 20 |
| `platformio` | 16 |

The count includes the twelve tools that are always on. The cap covers every server you
have installed, so leave room for the others. An unknown id is ignored, and if no id is
valid every adapter is enabled. The valid ids are `arduino`, `espidf`, `stm32`,
`platformio`, `pico`, `micropython`, `probe` and `rpi`.

## OpenAI Codex CLI and the ChatGPT desktop app

Both read the same file: `~/.codex/config.toml`. The path is the same on Linux and macOS.

```toml
[mcp_servers.embedded-mcp]
command = "npx"
args = ["-y", "embedded-mcp"]
startup_timeout_sec = 30

[mcp_servers.embedded-mcp.env]
EMBEDDED_MCP_PROJECT_ROOTS = "/path/to/firmware"
```

Or `codex mcp add embedded-mcp --env EMBEDDED_MCP_PROJECT_ROOTS=/path -- npx -y embedded-mcp`.

Raise `startup_timeout_sec` from its ten-second default, as shown. A cold
`npx -y` has to download the package first and can exceed it. After the first publish, a
global install with `npm i -g embedded-mcp` avoids the download: use
`command = "embedded-mcp"` on Linux and macOS. On Windows that command is a `.cmd` file,
so use `command = "node"` with the path to `dist/index.js` instead.

**ChatGPT on the web cannot use this server.** Web connectors require a remote
HTTPS endpoint, and this is a local process. The desktop app is fine.

## Google Gemini CLI

`~/.gemini/settings.json`, or `.gemini/settings.json` per project. The paths are the same
on Linux and macOS.

```json
{
  "mcpServers": {
    "embedded-mcp": {
      "command": "npx",
      "args": ["-y", "embedded-mcp"],
      "env": { "EMBEDDED_MCP_PROJECT_ROOTS": "/path/to/firmware" },
      "timeout": 600000
    }
  }
}
```

Or `gemini mcp add -e EMBEDDED_MCP_PROJECT_ROOTS=/path embedded-mcp npx -y embedded-mcp`.

Keep the hyphen in the server name here especially: Gemini CLI splits on the
first underscore when resolving tool permissions.

## Google Antigravity

`~/.gemini/config/mcp_config.json` globally, or `.agents/mcp_config.json` in a
workspace. The paths are the same on Linux and macOS. The IDE's MCP Store can edit the
same file through "View raw config".

```json
{
  "mcpServers": {
    "embedded-mcp": {
      "command": "npx",
      "args": ["-y", "embedded-mcp"],
      "env": { "EMBEDDED_MCP_PROJECT_ROOTS": "/path/to/firmware" }
    }
  }
}
```

## Windsurf

`~/.codeium/windsurf/mcp_config.json`. The path is the same on Linux and macOS.

```json
{
  "mcpServers": {
    "embedded-mcp": {
      "command": "npx",
      "args": ["-y", "embedded-mcp"],
      "env": { "EMBEDDED_MCP_PROJECT_ROOTS": "${env:EMBEDDED_MCP_PROJECT_ROOTS}" }
    }
  }
}
```

Windsurf allows a hundred tools in total across all servers. This server's 59 count
toward that.

## Zed

In `settings.json`, under `context_servers`. That is `~/.config/zed/settings.json` on
Linux and macOS, and `%APPDATA%\Zed\settings.json` on Windows.

```json
{
  "context_servers": {
    "embedded-mcp": {
      "command": "npx",
      "args": ["-y", "embedded-mcp"],
      "env": { "EMBEDDED_MCP_PROJECT_ROOTS": "/path/to/firmware" }
    }
  }
}
```

If Zed silently ignores the entry, add `"source": "custom"`. Older builds
required it.

## JetBrains IDEs

Settings, Tools, AI Assistant, Model Context Protocol, on Linux, macOS and Windows. Paste
the same JSON block as Claude Desktop, and use `:` between project folders on Linux.
Requires AI Assistant 2026.1 or newer. In Junie, `/mcp` in the chat opens the same screen.

## Continue

In `config.yaml`, or as a file under `.continue/mcpServers/`. The global file is
`~/.continue/config.yaml` on Linux and macOS. Note this one is a list rather than a map.

```yaml
mcpServers:
  - name: embedded-mcp
    type: stdio
    command: npx
    args: ["-y", "embedded-mcp"]
    env:
      EMBEDDED_MCP_PROJECT_ROOTS: /path/to/firmware
```

MCP tools are only available in Continue's agent mode.

## When it does not work

**Start the server yourself.** This bypasses the client entirely and tells you
whether the problem is the server or the wiring:

```bash
node /path/to/embedded-mcp/dist/index.js --doctor
```

After the first publish, `npx -y embedded-mcp --doctor` does the same.

**`spawn npx ENOENT` on Windows.** Several clients spawn without a shell, and
`npx` is really `npx.cmd`. Running `node` directly avoids it, as in
[Before the first npm release](#before-the-first-npm-release). A global install does not
help, because the global `embedded-mcp` command is a `.cmd` file too. See
[Register the server with a client](platforms/windows.md#5-register-the-server-with-a-client).

After the first publish, you can also go through the shell explicitly:

```json
{ "command": "cmd", "args": ["/c", "npx", "-y", "embedded-mcp"] }
```

**`command not found` or `ENOENT` on Linux or macOS.** Clients started from the desktop
do not read your shell profile, so a `node` from `nvm` is not found. Use the full path
from `which node`.

**The server starts but tools are missing.** Check the tool ceiling: Cursor is reported
to drop tools past roughly forty across all servers, and Windsurf past a hundred. Set
`EMBEDDED_MCP_ADAPTERS` as shown under [Cursor](#cursor), or disable another server.

**Startup times out.** A cold `npx -y` downloads the package first. After the first
publish, install it globally with `npm i -g embedded-mcp` and use `embedded-mcp` as the
command, or `node` with the path to `dist/index.js` on Windows.

**Everything works but builds fail.** `EMBEDDED_MCP_PROJECT_ROOTS` is probably
unset or points somewhere the client cannot read. The doctor reports both.
