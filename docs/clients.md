# Setting up embedded-mcp in your client

MCP is an open protocol, so this server works with any client that can launch a
local process. Configuration formats differ, and a few clients have quirks worth
knowing before you debug the wrong thing.

Two conventions apply everywhere:

- **Name the server `embedded-mcp`, with a hyphen.** Some clients split tool
  names on underscores in the server name and will misparse `embedded_mcp`.
- **`EMBEDDED_MCP_PROJECT_ROOTS` is required** before any build or flash tool
  will run. Separate multiple directories with `:` on macOS, `;` on Windows.

If a client is not listed, look for whichever of `mcpServers`, `servers` or
`context_servers` it uses and follow the closest example below.

## Claude Desktop

`~/Library/Application Support/Claude/claude_desktop_config.json` on macOS,
`%APPDATA%\Claude\claude_desktop_config.json` on Windows.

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
command for a global one. Note the top-level key is `servers`, not `mcpServers`.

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

`~/.cursor/mcp.json` globally, or `.cursor/mcp.json` per project.

```json
{
  "mcpServers": {
    "embedded-mcp": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "embedded-mcp"],
      "env": { "EMBEDDED_MCP_PROJECT_ROOTS": "${workspaceFolder}" }
    }
  }
}
```

Cursor is reported to cap the total number of tools across all servers at around
forty, silently dropping the rest. If tools go missing, disable a server you are
not using.

## OpenAI Codex CLI and the ChatGPT desktop app

Both read the same file: `~/.codex/config.toml`.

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
`npx -y` has to download the package first and can exceed it; installing
globally with `npm i -g embedded-mcp` and using `command = "embedded-mcp"`
avoids the problem entirely.

**ChatGPT on the web cannot use this server.** Web connectors require a remote
HTTPS endpoint, and this is a local process. The desktop app is fine.

## Google Gemini CLI

`~/.gemini/settings.json`, or `.gemini/settings.json` per project.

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
workspace. The IDE's MCP Store can edit the same file through "View raw config".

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

`~/.codeium/windsurf/mcp_config.json`.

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

Windsurf allows a hundred tools in total across all servers.

## Zed

In `settings.json`, under `context_servers`.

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

Settings, Tools, AI Assistant, Model Context Protocol. Paste the same JSON block
as Claude Desktop. Requires AI Assistant 2026.1 or newer. In Junie, `/mcp` in
the chat opens the same screen.

## Continue

In `config.yaml`, or as a file under `.continue/mcpServers/`. Note this one is a
list rather than a map.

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
npx -y embedded-mcp --doctor
```

**`spawn npx ENOENT` on Windows.** Several clients spawn without a shell, and
`npx` is really `npx.cmd`. Use the shell explicitly:

```json
{ "command": "cmd", "args": ["/c", "npx", "-y", "embedded-mcp"] }
```

Installing globally and pointing at the binary avoids this too.

**The server starts but no tools appear.** Check the tool ceiling: Cursor drops
tools past roughly forty across all servers, Windsurf past a hundred. Disable
another server and try again.

**Startup times out.** A cold `npx -y` downloads the package first. Install it
globally with `npm i -g embedded-mcp` and use `embedded-mcp` as the command.

**Everything works but builds fail.** `EMBEDDED_MCP_PROJECT_ROOTS` is probably
unset or points somewhere the client cannot read. The doctor reports both.
