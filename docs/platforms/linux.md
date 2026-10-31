# Linux setup

Everything needed to run `embedded-mcp` on Linux, including permissions, the services
that interfere with serial ports, WSL2 and snaps. If something fails, see
[troubleshooting](../troubleshooting.md).

Using a Raspberry Pi? Start with the [Raspberry Pi guide](raspberry-pi.md).

## How far this guide has been tested

`[R]` means read from vendor documentation or this repository's source, not run.

**Nothing in this guide was run on Linux**, because no Linux machine was available
while writing it. Treat every step as `[R]`.

`.github/workflows/ci.yml` defines unit, MCP smoke, package install and Arduino
integration jobs on `ubuntu-latest` and `ubuntu-24.04-arm`. No workflow has run yet, so
they are not evidence that anything works on Linux.

What the server does on Linux, also `[R]` because it has only been tested against
fixtures:

- **USB probing.** The server reads `/sys/bus/usb/devices`, so it can spot a board that is
  plugged in but has no port, and tell a missing driver from a device taken by `brltty`.
  If its report looks wrong, use `lsusb` and `dmesg` to check.
- **Stable port names.** `/dev/serial/by-id/...` and `/dev/serial/by-path/...` are
  accepted (by-id is the recommended stable name), as well as `/dev/ttyUSB0` and the other
  `tty` nodes. A udev symlink directly under `/dev`, such as `/dev/esp32`, is refused.

## 1. Install Node.js 22 or newer

Distribution packages are often older than 22, so check before relying on them:

```bash
node --version
```

