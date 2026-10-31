# Troubleshooting

Find your symptom below. Setup steps are in the guides for [Windows](platforms/windows.md),
[macOS](platforms/macos.md), [Linux](platforms/linux.md) and
[Raspberry Pi](platforms/raspberry-pi.md).

Linux, Raspberry Pi and WSL fixes here come from vendor documentation and bug reports. They were
not run while writing this guide. Client setup problems are also covered in
[docs/clients.md](clients.md).

## Start with the doctor

The doctor tells you what the server can see, and every place it searched.

```bash
embedded-mcp --doctor          # global install
node dist/index.js --doctor    # source build
```

From an MCP client, ask it to run `embedded_doctor`. Results that differ between your terminal and
your client usually mean the client has a different `PATH` or environment.

## The server will not start

### `npm` or `npx` returns a 404

`embedded-mcp` is not on npm yet. Build it from source, using the steps in your platform guide.

### `spawn npx ENOENT` on Windows

Many clients start servers without a shell, and `npx` is really `npx.cmd`. Run `node` directly.
After the first npm release, you can also use `cmd`:

```json
{ "command": "cmd", "args": ["/c", "npx", "-y", "embedded-mcp"] }
```

### `command not found` or `ENOENT` on macOS or Linux

Desktop apps do not read your shell profile, so a `node` from `nvm`, or from a versioned Homebrew
formula, is not found. Use the full paths from `which node` and `npm root -g`.

### Node.js version error

