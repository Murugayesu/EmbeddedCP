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
src/mcp/        the only code that imports the MCP SDK
src/core/       process, discovery, serial, ports, config, errors, OS
src/adapters/   one directory per toolchain family
src/tools/      MCP tools that belong to no single toolchain
```

Two boundaries matter, and reviews will enforce them.

**Nothing outside `src/mcp/` imports the SDK.** Adapters register through our own
`ToolRegistrar` and receive our own `ToolContext`. This is what keeps an SDK
upgrade to four files.

**Every subprocess goes through `ProcessRunner`.** It never uses a shell, and its
executable parameter is a branded type that only the toolchain locator or
explicit user configuration can produce. A tool argument can therefore never
become the thing that gets executed. If you find yourself wanting to bypass it,
that is the thing to discuss in the issue first.

## Writing a toolchain adapter

Implement `ToolchainAdapter` from `src/adapters/types.ts` in a new directory
under `src/adapters/`. In practice that means five pieces.

**Discovery.** Add a `ToolSpec` with the locations the tool actually installs
itself on macOS and Windows. Searching `PATH` is not enough: desktop MCP hosts
launch servers from the GUI session, which never sources a shell profile, so a
Homebrew or ESP-IDF path from a `.zshrc` is invisible. A candidate is accepted
only once its version probe exits cleanly, because a broken shim fails later and
further from the cause than a missing binary.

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

## Fixtures

Recorded CLI output lives under `fixtures/<tool>/<version>/<os>/`. Record from
the real tool where you can, and redact `$HOME`, usernames, serial numbers and
MAC addresses. Note the exact command and tool version alongside each fixture.
Where the tool is not installed on your machine, take the sample from its
official documentation and say so in a README in that directory, so a later
reader knows which fixtures have been seen in the wild.

## Tests

| Command | What it covers |
| --- | --- |
| `npm test` | Unit and packaging. No hardware, no toolchain. |
| `npm run test:mcp` | Spawns the built server and speaks the protocol to it. |
| `npm run test:hil` | Hardware in the loop. Opt-in, see below. |

A test name should state the guarantee. Not `it('works')` but
`it('kills the whole process tree on timeout, not just the direct child')`.

Windows behaviour is tested from any host by injecting an `OsInfo` for `win32`
and using `path.win32`. Please do not skip a test off-Windows when it could be
written this way instead.

Hardware tests are opt-in and need a board attached:

```bash
EMBEDDED_MCP_HIL=1 EMBEDDED_MCP_HIL_PORT=/dev/cu.usbserial-0001 \
  EMBEDDED_MCP_HIL_FQBN=arduino:avr:uno npm run test:hil
```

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

CI runs the same on macOS, Windows and Linux. If your change touches upload,
flash or serial code, please run the hardware tests too and say in the pull
request which board you used.

## Security

Please report vulnerabilities privately through GitHub Security Advisories
rather than a public issue. In scope: command injection, escaping the configured
project directories, performing a destructive device operation without
confirmation, and anything that writes to stdout and corrupts the protocol
stream.
