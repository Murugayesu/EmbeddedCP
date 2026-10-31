# picotool fixtures

**None of these files is a real capture. picotool has never been run by this
project.** Downloading and running a release binary was refused, and real boards are
attached to the development machine, so running a tool that auto-detects a device was
not acceptable either.

Every file in `source-2.3.x/any/` is hand-written from primary sources read on
2026-10-31 from the `master` branch of raspberrypi/picotool, around release 2.3.1:

| File | Source |
| --- | --- |
| `version.stdout.txt` | Format string in `version_command::execute`; the compiler text is invented |
| `info-no-device.stdout.txt` | `missing_device_string` in `main.cpp` |
| `info-blocked.stdout.txt` | The `printer(...)` messages in `main`; wrap points are invented |
| `info-all-readme.stdout.txt` | The `picotool info -a` sample in `README.md`, verbatim |
| `info-device-*.stdout.txt` | Field names from `info_guts`; values and column widths are invented |
| `load-ok.stdout.txt` | `load_guts`, `load_command::execute`, and the README sample |
| `load-verify-failed.stdout.txt`, `load-too-big.stdout.txt`, `load-multiple.stdout.txt` | `fail(...)` strings in `main.cpp` |
| `reboot-bootsel.stdout.txt` | `reboot_command::execute` |

Replace these with real captures, recording the exact command and version, the first
time someone runs picotool against a board they mean to touch. Expect to find the
parsers in `src/adapters/pico/parse.ts` wrong in small ways when that happens.