The server needs Node 22 or newer. Run `node --version`. On a 32-bit Raspberry Pi, see
[Use 64-bit Raspberry Pi OS](platforms/raspberry-pi.md#use-64-bit-raspberry-pi-os).

### Startup times out

A cold `npx -y` downloads the package first, and some clients give up after ten seconds. Raise the
client's timeout, or after the first npm release, install it once with `npm install -g embedded-mcp`.

### The server starts but no tools appear

Some clients limit how many tools they accept across all servers. Disable a server you are not
using, or limit this one with `EMBEDDED_MCP_ADAPTERS`, a comma-separated list of adapters.

## A toolchain is not found

Check the doctor's output for the locations it tried. Then:

1. Confirm the tool runs in a terminal.
2. Fully restart your MCP client, since a client keeps the environment it started with.
3. Set an explicit path in the client's `env` block, or with `--tool-path <id>=<path>`.

| Tool | Variable |
| --- | --- |
| arduino-cli | `ARDUINO_CLI_PATH` |
| Arduino IDE | `ARDUINO_IDE_PATH` |
| ESP-IDF checkout | `IDF_PATH` |
| esptool | `ESPTOOL_PATH` |
| OpenOCD | `OPENOCD_PATH` |
| STM32CubeProgrammer | `STM32_PROGRAMMER_CLI_PATH` |
| STM32CubeIDE | `STM32CUBEIDE_PATH` |
| nrfutil | `NRFUTIL_PATH` |
| PlatformIO | `PIO_PATH` |
| picotool | `PICOTOOL_PATH` |
| mpremote | `MPREMOTE_PATH` |
| probe-rs | `PROBE_RS_PATH` |
| ssh, scp | `SSH_PATH`, `SCP_PATH` |

A tool only counts once its version check succeeds, so a broken install is reported as a failure
rather than as missing.

**On Linux,** the install commands are in the
[Linux guide](platforms/linux.md#3-install-the-toolchains-you-need).

**ESP-IDF is found only in one terminal.** `IDF_PATH` exists only in the terminal the installer
opens. Install with EIM, so the server can read its registry, or set `IDF_PATH` in your client.

## Build or flash tools refuse to run

### `NO_ALLOWED_ROOTS`

No project folders are configured. Set `EMBEDDED_MCP_PROJECT_ROOTS`, or pass `--allowed-root <dir>`.
Separate folders with `;` on Windows and `:` on macOS and Linux.

### `PATH_NOT_ALLOWED`

The project is outside those folders. Add its parent folder, using the full path.

### "Permission denied" on a macOS project

macOS is blocking Desktop, Documents or Downloads. Allow your client under **System Settings >
Privacy & Security > Files and Folders**, or move the project.

### `CONFIRMATION_REQUIRED`

This is deliberate. Tools that erase a device, or change installed software or project files, need
`confirm: true`, and so does `esp_flash` for raw images. Tools that write to a device accept
`dryRun: true`, so you can see the command first. Whole-chip erase also needs
`EMBEDDED_MCP_ALLOW_MASS_ERASE=1`.

### `NEVER_ALLOWED`

This is also deliberate. eFuses, secure boot, flash encryption, STM32 readout protection level 2 and
Nordic APPROTECT cannot be undone, so the server does not offer them. `stm32_flash` and `probe_flash`
return the same error for a firmware file that would write option bytes, OTP, UICR or FICR. The
error says what was hit and how to strip it from the file.

### `ARG_UNSAFE_FOR_CMD` on Windows

A Windows batch file has to run through `cmd.exe`, so the server rejects arguments it cannot pass
safely. Remove unusual characters from the path or name.

## The board does not appear

First try a different USB cable, because charge-only cables carry no data. Then try a different port,
without a hub.

### No port is expected for some devices

These never show a serial port, even when working correctly:

| Device | What it is |
| --- | --- |
| Pico in BOOTSEL | A USB drive waiting for a `.uf2` |
| ST-Link/V2 | A debug-only probe |
| STM32 in DFU mode | A bootloader endpoint |
| Standalone J-Link | A debug probe |
| Nordic DFU bootloader | A bootloader endpoint |
| Teensy bootloader or RawHID | Not a serial device |

### `DRIVER_MISSING`, or a warning icon on Windows

The USB-to-serial driver is missing. Install the one named in the error, then replug the board. See
[USB drivers](platforms/windows.md#4-install-usb-drivers).

### No accessory prompt on macOS

Check **System Settings > Privacy & Security > Accessories**, then replug the board. See
[Allow the accessory](platforms/macos.md#allow-the-accessory). Old third-party kernel extensions in
`/Library/Extensions` can also claim a device.

### Nothing listed on Linux

The server reads `/sys/bus/usb/devices`, so the doctor can report a USB device that has no port, and
its `linux` checks cover the usual causes. This has only been tested against fixtures, so if its
report does not explain the problem, find out which case it is:

```bash
lsusb
ls -l /dev/ttyUSB* /dev/ttyACM*
sudo dmesg | tail -30
```

| What you see | Cause | Fix |
| --- | --- | --- |
| Not in `lsusb` | Cable, port or board | Try another cable or port |
| In `lsusb`, port appears then vanishes | `brltty` | [Remove or configure it](platforms/linux.md#brltty-is-taking-your-board) |
| In `lsusb`, `dmesg` mentions `brltty` | `brltty` | Same as above |
| In `lsusb`, no port, nothing in `dmesg` | Driver not loaded | Run `modinfo ch341`, using your chip's module |
| Port exists but cannot be opened | Permissions | See [below](#permission-denied-on-linux) |

### The port keeps changing

Boards with native USB, such as ESP32-S3 and Leonardo, disconnect and reconnect across a reset, and
may come back under a different port. Run `port_list` again. If this interrupts a serial session, the
error is `SERIAL_DISCONNECTED`.

## The port will not open

### `PORT_BUSY`

This server already has that port open, or is using it. If a serial session is open, read from it
instead of opening a second one. Flash tools suspend and resume this server's monitor automatically.

### `PORT_BUSY_EXTERNAL`

Another process has the port. The error names it if it can. Close the Arduino IDE serial monitor,
`screen`, `minicom` or PuTTY, or another copy of this server. For an ST-Link, close STM32CubeIDE or
STM32CubeProgrammer.

### `PORT_AMBIGUOUS`

More than one port or probe matches, or one matches and none was named. Tools that reach a device
do not choose one by themselves, so name the one you mean, as `port_list`, `stm32_list_probes` or
`probe_list` shows it.

### Permission denied on Linux

Add yourself to the group that owns the port, usually `dialout`, or `uucp` on Arch:

```bash
ls -l /dev/ttyUSB0
sudo usermod -a -G dialout $USER
```

**Log out and back in**, because a running client keeps its old groups. Confirm with `id`. See
[Join the serial group](platforms/linux.md#join-the-serial-group).

`[R]` With no device plugged in, the doctor has no port to read the group from, so it names
`dialout` if that group exists, even on an Arch system where the ports belong to `uucp`. With
a device attached it uses the port's own group, so plug the board in and trust `ls -l`.

### "Device or resource busy" on Linux

If it happens just after plugging in or resetting, ModemManager is the usual cause. See
[ModemManager](platforms/linux.md#modemmanager-is-opening-your-board).

### A port name is rejected

Only names that can be a serial port are accepted: `/dev/ttyUSB0`, `/dev/ttyACM0` and the other
`tty` nodes, `/dev/rfcomm0`, `/dev/serial0`, and on macOS `/dev/cu.*` and `/dev/tty.*`. A name
directly under `/dev` that is none of these, including a udev symlink such as `/dev/esp32`, is
refused, because `/dev` also holds disks and memory.

For a name that survives a replug, use `/dev/serial/by-id/...` (recommended) or
`/dev/serial/by-path/...`, which are accepted. If you need a friendlier name, make the udev rule
create it under `/dev/serial/by-id` rather than directly under `/dev`.

### `PORT_OPEN_FAILED`

The operating system refused the port. Check it is not in use, the board is still connected, and
on Linux that you have permission. On Windows, confirm the COM number in Device Manager.

## Serial does not load

### `SERIAL_BACKEND_UNAVAILABLE`

The native binding failed to load. Look for an `os=` or `cpu=` line in `~/.npmrc`, which makes npm
fetch binaries for the wrong platform. Remove it, then reinstall.

If you are stuck, you can fall back to `arduino-cli`:

```text
EMBEDDED_MCP_SERIAL_BACKEND=arduino-cli
```

This backend cannot control DTR or RTS, so it cannot reset an AVR board or put an ESP32 into its
bootloader.

## Build and flash failures

### `MISSING_LIBRARY` for a library you already installed on Windows

If a library is in a very deep folder, the compiler may fail to open its headers, and this looks
like a missing library. The Windows limit is 260 characters. Move the library somewhere shorter;
a shorter build path does not help.

### ESP-IDF build problems on Windows

Keep projects in short paths. The server warns when a build directory exceeds 100 characters.

### `BOOT_MODE` on an ESP32

The chip did not enter its bootloader. Hold **BOOT**, tap **RESET**, release **BOOT**, then try
again. If you are using the `arduino-cli` serial backend, change back to `native`.

### `PROBE_NOT_FOUND` on STM32

Check the ST-Link's cable, then see whether the driver is installed. On Windows, that is
[STSW-LINK009](https://www.st.com/en/development-tools/stsw-link009.html). On Linux, install ST's
[udev rules](platforms/linux.md#stm32cubeprogrammer).

### Pico flashing fails on Windows with picotool

An RP2040 in BOOTSEL needs the WinUSB driver. See
[Zadig and WinUSB](platforms/windows.md#zadig-and-winusb-r).

### A vendor tool stopped working after using Zadig

WinUSB replaced the vendor's driver for that device. In Device Manager, uninstall the device,
delete the driver, and replug it.

## WSL2

| Symptom | Fix |
| --- | --- |
| No device in `lsusb` | Keep a WSL terminal open and run `usbipd attach --wsl --busid <busid>` |
| Device disappears after flashing | The reset dropped it. Re-attach, or use `--auto-attach` |
| In `lsusb`, no `/dev/ttyUSB0` | Run `wsl --update`, then `sudo modprobe cp210x`, using your chip's module |
| udev rules have no effect | udev is not running. See [WSL2](platforms/linux.md#wsl2) |
| Windows lost the board | It stays with WSL until `usbipd detach --busid <busid>` |

`[R]` A custom WSL2 kernel can carry any release name. If it contains `microsoft` but neither
`WSL2` nor `-standard`, the doctor reports WSL1 and gives WSL1 advice. Run `wsl --list --verbose`
on Windows to see the real version, and follow the table above if it says 2.

## Snaps

If toolchains are missing or USB is unavailable only under a snap, the sandbox is the likely cause.
See [Snaps](platforms/linux.md#snaps). The fix is usually a non-snap install of the client or tool.

## Reporting a bug

Include the doctor's JSON output, and debug logs if the problem is intermittent:

```bash
embedded-mcp --doctor --json
EMBEDDED_MCP_LOG_LEVEL=debug embedded-mcp --doctor
```

Remove your username, home folder and device serial numbers first, and say which operating system,
Node.js version, MCP client and board you are using.
