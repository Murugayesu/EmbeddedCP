# Release readiness report, 2026-12-02 (updated 2026-12-03)

This report records the software-only validation on the `v0.1.0` candidate tree after the December 2026 remediation and performance pass. The earlier [2026-12-01 audit](audit-2026-12-01.md) is preserved as the dated historical baseline.

## Scope and hardware posture

- **Software-only validation:** All checks on the current candidate tree ran on Windows (`win32-x64`) with **no physical boards attached**.
- **Historical hardware evidence only:** Physical-board runs documented in [README.md](../README.md) and [boards.md](boards.md) (Windows Arduino UNO R3 and Seeed XIAO RP2040; macOS 1 Nov 2026 Seeed XIAO ESP32-C3 and Arduino UNO R3) are historical pre-remediation runs, not fresh verification of the current candidate.
- **Cross-platform CI is pending:** Commit `68bac41` was pushed to `origin/main` while the repository was private, and CI run `47066620702` completed as **skipped**. The repository became public on 2026-12-03; a fresh public matrix run is required before release.

## Final local source and package gates (current tree)

| Gate | Command | Result |
| --- | --- | --- |
| Diff hygiene | `git diff --check` | Passed (exit 0) |
| Lint & formatting | `npm run lint` | Passed (`Checked 503 files`, 0 errors) |
| Typecheck | `npm run typecheck` | Passed (`tsc --noEmit`, exit 0) |
| Build & notices | `npm run build` | Passed (`dist/index.js` `1.42 MB`, `dist/chunk-RD7DCL5S.js` `1.30 MB`, `dist/stdio-DZB6RQRG.js` `18.48 KB`, `THIRD-PARTY-NOTICES.md` covering 9 packages) |
| Unit & package suite | `npm test` (`--maxWorkers=2`) | Passed (`174 passed \| 1 skipped (175)` files; `5489 passed \| 32 skipped (5521)` tests; `243.74s`) |
| Release preflight | `npm run preflight` | Passed (`1` warning: historical non-noreply commit identity) |
| Release preflight (CI) | `node scripts/preflight-release.mjs --ci` | Passed (`0` warnings) |
| Dependency audit | `npm run audit`; repeated online with `npm_config_offline=false` on 2026-12-03 | Passed with accepted dev-only build-tool exception (`GHSA-mrhx-c7xc-m3w5`, see below) |
| Tarball smoke | `npm run smoke:tarball` | Passed (`11` files, `676,044` bytes packed, `2,976,277` unpacked; isolated install, `--doctor`, `serialport` `win32-x64`, `59` tools over MCP) |
| MCPB bundle | `npm run build:mcpb` | Passed (`1,617,386` bytes, sha256 `ea09f04d278d5689d3aa7a94fabeff3ab93a2b31176a71cd86f90bf72735825b`, all 7 `@serialport/bindings-cpp` prebuild dirs present, `59` tools over MCP, `SHA256SUMS` written) |

## Protocol, integration, and performance gates

- **MCP stdio protocol suite (`npx vitest run --project mcp`):** Passed (`19/19`, 0 skips) on the final source and build on 2026-12-03; includes `stdio-smoke.mcp.ts`, `legacy-era.mcp.ts`, and `all-tools-contract.mcp.ts` (`59` tools).
- **Strict Arduino integration (`EMBEDDED_MCP_INTEGRATION_REQUIRE_TOOLCHAIN=1 npx vitest run --project integration`):** Passed (`3/3`, 0 skips) on the final source on 2026-12-03 with pinned `arduino-cli` 1.5.1 and `arduino:avr` 1.8.8. These are hardware-free compile, diagnostic, and dry-run upload checks.
- **Fixed-threshold performance suites:** Passed (`5/5` in-process cases in `test/performance/suite.perf.ts`, and `0` threshold violations across `--mode dist`, `--mode npm`, and `--mode mcpb` in `scripts/perf/bench.mjs`):
  - **In-process thresholds (`PERF_THRESHOLDS`):** 59-tool registration (`<= 250 ms`), 200,000-record serial+telemetry ingest (`<= 4,000 ms`, `>= 50,000 lines/s`), cursor read latency (`p95 <= 25 ms`), bounded 50,000-record capacity (`<= 150 MiB` RSS growth, `<= 100 MiB` heap growth), capping a 1 MiB payload to 40,000 and 2,000 character envelopes (`p95 <= 50 ms`), 64 concurrent reads (`<= 1,000 ms`), and active shutdown (`<= 2,000 ms`).
  - **End-to-end stdio thresholds (`THRESHOLDS`):** startup (`p50 <= 2,500 ms`, `p95 <= 5,000 ms`), `tools/list` (`59` tools, `p50 <= 150 ms`, `p95 <= 500 ms`), local tool calls (`p50 <= 150 ms`, `p95 <= 500 ms`), `port_list` (`p50 <= 1,000 ms`, `p95 <= 2,500 ms`), `embedded_doctor` (`p50 <= 1,500 ms`, `p95 <= 4,000 ms`), 32-call burst (`<= 2,000 ms`), 500-call sustained (`<= 10,000 ms`), capped call (`<= 500 ms`), active shutdown (`<= 3,000 ms`), and RSS (`<= 300 MiB`, growth `<= 64 MiB`).
  - **Doctor 3 s cache vs. first live check:** Default `embedded_doctor` calls reuse recent port enumeration for up to 3 s and Windows PnP probe data for up to 5 s. The first uncached call still probes the OS; `refresh: true` forces a live scan. The 10-call benchmark warms the doctor once, so its 1.51–2.10 ms p50 measures repeated calls, not the first live check.

