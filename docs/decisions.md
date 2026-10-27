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
inherited value to "detect the host" and is correct on macOS, Windows and Linux
CI alike. A platform must never be hardcoded there. The doctor's serial-backend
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
| Stay well under thirty tools | Windsurf caps at 100 tools across all servers, Cursor reportedly around 40. This server is one of several a user has installed. | A roadmap constraint on adapter design |
| Start in under ten seconds | Codex CLI's startup timeout defaults to 10s, and a cold `npx -y` download can exceed it. | Documented; global install recommended |

Two client behaviours are worth knowing but cannot be relied on. VS Code is the
only client verified to change its confirmation behaviour based on annotations,
and it keys on `readOnlyHint` rather than `destructiveHint`. No client is
verified to prompt because of `destructiveHint`. The annotations are set anyway
because they are correct and cheap, but **the confirmation gate is enforced in
this server**, never delegated to a client.
