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
| `system-profiler-no-usb.json` | **Real capture**, `system_profiler SPUSBDataType -json`, same machine, nothing plugged in. | An empty USB tree, which must be a success and not an error. |
| `ioreg-flat-usbserial.xml` | **Hand-written**, following the real capture's shape. | What the command above actually returns with a CP2102 attached: the serial node carries no USB properties, so the device is identified by the serial number embedded in its `/dev/cu.*` name. |
| `ioreg-cp210x-nested.xml` | **Hand-written**, documentation-derived. | The nested form (`IORegistryEntryChildren`) that appears when ancestors are included, e.g. with `-t`. Exercises inheriting `idVendor`/`idProduct`/`USB Serial Number` from the providing USB device down onto the serial node. `idVendor`/`idProduct` are decimal, as `ioreg` prints them without `-x`. |
| `system-profiler-ch340-orphan.json` | **Hand-written**, documentation-derived. | Two boards attached, one of which has no serial node. The CH340 reports no `serial_num`, which is normal for that chip. |
| `system-profiler-stlink.json` | **Hand-written**, documentation-derived. | An ST-Link/V2-1, paired with `ioreg-no-board.xml` to check that the Bluetooth pseudo-ports are never mistaken for its VCP. |

## `win32/`

Every file here is **hand-written from documented output shapes** — no Windows
machine was available. They follow the projection the probe asks for:

```
Get-CimInstance -ClassName Win32_PnPEntity
  | Where-Object { $_.DeviceID -like 'USB\VID_*' }
  | Select-Object Name, DeviceID, PNPClass, Status, ConfigManagerErrorCode, Service, Manufacturer
```

| File | What it represents |
| --- | --- |
| `pnp-cp210x-healthy.json` | A working bridge under `PNPClass: Ports` with its COM number in the friendly name and `ConfigManagerErrorCode: 0`. |
| `pnp-ch340-no-driver.json` | The case this module exists for. `ConfigManagerErrorCode: 28`, no `PNPClass`, no `Service`, and no COM port — invisible to `serialport`, and the only device the user needs told about. Its instance id contains `&`, which is how Windows spells "this device reports no serial number". |
| `pnp-stlink-composite.json` | A composite parent plus three interfaces: debug (WinUSB), mass storage, and the VCP holding COM7. Only the VCP child carries a COM number, so the parent must not be reported as broken. |
| `pnp-empty.json` | Nothing attached. A success, not a failure. |
| `pnp-ftdi-cannot-start-compressed.json` | Two things at once: `ConfigManagerErrorCode: 10`, where the driver is present and the device still will not start (a different fix from code 28), and the single-line, single-object output Windows PowerShell 5.1 produces when `ConvertTo-Json -Compress` receives exactly one result. |

The real command emits compressed JSON on one line. The fixtures other than the
last are pretty-printed for readability; `JSON.parse` does not care, and the
compressed one proves the single-object shape is handled.