| Final measured metric on Windows x64 | Result | Limit |
| --- | --- | --- |
| 59-tool registration | 60.62 ms | 250 ms |
| Synthetic serial + telemetry ingest, 200,000 records | 170,202 lines/s | 50,000 lines/s minimum |
| 64 concurrent reads | 10.21 ms | 1,000 ms |
| 1 MiB result cap | 4.86 ms p95 | 50 ms p95 |
| Cold startup p95, dist / npm / MCPB | 600 / 331 / 591 ms | 5,000 ms |
| `tools/list` p95, dist / npm / MCPB | 66 / 55 / 74 ms | 500 ms |
| Repeated `embedded_doctor` p50, dist / npm / MCPB | 1.51 / 1.73 / 2.10 ms | 1,500 ms |
| Server RSS growth, dist / npm / MCPB | 1.3 / 0.8 / 1.8 MiB | 64 MiB |
| Active-work shutdown, dist / npm / MCPB | 851 / 142 / 244 ms | 3,000 ms |

The throughput and memory workloads use scripted serial data. They do not establish throughput or flash reliability on a physical board.

## Remediation covered by this candidate

The audit fixes cover path and symlink containment in Arduino, ESP-IDF, MicroPython, PlatformIO, Pico and STM32 tools; safer serial session cleanup, port locking and process cancellation; bounded MCP result serialization and complete 59-tool contract checks; packaged dependency and release preflight checks; and Windows test stability and PnP latency. Focused regression tests were added alongside these changes. The [dated audit](audit-2026-12-01.md) records the earlier findings; the gate results above apply to the current candidate.

## Accepted dependency audit limit

- `npm run audit` ([scripts/audit-dependencies.mjs](../scripts/audit-dependencies.mjs)) runs `npm audit --json` across the **full** dependency tree (including `devDependencies`, where bundled runtime packages `@modelcontextprotocol/server@2.4.0` and `zod@4.6.7` live, plus `optionalDependencies` `serialport@^13.0.0`).
- **Accepted dev-only build-tool exception:** [GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5) (`zod <4.6.6`, High, CWE-770) in `node_modules/@anthropic-ai/mcpb/node_modules/zod` (`@anthropic-ai/mcpb@2.1.2` declares `zod@^3.25.67`, with no patched `2.x` release on npm). `@anthropic-ai/mcpb` is a dev-only build CLI (`npm run build:mcpb`) never bundled into `dist/index.js` or shipped in the npm tarball or `.mcpb` archive. Bundled runtime `zod` at root is `4.6.7` (patched). Any other `high` or `critical` advisory anywhere in the tree fails the gate.

## Pending external & release prerequisites

1. **Cross-platform CI:** The repository is now public, but runs `47066620702` and `47067373751` were skipped before that change. Push a new commit and require passing Linux, macOS, Windows, ARM, Node 22/24/26, package, MCPB, and Arduino integration matrix results before release. `gh auth status` remains unauthenticated on this host; the cached Git credential can push and read the GitHub API.
2. **Current hardware claims:** No physical board was attached for this candidate. Keep the Oct/Nov results explicitly historical. Connect and run the hardware-in-the-loop suite on each board that will be claimed as verified for this release; otherwise make no current hardware verification claim.
3. **Publishing setup:** The npm registry returned HTTP 404 for `embedded-mcp` on 2026-12-03 and `npm whoami` returned `ENEEDAUTH`; verify ownership and log in before the first manual publish. GitHub API inspection found no `release` environment or tag ruleset, while `.github/dependabot.yml` still limits update PRs to zero. Complete the bootstrap, configure Trusted Publishing for `Murugayesu/EmbeddedCP` (`release.yml`, environment `release`, allowing `npm publish`), and verify private vulnerability reporting and Dependabot before tagging.
4. **Historical identity warning:** `npm run preflight` reports one historical non-noreply commit identity. That history is already tracked by `origin/main`; review and explicitly accept the warning or plan a coordinated history rewrite. Do not rewrite published history as a routine release step.

Accepted implementation limits: the macOS USB probe propagates cancellation without cross-caller scan coalescing; an in-flight toolchain version check in `embedded_doctor` may finish after cancellation. Both are covered by the bounded shutdown behavior measured above, but should be revisited if production use shows contention.
