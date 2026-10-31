# Operating system probe fixtures

Recorded output of the commands `src/core/serial/probes/*` runs, so the parsers
can be tested on a machine that cannot run them. The Windows path in particular
is exercised in full from macOS by injecting an `OsInfo` for `win32`.

Every file is either a **real capture** from a developer machine or
**hand-written from documented output shapes**. The distinction matters: a real
capture is evidence, a hand-written one is only as good as the documentation it
came from, and a bug in the latter looks exactly like a passing test.

## `darwin/`

| File | Origin | What it represents |
| --- | --- | --- |
| `ioreg-no-board.xml` | **Real capture**, `ioreg -r -c IOSerialBSDClient -a -l`, macOS 27.0 (build 26A5421a) on arm64, no board attached. Bluetooth accessory names replaced with `BluetoothHeadset-A`/`-B`. | The four pseudo-ports every Mac has. None is a development board, and none carries a USB identity. |
| `system-profiler-no-usb.json` | **Real capture**, `system_profiler SPUSBDataType -json`, same machine. Recorded as "nothing plugged in", but macOS 27.2 prints exactly these bytes with a board attached too, so it does not show that. | An empty answer, which must be a success and not an error. |
| `ioreg-serial-esp32c3.xml` | **Real capture**, 2026-11-01, `ioreg -r -c IOSerialBSDClient -a -l`, macOS 27.2 (build 26B123) on arm64, Seeed XIAO ESP32-C3 attached over its native USB. Bluetooth accessory names replaced with `BluetoothHeadset-A`/`-B`. | Five nodes, one of them `/dev/cu.usbmodem101`. None carries a USB identity, even the real board's, so the device has to be matched to its node some other way. |
| `system-profiler-esp32c3.json` | **Real capture**, same moment, `system_profiler SPUSBHostDataType SPUSBDataType -json`, the probe's exact command. The serial number, which is the board's MAC address, replaced with `00:11:22:33:44:55`. | **`SPUSBHostDataType` returned the board and `SPUSBDataType` returned an empty list.** The fields are `USBDeviceKey*` and `USBKeyLocationID`, not the `vendor_id` family. The board is at location `0x00100000`, which is what `usbmodem101` is named after, and its serial number is not in the node name. |
| `ioreg-flat-usbserial.xml` | **Hand-written**, following the real capture's shape. | What the command above actually returns with a CP2102 attached: the serial node carries no USB properties, so the device is identified by the serial number embedded in its `/dev/cu.*` name. |
| `ioreg-cp210x-nested.xml` | **Hand-written**, documentation-derived. | The nested form (`IORegistryEntryChildren`) that appears when ancestors are included, e.g. with `-t`. Exercises inheriting `idVendor`/`idProduct`/`USB Serial Number` from the providing USB device down onto the serial node. `idVendor`/`idProduct` are decimal, as `ioreg` prints them without `-x`. |
| `system-profiler-ch340-orphan.json` | **Hand-written**, documentation-derived, in the older `SPUSBDataType` shape no Mac here has produced. | Two boards attached, one of which has no serial node. The CH340 reports no `serial_num`, which is normal for that chip. |
| `system-profiler-stlink.json` | **Hand-written**, documentation-derived, older `SPUSBDataType` shape. | An ST-Link/V2-1, paired with `ioreg-no-board.xml` to check that the Bluetooth pseudo-ports are never mistaken for its VCP. |

## `win32/`

One file here is a **real capture**; the rest are **hand-written from
documented output shapes**, written before a Windows machine was available.
All follow the projection the probe asks for:

```
Get-CimInstance -ClassName Win32_PnPEntity
  | Where-Object { $_.DeviceID -like 'USB\VID_*' }
  | Select-Object Name, DeviceID, PNPClass, Status, ConfigManagerErrorCode, Service, Manufacturer
```

### Real captures

