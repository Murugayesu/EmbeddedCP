# Linux udev rules

Linux gives a new USB device to root unless a rule says otherwise. Boards that show
up as a serial port only need a group membership, but debug probes and bootloaders
are opened through libusb, and without a rule they fail with a permission error
rather than a missing port. `embedded_doctor` tells you which of these applies.

These rules have not yet been loaded on a real Linux machine. They were written from
vendor documentation and from the rule sets published by OpenOCD, PJRC and probe-rs.
If something here does not work, please open an issue with your distribution.

## What they cover

| Hardware | USB ids |
| --- | --- |
| ST-Link V1, V2, V2-1, V3 | `0483:3744`, `3748`, `374a`, `374b`, `374d`, `374e`, `374f`, `3752`, `3753`, `3754`, `3757` |
| STM32 DFU bootloader | `0483:df11` |
| SEGGER J-Link, including J-Link OB | `1366:*` |
| DAPLink and other CMSIS-DAP probes | `0d28:0204`, or `CMSIS-DAP` in the product string |
| Raspberry Pi Debug Probe, Pico in BOOTSEL, Pico serial | `2e8a:*` |
| ESP32 USB-JTAG and USB-Serial-JTAG | `303a:*` |
| Nordic DFU and the nRF52840 Dongle | `1915:*` |
| Teensy | `16c0:0470` to `04bf` |

For all of them the rules also set `ID_MM_DEVICE_IGNORE`, so ModemManager leaves the
serial port alone.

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
