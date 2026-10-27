# arduino-cli 1.5.1 on Windows 11

Recorded for the upload hardening of the Arduino adapter: the stale-build
guard, the upload envelope parser and the avrdude failure classifier.

- arduino-cli `1.5.1` (commit `01f3d4f2b`, 2026-06-05), `C:\Program Files\Arduino CLI\arduino-cli.exe`
- `arduino:avr` 1.8.6 (avrdude 6.3.0-arduino17)
- Windows 11 Pro 22621
- Redacted: the Windows user name is `<USER>`, the temporary sketch folder is
  `...\Temp\claude\sketches`, serial numbers are `<SERIAL>`.

Every recorded file is the CLI's own output, byte for byte apart from the
redactions. Files with `.synthetic` in the name were **not** seen in the wild;
see the second table.

## Recorded from the real tool

All commands end with `--json --no-color -- <sketch>`. `COM250` does not exist
on the capture machine, which is what lets an upload fail without a board.

| File | Command | Exit | Stream |
| --- | --- | --- | --- |
| `upload-port-gone.stderr.json` | `upload --fqbn arduino:avr:uno --port COM22` with the UNO R3 unplugged mid-session. Captured by the user through the MCP server, verbatim. | 1 | stderr |
| `upload-port-busy-ide-monitor.stderr.json` | `upload --fqbn arduino:avr:uno --port COM22` through the MCP server while the Arduino IDE 2.3.10 Serial Monitor had COM22 open (processes `serial-monitor.exe` 0.15.0, the IDE's `arduino-cli.exe daemon` and `serial-discovery.exe`). Captured by the user, verbatim. Failed in about 1.7 s; it did not hang. | 1 | stderr |
| `tasklist-serial-monitor-absent.stdout.txt` | `%SystemRoot%\System32\tasklist.exe /FI "IMAGENAME eq serial-monitor.exe" /FO CSV /NH` with the IDE closed. Note that "no match" is an `INFO:` line on stdout with exit code 0, not an empty output. | 0 | stdout |
| `upload-nonexistent-port.stderr.json` | `upload --fqbn arduino:avr:uno --port COM250` on a sketch that had been built | 1 | stderr |
| `upload-not-compiled.stderr.json` | `upload --fqbn arduino:avr:uno --port COM250` on a sketch that was never built | 1 | stderr |
| `compile-upload-nonexistent-port.stderr.json` | `compile --fqbn arduino:avr:uno --upload --port COM250` on a sketch that builds. stdout was empty: the compile result, `builder_result` included, is lost once the upload half fails. | 1 | stderr |
| `compile-undeclared-identifier.json` | `compile --fqbn arduino:avr:uno` after editing a built sketch to use an undeclared `lastTempRaw` | 1 | stdout |
| `compile-show-properties.json` | `compile --fqbn arduino:avr:uno --show-properties` on a sketch never built. Compiles nothing; `builder_result.build_path` is the default build directory. | 0 | stdout |
| `build-options.json` | `build.options.json` from that build directory after a successful compile | - | file |

## What these recordings established

Reproduced on this machine, in this order, against one sketch:

1. `compile` succeeds and writes `StaleDemo.ino.hex` at 17:04:45.
2. The sketch is edited to reference an undeclared identifier. `compile` fails
   (`compile-undeclared-identifier.json`) and leaves `StaleDemo.ino.hex` in the
   build directory untouched, still dated 17:04:45. It does rewrite
   `build.options.json`, `includes.cache` and `libraries.cache`.
3. `upload` then finds the old `.hex` and goes on to open the port
   (`upload-nonexistent-port.stderr.json`). With a board attached, that flashes
   the previous build. The same `upload` on a sketch that was never built stops
   with `Compiled sketch not found` instead (`upload-not-compiled.stderr.json`).

Also observed:

- A successful compile, even with nothing to rebuild, relinks the `.hex`. So
  after any successful compile the `.hex` is newer than `build.options.json`. A
  `build.options.json` newer than the `.hex` means a compile ran after the
  binaries were made and did not replace them.
- `compile --show-properties` does not modify an existing build directory.
- The default build directory is
  `%LOCALAPPDATA%\arduino\sketches\<hash of the sketch path>` and is shared by
  every FQBN: compiling for `arduino:avr:nano` overwrote the UNO binaries in
  the same directory, and `build.options.json` recorded `"fqbn": "arduino:avr:nano"`.

## Synthetic, from documentation and source (`[R]`)

| File | Basis |
| --- | --- |
| `upload-ok.synthetic.json` | Shape of `uploadResult` in arduino-cli `internal/cli/upload/upload.go` at v1.5.1 (`stdout`, `stderr`, `updated_upload_port`), with the port fields of `internal/cli/feedback/result/rpc.go`. The user's real upload output ended in `"hardware_id": "..." } }`, which matches. avrdude runs with `-q -q`, so both streams are usually empty on success. |
| `tasklist-csv-ide-monitor.synthetic.csv` | What `tasklist.exe /FO CSV /NH` prints with the IDE's Serial Monitor open. The first three rows are real output from this machine, and show the quoting, CRLF line ends and the locale-grouped memory column (`"3,87,800 K"`) a parser must survive. The `serial-monitor.exe` and `arduino-cli.exe` rows are written in the same format, because the IDE was closed when tasklist was recorded (0.7 s, 493 rows). |
| `upload-not-in-sync.synthetic.stderr.json` | avrdude 6.3's `stk500_recv(): programmer is not responding` and `stk500_getsync() attempt N of 10: not in sync: resp=0x00`, as printed when the bootloader does not answer. |
| `upload-verify-mismatch.synthetic.stderr.json` | avrdude 6.3's `verification error, first mismatch at byte ...` and `verification error; content mismatch`. |

Each synthetic upload case is wrapped in the failure envelope the real captures above
use: `{"error": "Failed uploading: uploading error: exit status 1", "output": {...}}`.
