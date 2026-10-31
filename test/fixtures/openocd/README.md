# OpenOCD fixtures

Recorded output for `src/adapters/probe`. OpenOCD writes everything to stderr.
Captured 2026-10-31 on Windows 11 Pro 22621 (x64).

## Read this before re-capturing

**Real boards can be attached to the capture machine. "No board" is not a fact
about any machine.** The `program-*` files below came from commands that would have
written to a matching probe and reset its target, because they named no serial and
OpenOCD opens the first probe that matches. The authors believed no hardware was
attached, and that belief was wrong: two boards were on serial ports at the time.
Those commands stopped at the adapter-open step, before any write, because neither
board was a debug probe of that interface. That was luck, not a safe procedure.

**Do not reproduce them that way.** Only these are safe to run anywhere:
`--version`, `--help`, and config parsing that ends in `-c shutdown` with no `init`,
which never opens an adapter. To re-capture a `program` failure, unplug every board
first and check that the machine has none.

The filenames say `no-match` rather than `no-probe` for this reason: they show that
no probe of that interface was found, nothing more.

## `v0.12.0-esp32-20260424/win32/`, ESP-IDF's OpenOCD

All **real**. Binary: `C:\Espressif\tools\openocd-esp32\v0.12.0-esp32-20260424\openocd-esp32\bin\openocd.exe`.

| File | Arguments | Exit |
| --- | --- | --- |
| `version.stderr.txt` | `--version` | 0 |
| `help.stderr.txt` | `--help` | 0 |
| `config-parse.stderr.txt` | `-f interface/stlink.cfg -f target/stm32f4x.cfg -c exit` | 0 |
| `missing-target.stderr.txt` | `-f interface/stlink.cfg -f target/nosuchchip.cfg -c init` (stopped at the missing file, before `init`) | 1 |
| `program-stlink-no-match.stderr.txt` | `-f interface/stlink.cfg -f target/stm32f4x.cfg -c "program {<scratch>/a b/x.bin} 0x08000000 verify reset exit"` | 1 |
| `program-cmsis-dap-no-match.stderr.txt` | `-f interface/cmsis-dap.cfg -f target/nordic/nrf52.cfg -c "program {x.elf} verify reset exit"` | 1 |
| `program-jlink-no-match.stderr.txt` | `-f interface/jlink.cfg -f target/stm32f1x.cfg -c "program {x.elf} verify reset exit"` | 1 |

Parsed with `-c shutdown` and no `init`, and not recorded as files:
`transport select swd` after `interface/jlink.cfg` and `interface/cmsis-dap.cfg`;
`adapter serial ABC123` and `adapter speed 1000`, with the targets `stm32f1x`,
`stm32f4x`, `rp2040` and `rp2350`.

Tcl quoting was tested against this binary's own jim-tcl with no interface loaded,
by replaying the two lines of the `program` proc that matter, with `echo` standing
in for the flash command. A path containing `} ; echo INJECTED ; echo {` printed
INJECTED. That is why `tclPath` refuses braces rather than escaping them.

## `st-0.12.0-dev-00623/win32/`, ST's OpenOCD

Binary: `...\plugins\com.st.stm32cube.ide.mcu.externaltools.openocd.win32_2.4.200.202505051030\tools\bin\openocd.exe`
inside STM32CubeIDE 1.19.0, with scripts from the sibling plugin
`com.st.stm32cube.ide.mcu.debug.openocd_2.3.100.202501240831\resources\openocd\st_scripts`.

| File | Arguments | Exit |
| --- | --- | --- |
| `version.stderr.txt` | `--version` | 0 |
| `no-scripts.stderr.txt` | `-f interface/stlink.cfg -f target/stm32f4x.cfg -c exit`, without `-s` | 1 |
| `stlink-recursion-excerpt.stderr.txt` | `-s <st_scripts> -f interface/stlink.cfg -f target/stm32f4x.cfg -c "program ..."` | 1 |

`stlink-recursion-excerpt` is **not byte-exact**: the original is 130 KB of one
repeated line. It keeps the head, the `Infinite eval recursion` line and the tail.

Also seen, not recorded: `-s <st_scripts> -f interface/stlink-dap.cfg -f target/stm32f4x.cfg
-c "adapter serial ABC123" -c shutdown` parses cleanly, which is why the adapter
uses `stlink-dap` on ST's build.

## Never seen

No `program` has ever completed against a chip. The success milestones the adapter
looks for, such as `** Programming Finished **`, were read from the `program` proc
embedded in the binary, not observed.
