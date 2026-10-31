# Linux udev rules

Linux gives a new USB device to root unless a rule says otherwise. Boards that show
up as a serial port only need a group membership, but debug probes and bootloaders
are opened through libusb, and without a rule they fail with a permission error
rather than a missing port. `embedded_doctor` tells you which of these applies.

These rules have not yet been loaded on a real Linux machine. They were written from
vendor documentation and from the rule sets published by OpenOCD, PJRC and probe-rs.
If something here does not work, please open an issue with your distribution.

## What they cover

Every device is matched by an exact vendor and product id pair. There are no
vendor-wide matches and no product-name wildcards, so a keyboard, a dongle or a hub that
shares a vendor id with a listed board gets nothing from these rules.

| Hardware | USB ids |
| --- | --- |
| ST-Link V1, V2, V2-1, V3 | `0483:3744`, `3748`, `374a`, `374b`, `374d`, `374e`, `374f`, `3752`, `3753`, `3754`, `3757` |
| STM32 DFU bootloader | `0483:df11` |
| SEGGER J-Link, including J-Link OB | `1366:0101` to `0105`, `0107`, `0108`, `1010` to `1018`, `1020`, `1051`, `1055`, `1061` |
| DAPLink | `0d28:0204` |
| LPC-Link2, MCU-Link, WCH-Link (CMSIS-DAP) | `1fc9:0090`, `1fc9:0143`, `1a86:8011` |
| Raspberry Pi Debug Probe, picoprobe, Pico in BOOTSEL, Pico serial | `2e8a:0003`, `0004`, `0005`, `0009`, `000a`, `000b`, `000c`, `000f`, `f00a`, `f00f` |
| ESP32 USB-JTAG, USB-Serial-JTAG and native USB boards | `303a:1001`, `1002`, `0002`, `0003`, `4001`, `8001`, `80d0`, `80d3`, `80d6`, `80c2`, `80c5`, `8161`, `8167`, `822b` |
| nRF52840 Dongle in its Open DFU bootloader | `1915:521f` |
| Teensy bootloader and serial modes | `16c0:0478`, `0483`, `0487`, `0489`, `048a`, `048b`, `048c`, `04d5` |

For all of them the rules also set `ID_MM_DEVICE_IGNORE`, so ModemManager leaves the
serial port alone.

### Raw HID access

The `hidraw` subsystem is a raw view of every HID device, keyboards included, so it is
granted only to these debug probes: ST-Link (the ids above), J-Link `1366:0101` to
`0105`, `0107`, `0108`, and DAPLink `0d28:0204`. Every other device, whatever its
vendor, keeps the default permissions. A probe tool that opens a CMSIS-DAP probe over
`hidraw` (rather than libusb) will therefore be refused for probes outside that list.

### A device that is not listed

A board with a product id that is not in the table gets no rule. Find its ids with
`lsusb`, then add one line in the same form, with the vendor and product written out
in full:

```text
ENV{ID_VENDOR_ID}=="<vendor>", ENV{ID_MODEL_ID}=="<product>", ENV{EMBEDDED_MCP}="1"
```

Put it above the `GOTO="embedded_mcp_decided"` line. Do not use a vendor-only match.
The ids are read with udev's `usb_id` builtin, which reports the device that owns the
node, so a device behind a hub is matched on its own ids and never on the hub's.

Not yet run on Linux: how `usb_id` behaves on `usb`, `tty` and `hidraw` nodes is read
from the udev manual and source, not seen working. If a
listed board is refused, run `udevadm test $(udevadm info -q path -n /dev/<node>)` and
please open an issue with the output.

## Install

From the folder holding this file:

```bash
sudo install -m 0644 99-embedded-mcp.rules /etc/udev/rules.d/
sudo udevadm control --reload-rules
sudo udevadm trigger
```

Then unplug and re-plug the device.

## Serial ports

These rules do not change who owns a serial port. Add yourself to the group that does,
then log out and back in. `embedded_doctor` prints the right command for your machine,
because the group differs: `dialout` on Debian, Ubuntu, Raspberry Pi OS and Fedora,
`uucp` on Arch.

```bash
ls -l /dev/ttyUSB0            # the fourth column is the group
sudo usermod -aG dialout "$USER"
```

## Working over SSH

The `uaccess` tag gives access to whoever is logged in at the machine, so it does
nothing for an SSH session. For that case the libusb nodes are also given to the
`plugdev` group:

```bash
sudo usermod -aG plugdev "$USER"
```

Arch and Fedora have no `plugdev` group by default. Create one first with
`sudo groupadd plugdev`, then run the rule reload again.

## Why the file is numbered 99

systemd acts on the `uaccess` tag in `73-seat-late.rules`, so a later file cannot rely
on the tag alone. This file repeats that step for the devices it matches, which keeps
the name you would expect and still works. If you rename it, `70-embedded-mcp.rules`
works too, and `embedded_doctor` recognises either.

## WSL2

WSL2 has no USB of its own, and udev is usually not running there. Forward the device
from Windows with [usbipd-win](https://github.com/dorssel/usbipd-win) first. Start
udev inside the distribution if your tool needs these rules:

```bash
sudo service udev start
```

## Removing them

```bash
sudo rm /etc/udev/rules.d/99-embedded-mcp.rules
sudo udevadm control --reload-rules
```
