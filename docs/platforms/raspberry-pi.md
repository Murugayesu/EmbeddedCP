# Raspberry Pi setup

This guide covers two different things:

- [**A Raspberry Pi computer running the server**](#raspberry-pi-as-the-host), with boards
  plugged into the Pi.
- [**Pico boards as the target**](#pico-boards), plugged into any Windows, macOS or Linux
  computer.

If something fails, see [troubleshooting](../troubleshooting.md).

## How far this guide has been tested

`[R]` means read from vendor documentation or this repository's source, not run.

**Nothing in this guide was run on a Raspberry Pi or with a Pico**, because neither was
available while writing it. Treat every step as `[R]`. Only the list of bundled serial
binaries was checked directly.

## Raspberry Pi as the host

The Pi runs Linux, so [the Linux guide](linux.md) applies. This section covers what is
different.

### Use 64-bit Raspberry Pi OS

Check your system:

```bash
uname -m
```

| Result | Meaning | Node.js |
| --- | --- | --- |
| `aarch64` | 64-bit, recommended | Fully supported |
| `armv7l` | 32-bit | Node 22 has official support, but from Node 24 this is Experimental with no official releases |
| `armv6l` | 32-bit, Pi 1 and original Zero | Experimental, no official releases. Not recommended |

32-bit Pis therefore have an end date, because Node 22 will stop receiving updates. See the
[Node.js release schedule](https://nodejs.org/en/about/previous-releases). If your Pi can run
64-bit, reinstall with the 64-bit image.

The server's serial binding includes prebuilt binaries for armv6, armv7 and arm64.

Firmware builds are heavy. A full ESP-IDF build on a Pi Zero 2 W, with 512 MB of memory, will
be slow or may fail, so prefer a Pi 4 or 5 for compiling.

### Install Node.js

The `apt` version may be too old, and Trixie is reported to package Node 20. Check it:

```bash
apt policy nodejs
```

If it is older than 22, use [nvm](https://github.com/nvm-sh/nvm):

```bash
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.8/install.sh | bash
nvm install 24
```

On 32-bit, use `nvm install 22`.

### Install the server

Follow [Install the server](linux.md#2-install-the-server) in the Linux guide. `embedded-mcp`
is not on npm yet, so until the first release, build from source. Building needs development
tools with native binaries, and whether all of them work on 32-bit ARM was not confirmed.

### Toolchains on ARM

Not every toolchain is available for ARM. Installation commands are in
[the Linux guide](linux.md#3-install-the-toolchains-you-need).

| Tool | 64-bit Pi | 32-bit Pi | Notes |
| --- | --- | --- | --- |
| arduino-cli | Yes | Yes | Downloads exist for ARM64, ARMv7 and ARMv6. Each board core must also provide ARM tools |
| ESP-IDF | Not confirmed | Not confirmed | Espressif's docs do not state ARM support for EIM. Check [the EIM downloads](https://dl.espressif.com/dl/eim/) |
| STM32CubeProgrammer | 2.23 or newer | No | See below |
| PlatformIO | Yes | Yes | Supports Linux ARMv6 and newer. Each platform must also provide ARM tools |
| picotool | Yes | Not confirmed | `sudo apt install picotool` on Debian 13. Otherwise build it |
| mpremote | Yes | Yes | Python, so `pipx install mpremote` |
| probe-rs | Not confirmed | Not confirmed | If the installer has no build for your Pi, use `cargo install probe-rs-tools --locked`, which is slow |
| OpenOCD | Yes | Yes | `sudo apt install openocd` |

**STM32CubeProgrammer:** ST added a 64-bit Arm Linux package in version 2.23. ST lists Pi 3B to
Pi 5, Pi Zero 2 W and Compute Modules 3 to 5, on Raspberry Pi OS Bookworm or later. It is
command-line only, with no debug features, debug authentication or secure firmware install.
32-bit Pi systems are not supported. The server's Linux search paths come from the x86 package,
so set `STM32_PROGRAMMER_CLI_PATH` to the `STM32_Programmer_CLI` you installed. See
[ST's FAQ](https://dev.st.com/stm32cube-docs/prog/2.23.0/en/docs/markup/CubeProg_FAQ.html).

### USB permissions

Follow [USB permissions](linux.md#4-usb-permissions) in the Linux guide. Run `groups` to see
whether your user is already in `dialout`. The `brltty` and ModemManager sections apply if
those services are installed.

### Serial on the GPIO pins

A board wired to the Pi's UART pins does not need USB. `/dev/serial0` is a link to the primary
UART, which is `/dev/ttyS0`, `/dev/ttyAMA0` or, on Pi 5, `/dev/ttyAMA10`, depending on the
model. The server accepts these port names, though they carry no USB IDs, so they will not be
recognised as a board.

Turn off the login console first, because it shares the UART:

1. Run `sudo raspi-config`.
2. Go to **Interface Options > Serial Port**.
3. Answer **No** to the login shell and **Yes** to the serial hardware.
4. Reboot.

On Pi 5, `/dev/serial0` is the small debug connector, not GPIO pins 14 and 15. See
[Raspberry Pi's UART documentation](https://www.raspberrypi.com/documentation/computers/configuration.html).

The Pi uses 3.3 V logic. Connecting a 5 V board's TX pin directly can damage it, so use a level
shifter.

### Use the Pi from another computer

MCP servers talk over standard input and output, so a client on your laptop can start the server
on the Pi through SSH. This has not been tested.

```json
{
  "mcpServers": {
    "embedded-mcp": {
      "command": "ssh",
      "args": ["you@raspberrypi.local", "embedded-mcp", "--allowed-root", "/home/you/firmware"]
    }
  }
}
```

- SSH must log in without a password prompt, so set up
  [key-based login](https://www.raspberrypi.com/documentation/computers/remote-access.html).
- SSH commands do not load your full shell profile, so a `node` from `nvm` may not be found. Use
  the full path, or a system-wide Node.js.
- Projects, toolchains and boards are all on the Pi, and paths must be Pi paths.

## Pico boards

These steps apply to Pico, Pico W, Pico 2 and other RP2040 or RP2350 boards, on any host.

### Know the two modes

| Mode | How to enter | USB behaviour | Serial port? |
| --- | --- | --- | --- |
| Running | Plug in normally | Depends on the firmware | Only if the firmware provides USB serial |
| BOOTSEL | Hold **BOOTSEL** while plugging in | A drive named `RPI-RP2` or `RP2350` | No |

**A Pico in BOOTSEL having no serial port is normal**, and the server does not treat it as a
fault. A running Pico also has no port if its firmware does not enable USB serial.

To flash without any tools, copy a `.uf2` file to that drive. The drive ejects itself when done.
BOOTSEL is in read-only memory, so software cannot permanently brick the board. To erase its
flash, copy `nuke_universal.uf2` to it. See
[Raspberry Pi's Pico documentation](https://www.raspberrypi.com/documentation/microcontrollers/pico-series.html).

### Choose your tools

| You want to use | Install | Guide |
| --- | --- | --- |
| Arduino sketches | arduino-cli with the `rp2040:rp2040` core | [Below](#arduino-on-a-pico) |
| C or C++ with the Pico SDK | picotool | [Below](#picotool) |
| MicroPython | mpremote | [Below](#micropython) |
| A debug probe | probe-rs or OpenOCD | [Below](#debug-probes) |

Commands for each are in your host's guide: [Windows](windows.md), [macOS](macos.md) or
[Linux](linux.md).

### Arduino on a Pico

The community `arduino-pico` core supports RP2040 and RP2350:

```bash
arduino-cli config add board_manager.additional_urls https://github.com/earlephilhower/arduino-pico/releases/download/global/package_rp2040_index.json
arduino-cli core update-index
arduino-cli core install rp2040:rp2040
```

See the [arduino-pico install guide](https://arduino-pico.readthedocs.io/en/latest/install.html).

### picotool

| Host | Install | Extra step |
| --- | --- | --- |
| Windows | [pico-sdk-tools release](https://github.com/raspberrypi/pico-sdk-tools/releases) | RP2040 in BOOTSEL needs WinUSB, see [Zadig](windows.md#zadig-and-winusb-r) |
| macOS | `brew install picotool` | None |
| Linux | `sudo apt install picotool` on Debian 13 | Install `60-picotool.rules`, see [picotool](linux.md#picotool) |

### MicroPython

Download the `.uf2` for your board from [micropython.org](https://micropython.org/download/), and
copy it to the BOOTSEL drive. Then use mpremote:

```bash
pipx install mpremote
mpremote connect list
```

See the [mpremote documentation](https://docs.micropython.org/en/latest/reference/mpremote.html).

### Debug probes

The [Raspberry Pi Debug Probe](https://www.raspberrypi.com/documentation/microcontrollers/debug-probe.html)
is a CMSIS-DAP device. Another Pico running `debugprobe` firmware works too: copy
`debugprobe_on_pico.uf2` or `debugprobe_on_pico2.uf2` to it in BOOTSEL mode.

probe-rs says CMSIS-DAP probes need no driver on Windows or macOS. On Linux, install the probe's
[udev rules](linux.md#probe-rs).