[nvm](https://github.com/nvm-sh/nvm) needs no root access:

```bash
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.8/install.sh | bash
nvm install 24
```

CI is configured to test Node 22, 24 and 26. Official builds need
glibc 2.28 or newer. Other options are on
the [Node.js download page](https://nodejs.org/en/download) and from
[NodeSource](https://github.com/nodesource/distributions).

A client started from the desktop will not read your shell profile, so it will not see
`nvm`'s `node`. Use the full path when you register the server.

## 2. Install the server

> `embedded-mcp` is not on npm yet. Until the first release, use the source build
> below, because `npm install` and `npx` will return a 404.

From npm, once published:

```bash
npm install -g embedded-mcp
```

From source, clone this repository, then run these in its folder:

```bash
npm ci
npm run build
```

Check that it runs:

```bash
node dist/index.js --doctor
```

For a global install, use `embedded-mcp --doctor` instead. The doctor exits cleanly
even with no toolchain installed, and it lists every location it searched.

The serial binding ships as prebuilt binaries for x64, arm and arm64, on glibc and
musl. If it will not load, look for an `os=` or `cpu=` line in `~/.npmrc`.

## 3. Install the toolchains you need

You only need the ones for your boards. If a tool is installed somewhere the server
does not search, set the variable in the last column.

| Tool | Used for | Install | Path setting |
| --- | --- | --- | --- |
| arduino-cli | Arduino and Arduino-core boards | Script below | `ARDUINO_CLI_PATH` |
| ESP-IDF | ESP32 family | EIM, below | `IDF_PATH` |
| STM32CubeProgrammer | STM32 flashing | [ST installer](https://www.st.com/en/development-tools/stm32cubeprog.html) | `STM32_PROGRAMMER_CLI_PATH` |
| PlatformIO | Many boards | Installer script | `PIO_PATH` |
| picotool | Raspberry Pi Pico | `sudo apt install picotool` | `PICOTOOL_PATH` |
| mpremote | MicroPython boards | `pipx install mpremote` | `MPREMOTE_PATH` |
| probe-rs | Debug probes | Installer script | `PROBE_RS_PATH` |
| OpenOCD | Debug probes | `sudo apt install openocd` | `OPENOCD_PATH` |

### arduino-cli

The script installs to `./bin` by default, which the server does not search. Choose
`~/.local/bin` instead:

```bash
mkdir -p ~/.local/bin
curl -fsSL https://raw.githubusercontent.com/arduino/arduino-cli/master/install.sh | BINDIR=~/.local/bin sh
```

The server also searches `/usr/local/bin`, `~/bin` and the usual Homebrew folders on
Linux, or anything on `PATH`. See the
[Arduino CLI install page](https://arduino.github.io/arduino-cli/latest/installation/).

### ESP-IDF

Debian and Ubuntu:

```bash
echo "deb [trusted=yes] https://dl.espressif.com/dl/eim/apt/ stable main" | sudo tee /etc/apt/sources.list.d/espressif.list
sudo apt update
sudo apt install eim-cli
eim install
```

Fedora and other RPM systems use a DNF repository, and other systems can use a
download. Both are in
[Espressif's Linux guide](https://docs.espressif.com/projects/esp-idf/en/stable/esp32/get-started/linux-setup.html),
with packages listed under
[EIM prerequisites](https://docs.espressif.com/projects/idf-im-ui/en/latest/prerequisites.html).

The APT line above uses `trusted=yes`, as Espressif's guide does, so `apt` does not
verify signatures for that repository.

The server reads EIM's registry at `~/.espressif/tools/eim_idf.json`, and also checks
the older default checkout at `~/esp/esp-idf`.

### STM32CubeProgrammer

ST's 2.23.0 documentation lists Ubuntu LTS and Fedora on x86-64. Install `libusb` first,
then run ST's installer; the download may ask you to sign in.

```bash
sudo apt install libusb-1.0-0
```

The server looks in `~/STMicroelectronics/STM32Cube/STM32CubeProgrammer/bin`, the
same path under `/usr/local`, and `/opt/stm32cubeprog/bin`. For headless builds, it
looks for STM32CubeIDE under `/opt/st` and `~/st`.

ST-Link, J-Link and USB DFU need ST's udev rules, from the `Drivers/rules` folder of
the install:

```bash
cd ~/STMicroelectronics/STM32Cube/STM32CubeProgrammer/Drivers/rules
sudo cp *.* /etc/udev/rules.d/
sudo udevadm control --reload-rules
sudo udevadm trigger
```

See ST's [installation page](https://dev.st.com/stm32cube-docs/prog/2.23.0/en/docs/markup/CubeProg_How_To_Start/CubeProg_Installation.html).

### PlatformIO

Requires Python 3.9 or newer.

```bash
curl -fsSL -o get-platformio.py https://raw.githubusercontent.com/platformio/platformio-core-installer/master/get-platformio.py
python3 get-platformio.py
```

It installs into `~/.platformio/penv`, so `pio` is in that folder's `bin`. See the
[PlatformIO install guide](https://docs.platformio.org/en/latest/core/installation/methods/installer-script.html).

### picotool

`sudo apt install picotool` works on Debian 13. Elsewhere, use a
[pico-sdk-tools release](https://github.com/raspberrypi/pico-sdk-tools/releases) or
[build it](https://github.com/raspberrypi/picotool/blob/master/BUILDING.md).

To run it without `sudo`, install `udev/60-picotool.rules` from the picotool repository:

```bash
sudo cp udev/60-picotool.rules /etc/udev/rules.d/
sudo udevadm control --reload-rules
sudo udevadm trigger
```

### mpremote

```bash
pipx install mpremote
```

`pipx` installs to `~/.local/bin`, which a desktop-started client may not have on
`PATH`. See the
[mpremote documentation](https://docs.micropython.org/en/latest/reference/mpremote.html).

### probe-rs

```bash
curl --proto '=https' --tlsv1.2 -LsSf https://github.com/probe-rs/probe-rs/releases/latest/download/probe-rs-tools-installer.sh | sh
```

Install its udev rules from
[`69-probe-rs.rules`](https://probe.rs/files/69-probe-rs.rules) into
`/etc/udev/rules.d`, then run:

```bash
sudo udevadm control --reload
sudo udevadm trigger
```

If you still cannot reach the probe, add yourself to `plugdev`. On systemd 258 or newer
it must be a system group:

```bash
sudo groupadd --system plugdev
sudo usermod -a -G plugdev $USER
```

See the [probe-rs install](https://probe.rs/docs/getting-started/installation/) and
[probe setup](https://probe.rs/docs/getting-started/probe-setup/) guides.

### OpenOCD

The distribution package is found through `PATH`. The
[xPack build](https://xpack-dev-tools.github.io/openocd-xpack/docs/install/) under
`~/.local/xPacks` is also searched. Its udev rules are in the package:

```bash
sudo cp ~/.local/xPacks/@xpack-dev-tools/openocd/<version>/.content/contrib/60-openocd.rules /etc/udev/rules.d/
sudo udevadm control --reload-rules
```

The server's STM32 tools do not use OpenOCD; they use STM32CubeProgrammer.

## 4. USB permissions

Linux already includes drivers for CH340, CP210x, FTDI and CDC ACM boards, so there is
usually nothing to install. The usual problem is permission to open the port.

### Join the serial group

Check which group owns your port:

```bash
ls -l /dev/ttyUSB0 /dev/ttyACM0
```

Add yourself to it. That is usually `dialout`, and `uucp` on Arch:

```bash
sudo usermod -a -G dialout $USER    # Debian, Ubuntu, Fedora and most others
sudo usermod -a -G uucp $USER       # Arch
```

**Log out and back in**, or reboot. A client started before that keeps the old groups,
and `newgrp` in a terminal does not change it. Confirm with `id`. See
[Espressif's serial guide](https://docs.espressif.com/projects/esp-idf/en/stable/esp32/get-started/establish-serial-connection.html).

### Install the udev rules

`packaging/linux/99-embedded-mcp.rules` in this repository has rules for the devices this
server works with. They are for boards and probes that need more than the serial group.
The [folder's README](../../packaging/linux/README.md) lists the devices. Each is matched by
an exact vendor and product id, and `hidraw` is limited to ST-Link, J-Link and DAPLink
probes, so these rules do not open up unrelated devices such as keyboards. A board whose
product id is not listed gets no rule; the README shows the one line to add. These rules
have not yet been loaded on a real Linux machine.

Run this from the root of a clone. The npm package also includes `packaging/linux`, so
after a global install, once published, run it from `$(npm root -g)/embedded-mcp`:

```bash
sudo cp packaging/linux/*.rules /etc/udev/rules.d/
sudo udevadm control --reload-rules
sudo udevadm trigger
```

Unplug and replug the board afterwards.

PlatformIO's
[`99-platformio-udev.rules`](https://docs.platformio.org/en/latest/core/installation/udev-rules.html)
are a broad alternative. They set `MODE="0666"`, which lets every user on the machine
open those devices, so avoid them on shared machines.

### brltty is taking your board

`brltty` is a service for braille displays. It can mistake a USB-to-serial adapter for
one and claim it. This has been reported on Ubuntu 22.04 and on other distributions, for
CH340, CP210x and FTDI chips.

**Symptom:** `lsusb` shows the board, `/dev/ttyUSB0` appears and then vanishes, and
`sudo dmesg` shows a line like this:

```text
usbfs: interface 0 claimed by cp210x while 'brltty' sets config #1
```

Check whether it is running:

```bash
ps -C brltty
```

**If you do not use a braille display**, remove it:

```bash
sudo apt remove brltty
```

**If you do use a braille display, do not remove it.** Keep it and exclude your adapter:
copy the `brltty` udev rules (often `/usr/lib/udev/rules.d/85-brltty.rules`) to
`/etc/udev/rules.d/`, then comment out the line matching your device's IDs from `lsusb`,
for example `1a86:7523`. The file's name and contents vary between distributions.

Replug the board afterwards. See
[Ubuntu bug 1958224](https://bugs.launchpad.net/ubuntu/+source/brltty/+bug/1958224) and
[Arduino's report](https://github.com/arduino/help-center-content/issues/155).

### ModemManager is opening your board

ModemManager looks for cellular modems and may open a serial port just after a board
resets.

**Symptom:** uploads fail with "Device or resource busy" shortly after plugging in or
resetting, on a port nothing else should be using.

If you have no cellular modem, the simple fix is to stop it:

```bash
sudo systemctl disable --now ModemManager
```

If you need it, tell it to ignore your board instead. Set the flag on the USB device, not
the tty. For example, in `/etc/udev/rules.d/99-mm-ignore.rules`:

```text
SUBSYSTEM=="usb", ATTRS{idVendor}=="2341", ENV{ID_MM_DEVICE_IGNORE}="1"
```

Replace `2341` with your board's vendor ID from `lsusb`, then reload the rules and replug
the board. See the
[Fedora bug report](https://bugzilla.redhat.com/show_bug.cgi?id=1261040).

## 5. Register the server with a client

The server name must be `embedded-mcp`, with a hyphen. Project folders must be listed
before build or flash tools will run; separate several with `:`.

For Claude Code, started from your terminal:

```bash
claude mcp add embedded-mcp --env EMBEDDED_MCP_PROJECT_ROOTS="$HOME/firmware" \
  -- node "$(npm root -g)/embedded-mcp/dist/index.js"
```

For a client started from the desktop, use full paths from `which node` and
`npm root -g`. In VS Code, `.vscode/mcp.json` uses a top-level `servers` key:

```json
{
  "servers": {
    "embedded-mcp": {
      "type": "stdio",
      "command": "/home/you/.nvm/versions/node/v24.0.0/bin/node",
      "args": ["/home/you/.nvm/versions/node/v24.0.0/lib/node_modules/embedded-mcp/dist/index.js"],
      "env": { "EMBEDDED_MCP_PROJECT_ROOTS": "${workspaceFolder}" }
    }
  }
}
```

Replace the paths with your own. For a source build, point `args` at `dist/index.js` in
your clone. Other clients are in [docs/clients.md](../clients.md).

## 6. Check it worked

Ask your client to run `embedded_doctor`, or run `--doctor` yourself. You want to see your
toolchains found and your project folder configured. If no board is listed, compare it
with `lsusb` and `ls /dev/ttyUSB* /dev/ttyACM*`.

## WSL2

**Running the server natively on Windows is simpler**, because it reaches COM ports
directly. See the [Windows guide](windows.md). Use WSL2 if your toolchain or client needs
to live there. This section has not been run.

WSL2 has no USB access by default. [usbipd-win](https://github.com/dorssel/usbipd-win)
forwards a device from Windows, and while it is attached, Windows cannot use it.

In PowerShell on Windows:

```powershell
winget install --interactive --exact dorssel.usbipd-win
usbipd list
```

Keep a WSL terminal open, then in an **administrator** PowerShell:

```powershell
usbipd bind --busid <busid>
```

`bind` is needed once per device. Attaching does not need administrator rights:

```powershell
usbipd attach --wsl --busid <busid>
```

In WSL, confirm the device arrived:

```bash
lsusb
ls /dev/ttyUSB* /dev/ttyACM*
```

When you are done, detach it from PowerShell:

```powershell
usbipd detach --busid <busid>
```

Some things behave differently from a normal Linux machine:

- **Resets drop the device.** usbipd needs a re-attach after a device resets or is
  replugged, which affects flashing, because many boards re-enumerate. `usbipd attach`
  has an `--auto-attach` option for this; check `usbipd attach --help` on your version.
- **udev may not be running.** Check with `service udev status`. If it is not started, add
  this to `/etc/wsl.conf`, then restart WSL. Without it, udev rules have no effect.

  ```ini
  [boot]
  command="service udev start"
  ```

- **Serial drivers are kernel modules.** Microsoft's 6.6 kernel config builds CH341, CP210x,
  FTDI and CDC ACM as modules. If no port appears, run `wsl --update`, then try
  `sudo modprobe cp210x` with the module for your chip.
- **The serial group still applies.** Follow [Join the serial group](#join-the-serial-group).
- **`brltty` can run here too.** See [the section above](#brltty-is-taking-your-board).
- **Use Linux paths.** `EMBEDDED_MCP_PROJECT_ROOTS` takes Linux paths, and projects build
  faster in the Linux filesystem than under `/mnt/c`.

See [Microsoft's guide](https://learn.microsoft.com/en-us/windows/wsl/connect-usb). Run the
MCP client inside WSL as well. A Windows desktop client starting a server inside WSL has not
been documented or tested here.

## Snaps

**Avoid strictly confined snaps for Node.js, your MCP client and your toolchains.** Use apt,
dnf or the vendor's download instead. Classic snaps run outside the sandbox and are fine.
Nothing here has been run, and Canonical's reference pages could not all be opened when this
was written, so check them for your snap.

Anything started by a strict snap runs inside its sandbox, so a strict MCP client confines
the server and every toolchain it launches.

| Problem | Why it matters here |
| --- | --- |
| Hidden folders in `~` are blocked | `~/.arduino15`, `~/.espressif` and `~/.platformio` are not readable, so toolchains cannot be found |
| No serial access by default | The `serial-port` interface does not auto-connect, and its slot normally comes from a gadget snap |
| No USB access by default | [`raw-usb`](https://snapcraft.io/docs/reference/interfaces/raw-usb-interface/) does not auto-connect, and device permissions still apply |
| Separate `/tmp` | Port locks are kept under the temp folder by default, so a sandboxed process may not see them. Set `EMBEDDED_MCP_LOCK_DIR` to a shared folder if needed |
| `/snap/bin` is searched for only some tools | arduino-cli, esptool and OpenOCD are looked for there. Other snap-installed tools are found only through `PATH`, unless you set their path variable |

To see how a snap is confined and connected:

```bash
snap list <name>          # "classic" appears under Notes for classic snaps
snap connections <name>
```

If you must use a strict snap with USB access, connect the interface yourself:

```bash
sudo snap connect <name>:raw-usb
```

See Canonical's [`serial-port`](https://forum.snapcraft.io/t/the-serial-port-interface/7913) and
[`raw-usb`](https://forum.snapcraft.io/t/the-raw-usb-interface/7908) pages.
