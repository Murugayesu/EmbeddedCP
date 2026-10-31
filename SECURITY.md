# Security policy

`embedded-mcp` runs on your own machine, starts local toolchains and writes to
real hardware on behalf of an AI assistant. A bug here can damage a device or
run something you did not ask for, so reports are very welcome.

## Reporting a vulnerability

Please report privately through GitHub: open the **Security** tab of this
repository and choose **Report a vulnerability**. That starts a private advisory
visible only to you and the maintainers.

Please do not open a public issue, pull request or discussion for a suspected
vulnerability.

A useful report says which version you ran (`embedded-mcp --version`), your OS,
what you did, and what happened. A proof of concept helps, and it does not have
to use real hardware. If you have one, `embedded-mcp --doctor --json` output is
useful too, but check it for anything private first.

## What is in scope

- Command injection: a tool argument reaching a shell, or becoming the program
  that gets run or a flag it obeys.
- Escaping the configured project directories.
- Performing a destructive device operation without confirmation, or without the
  server's confirmation gate applying.
- Reaching an operation this server deliberately never exposes: eFuse burning,
  secure boot, flash encryption, STM32 RDP level 2, Nordic APPROTECT, option-byte
  writes, arbitrary shell, or free-form CLI arguments and debugger commands.
- Anything that writes to stdout and corrupts the protocol stream.

## What is not in scope

- Bugs in the toolchains this server drives. Please report those to their
  projects, though a way to reach one through this server is in scope.
- An AI assistant being talked into a task the user then confirms. The
  confirmation gate is the boundary, so a way around that gate is in scope, and
  a confirmed action doing what it said is not.

## Supported versions

Fixes go into the latest release. There are no long-term support branches.
