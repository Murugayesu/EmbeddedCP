## What this changes

<!-- What changed, and why. Link the issue if there is one. -->

## How it was tested

<!--
Say what you ran. If your change touches upload, flash or serial code, name the
board and the OS. If it has not run on real hardware, say so: that is fine, and it
keeps the [R] (read, not run) markers honest.
-->

## Checklist

- [ ] `npm run lint && npm run typecheck && npm run build && npm test && npm run test:mcp` passes
- [ ] New behaviour has tests that do not need hardware or an installed toolchain
- [ ] New fixtures are redacted, and their README says which are real captures
- [ ] Anything new that writes to a device has a destructive tier, `dryRun` and a port lease
- [ ] `CHANGELOG.md` is updated under `[Unreleased]`, if users would notice this change