| File | Origin | What it represents |
| --- | --- | --- |
| `pnp-real-no-board.json` | **Real capture**, 2026-10-27, Windows 11 Pro 22621, Windows PowerShell 5.1. Command: `C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe` with exactly `powershellArgs()` from `src/core/serial/probes/windows-pnp.ts` (`-NoProfile -NonInteractive -ExecutionPolicy Bypass -Command <PNP_QUERY_SCRIPT>`), stdout saved byte for byte. Three instance-id serial numbers (Wi-Fi dongle, webcam, and the Bluetooth dongle's, which is its MAC address) replaced with `REDACTED0001`–`REDACTED0003`; nothing else changed, including the `\u0026` escapes and the trailing CRLF. | Ten entities and no development board: a Genesys USB hub, a Logitech C310 webcam (composite parent plus `MI_00` video and `MI_02` audio), TP-Link Wi-Fi and Bluetooth dongles, a Logitech receiver, and a `1a2c` HID receiver (composite parent plus `MI_00`/`MI_01`). None is from a known development vendor, so the doctor must report none of them, and the webcam's `(C310 HD WebCam)` friendly name must not be read as a COM port. It also confirms three shape assumptions the hand-written files made: one compressed line, `&` emitted as `\u0026`, and synthesised `&`-containing instance ids for devices without a serial number. |

### Hand-written

| File | What it represents |
| --- | --- |
| `pnp-cp210x-healthy.json` | A working bridge under `PNPClass: Ports` with its COM number in the friendly name and `ConfigManagerErrorCode: 0`. |
| `pnp-ch340-no-driver.json` | The case this module exists for. `ConfigManagerErrorCode: 28`, no `PNPClass`, no `Service`, and no COM port — invisible to `serialport`, and the only device the user needs told about. Its instance id contains `&`, which is how Windows spells "this device reports no serial number". |
| `pnp-stlink-composite.json` | A composite parent plus three interfaces: debug (WinUSB), mass storage, and the VCP holding COM7. Only the VCP child carries a COM number, so the parent must not be reported as broken. |
| `pnp-empty.json` | Nothing attached. A success, not a failure. |
| `pnp-ftdi-cannot-start-compressed.json` | Two things at once: `ConfigManagerErrorCode: 10`, where the driver is present and the device still will not start (a different fix from code 28), and the single-line, single-object output Windows PowerShell 5.1 produces when `ConvertTo-Json -Compress` receives exactly one result. |

The real command emits compressed JSON on one line, as `pnp-real-no-board.json`
shows. The hand-written fixtures other than the last are pretty-printed for
readability; `JSON.parse` does not care, and the compressed one proves the
single-object shape is handled. Those still need replacing with real captures
of a CH340, a CP210x and an ST-Link (HANDOFF §5.1).

## `linux/`

Every file here is **hand-written** from kernel and vendor documentation. None is a
capture: no Linux machine has been available, so a passing test against these shows
the code agrees with the documentation, not that it works on Linux.

They describe a filesystem rather than a command's output, because Linux answers
through `/sys`, `/proc` and `/dev`. Real directories could not be used: a USB
interface is named like `1-1:1.0`, and a colon cannot appear in a file name on
Windows. Each JSON file has `files` (path to contents), `links` (path to link
target), and optionally `stats` (mode, uid, gid) and `denied` (paths `access(2)`
refuses). `test/unit/core/os/fake-host-fs.ts` turns one into a `HostFs`.

| File | What it represents |
| --- | --- |
| `sysfs-healthy-boards.json` | A CH340 with the usb-serial layout (`<iface>/ttyUSB0`), an Uno with the `cdc_acm` layout (`<iface>/tty/ttyACM0`), a root hub and a webcam. |
| `sysfs-ch340-taken-by-brltty.json` | The Ubuntu failure: a CH340 with no tty, its interface bound to `usbfs`, and a brltty rule naming it. |
| `sysfs-cp2102-no-driver.json` | A CP2102 with no `driver` link on its interface, so nothing bound it. |
| `sysfs-stlink-usb-denied.json` | An ST-Link/V2 and a V2-1 whose usbfs nodes this user cannot open. The V2-1's VCP works, so only the doctor can report it. |
| `host-pc-phantom-ttys.json` | A PC: no device tree, `ttyS*` of type 0, and a `dialout` tty this user cannot open. |
| `host-pi4.json` | A Pi 4 where `/dev/serial0` is `ttyS0`, `ttyAMA0` is the Bluetooth UART, and the kernel console occupies the UART. |
| `host-pi-zero-no-serial0.json` | A Pi Zero W with no `/dev/serial0`, so the fallback has to skip the Bluetooth UART. |
| `host-wsl2.json` | WSL2 with no USB forwarded. |

The ST-Link serial number in `system-profiler-stlink.json` and `pnp-stlink-composite.json` is the
placeholder `0123456789ABCDEF01234567` (24 hex digits, like a real one), substituted for a value
that might have been a real device's. Both files are hand-written, so nothing real changed.
