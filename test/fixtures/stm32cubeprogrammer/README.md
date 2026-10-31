# STM32CubeProgrammer and STM32CubeIDE fixtures

Recorded output for `src/adapters/stm32`. As in `fixtures/os/README.md`, each
file is either a **real capture** or **documentation-derived** (hand-written
from ST's documented output, file name ending `.synthetic.txt`). A real capture
is evidence; a synthetic one is only as good as the documentation it came from,
and a parser bug against it looks exactly like a passing test. Replace the
synthetic files with real captures once a board is attached (see the commands
below), and update this table.

Captured 2026-10-27 on Windows 11 Pro 22621 (x64), no ST-Link attached.

## `2.22.0/win32/` — STM32_Programmer_CLI

Binary: `C:\Program Files\STMicroelectronics\STM32Cube\STM32CubeProgrammer\bin\STM32_Programmer_CLI.exe`
(standalone STM32CubeProgrammer 2.22.0). Stdout saved byte for byte (CRLF line
ends, trailing spaces kept). Stderr was empty in every capture.

| File | Origin | Command | Exit |
| --- | --- | --- | --- |
| `version.stdout.txt` | **Real** | `STM32_Programmer_CLI --version` | 0 |
| `list-no-probe.stdout.txt` | **Real** | `STM32_Programmer_CLI -l` (lists DFU, J-Link, ST-Link and UART; three COM ports present, no board) | 0 |
| `list-stlink-no-probe.stdout.txt` | **Real** | `STM32_Programmer_CLI -l st-link` | 0 |
| `connect-no-probe.stdout.txt` | **Real** | `STM32_Programmer_CLI -c port=SWD` | 1 |
| `help.stdout.txt` | **Real** | `STM32_Programmer_CLI -?` (identical to `--help`) | 0 |
| `list-usb-no-dfu.stdout.txt` | **Real**, 2026-10-31 | `STM32_Programmer_CLI -l usb` | 0 |
| `connect-usb1-no-dfu.stdout.txt` | **Real**, 2026-10-31 | `STM32_Programmer_CLI -c port=usb1` (same text from the 2.20.0 in STM32CubeIDE 1.19.0) | 1 |
| `connect-com250-absent.stdout.txt` | **Real**, 2026-10-31 | `STM32_Programmer_CLI -c port=COM250 br=115200`, a port that does not exist (same text from 2.20.0) | 1 |
| `list-usb-one-device.synthetic.txt` | Documentation-derived | `-l usb`, one chip in DFU mode. The field names are from memory of ST's manual, which could not be fetched | |
| `connect-uart-f103.synthetic.txt` | Documentation-derived | `-c port=COM5`, UART bootloader on an F103 | |
| `connect-uart-no-answer.synthetic.txt` | Documentation-derived | `-c port=COM5`, chip not in boot mode, wording as ST users report it | |
| `connect-u575-rdp05-ob.synthetic.txt` | Documentation-derived | `-ob displ` on a U575 at RDP 0.5; the value text is verbatim from `Data_Base` | |
| `connect-h563-closed-ob.synthetic.txt` | Documentation-derived | `-ob displ` on a closed H563; the value text is verbatim from `Data_Base` | |
| `list-stlink-nucleo.synthetic.txt` | Documentation-derived | `-l st-link`, one Nucleo-F401RE (ST-Link/V2-1) | |
| `list-stlink-two-probes.synthetic.txt` | Documentation-derived | `-l st-link`, a Nucleo plus a standalone ST-Link/V2 dongle (Blue Pill setup; `S` firmware, no board name) | |
| `connect-nucleo-f401-ob.synthetic.txt` | Documentation-derived | `-c port=SWD mode=HOTPLUG -ob displ`, Nucleo-F401RE, RDP level 0 | |
| `connect-bluepill-rdp1-ob.synthetic.txt` | Documentation-derived | the same on an STM32F103 Blue Pill with RDP level 1 | |
| `connect-no-target.synthetic.txt` | Documentation-derived | probe attached, target unpowered (0.00 V) | |
| `connect-usb-comm-error.synthetic.txt` | Documentation-derived | probe held by another program | |
| `connect-old-firmware.synthetic.txt` | Documentation-derived | ST-Link firmware too old for 2.22.0 | |
| `flash-elf-ok.synthetic.txt` | Documentation-derived | `-c port=SWD -q -d app.elf -v -rst` | |
| `flash-verify-failed.synthetic.txt` | Documentation-derived | `-c port=SWD -q -d app.bin 0x08000000 -v` with a read-back mismatch | |

Each argument vector the adapter builds (`-l st-link`; `-c port=SWD freq=4000
mode=HOTPLUG -ob displ`; `-c port=SWD mode=UR -q -d <file> -v -rst`;
`-c port=SWD -q -e all`; `-c port=SWD -q -e 0 1 2`; `-c port=SWD mode=HOTPLUG
-hardRst`) was run against 2.22.0 with no probe and reached the probe check
(`Error: No debug probe detected.`, exit 1). That shows the CLI accepted the
vector, not that it does the right thing on a target. Two things learned there:
the CLI checks for a probe before validating `-c` parameters (an invalid
`mode=BOGUS` also reports "No debug probe detected"), and `-d` without `-c`
crashes the CLI (exit 139), so the adapter always connects first.

To replace a synthetic file with a real one, attach the board and run the
command in its row with the real CLI, from a directory of your own, e.g.:

```
"C:\Program Files\STMicroelectronics\STM32Cube\STM32CubeProgrammer\bin\STM32_Programmer_CLI.exe" -l st-link > list-stlink-nucleo.stdout.txt
"C:\Program Files\STMicroelectronics\STM32Cube\STM32CubeProgrammer\bin\STM32_Programmer_CLI.exe" -c port=SWD mode=HOTPLUG -ob displ > connect-nucleo-ob.stdout.txt
```

Redact the ST-Link serial number if the file will be published.

**Read this before capturing anything here. Real boards may be attached to the
capture machine, and "no board" is not a fact about any machine.** The 2026-10-31
rows record that nothing answered on that interface: `-l uart` on the same run listed
two USB serial boards. They were not touched, because no command named them, but
that was not something to rely on. Safe to run anywhere: `--version`, `-?`, and
`-c port=COM250` once a port listing confirms COM250 is absent. `-c port=SWD` and
`-c port=usb1` connect to whatever they find, and a connection in a default mode
resets the target, so unplug every board first.

`-l st-link-only`, which the adapter now uses, printed the same `No ST-Link
detected!` as `-l st-link` on both versions. It was not recorded, and its populated
output has never been seen.

## `Data_Base` and `src/adapters/stm32/device-table.ts`

The table is generated by `tools/gen-device-table.py` from the `Data_Base` directory
of STM32CubeProgrammer 2.22.0: 96 device ids from 97 files (0x485 has an SWV variant). ST's XML is not copied here. Flash
sizes are summed from the sector fields rather than taken from the `size` attribute,
which has typos (0x433 claims 8 MB for a 512 KB part).

## `cubeide-headless-1.19.0/win32/` — STM32CubeIDE headless build

All **real**. Binary: `C:\ST\STM32CubeIDE_1.19.0\STM32CubeIDE\stm32cubeidec.exe`
(STM32CubeIDE 1.19.0, GNU Tools for STM32 13.3.rel1). Project: ST's
`Projects/STM32F401RE-Nucleo/Examples/GPIO/GPIO_IOToggle/STM32CubeIDE` from
STM32Cube_FW_F4_V1.28.3, copied with the `Drivers/` it links to into a scratch
directory. The user name and scratch path are replaced with `USER` and
`C:\Users\USER\STM32`; nothing else changed.

Common arguments: `--launcher.suppressErrors -nosplash -application
org.eclipse.cdt.managedbuilder.core.headlessbuild -data <workspace>`.

| File | Extra arguments | Exit | What it shows |
| --- | --- | --- | --- |
| `build-ok-first-import.stdout.txt` | `-import <project> -build GPIO_IOToggle/Debug` | 0 | First build into a new workspace; 31 s including the JVM start. Size table, `Build Finished. 0 errors, 0 warnings.` |
| `build-compile-error.stdout.txt` / `.stderr.txt` | `-build GPIO_IOToggle/Debug` | 1 | An undeclared identifier (error) and an unused variable (warning) in a linked source, reported with an absolute `C:/...` path. Stderr is the Eclipse launcher's dump after a non-zero exit. |
| `build-link-error.stdout.txt` | `-build GPIO_IOToggle/Debug` | 1 | `undefined reference` reported as `file:line:(section+offset): message`, preceded by an `ld.exe: ... in function` line and followed by `collect2.exe: error`. |
| `build-reimport-exists.stderr.txt` | `-import <project> -build GPIO_IOToggle/Debug` into the same workspace again | 1 | `Project: GPIO_IOToggle already exists in the workspace!` on stderr, and nothing is built. Why the adapter imports only once per workspace. |
| `build-no-project.stderr.txt` | `-build NoSuchProject/Debug` | **0** | `WARNING: No Project matched "NoSuchProject/Debug". Skipping...` on stderr with a successful exit, so the adapter must treat it as a failure itself. |
| `help-usage.stdout.txt` | `-data @none -help` (no `-build`) | 0 | The usage text, in under two seconds and without touching a workspace. Used as the locator's version probe; the version is read from the path in its first line. |

These would sit better under `fixtures/stm32cubeide/1.19.0/win32/`; they live
here only because that directory was outside this change's file boundary.

## `fixtures/openocd/`

The STM32 adapter does not drive OpenOCD. `src/adapters/probe` does, and its
captures of both ST's and ESP-IDF's builds have their own README there.

The ST-Link serial number in the four `*.synthetic.txt` files (`list-stlink-nucleo`,
`list-stlink-two-probes`, `connect-nucleo-f401-ob`, `flash-elf-ok`) is the placeholder
`0123456789ABCDEF01234567`, the same length as a real one, so offsets and parsers are unaffected.
The files were hand-written, so no real capture was altered. Real captures here contain no serial.
