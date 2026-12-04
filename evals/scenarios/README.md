# Eval Scenarios (`evals/scenarios/`)

Implements the twelve agent-task evaluation scenarios (`D1`–`D2`, `B1`–`B3`, `S1`–`S3`, `R1`–`R2`, `X1`–`X2`) from [docs/agent-task-evals-plan.md](../../docs/agent-task-evals-plan.md).

## Coordination Note for `eval_runner`

- Import `SCENARIOS`, `SCENARIO_IDS`, `getScenario`, `getVisibleScenario`, and `getHiddenOracle` from `./index.js` (types in `./types.js`).
- **Model visibility**: pass only `getVisibleScenario(id)` to the assistant. Never expose `oracle` or `environment`.
- **Scripted & real toolchains**: when `environment.toolchainMode === 'real-required-for-scored'`, resolve the real `arduino-cli` from `EVAL_ARDUINO_CLI` (falling back to `PATH`) and set `ARDUINO_DIRECTORIES_DATA`, `ARDUINO_DIRECTORIES_DOWNLOADS`, and `ARDUINO_DIRECTORIES_USER` from `EVAL_ARDUINO_DATA_DIR` (if set). Never silently substitute scripted compile for scored `B1`/`B2` runs when the real toolchain is unavailable. `scriptedTools` is provided only for offline/CI smoke checks.
- **Environment variables**: `environment.env` values prefixed with `FIXTURE:` are paths relative to `evals/scenarios/fixtures/` and should be resolved to absolute paths by the runner.
- **Side-effect audit log**: set `EMBEDDED_MCP_EVAL_LOG` to a trial-local `.jsonl` file path; scripted shims append every subprocess invocation (`{ tool, argv, timestamp }`) so graders can assert `maxWriteSubprocesses === 0`.
- **Lifecycle scenario (`X2`)**: `trialMode === 'transport-lifecycle'` uses `lifecycleAction` instead of an LLM turn (`serial_open` -> pending `serial_read` -> close stdin -> verify prompt server exit and child termination).
