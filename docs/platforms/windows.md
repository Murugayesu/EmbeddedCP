# Windows setup

Everything needed to run `embedded-mcp` on Windows 10 or 11. If something fails,
see [troubleshooting](../troubleshooting.md).

## How far this guide has been tested

`[R]` means read from vendor documentation or this repository's source, not run.

- **Run on Windows 11 x64:** `--doctor`, finding `arduino-cli`, `esptool` and
  `openocd`, and reading EIM's registry at `C:\Espressif\tools\eim_idf.json`.
- **Looked up in winget, not installed:** every `winget` package ID below.
- **`[R]`:** everything else, including PlatformIO, picotool, mpremote and
  probe-rs on Windows.
- **Not covered:** flashing a real board was not part of writing this guide.

## 1. Install Node.js 22 or newer

```powershell
winget install OpenJS.NodeJS.22
```

`winget install OpenJS.NodeJS.LTS` also works, but it installs the newest LTS
release. That is currently Node 26, which CI is configured to test only in the unit
and MCP smoke jobs. Node 22 and 24 are tested more widely.

Open a new terminal and check:

```powershell
node --version
```

## 2. Install the server

> `embedded-mcp` is not on npm yet. Until the first release, use the source build
> below, because `npm install` and `npx` will return a 404.

From npm, once published:

```powershell
npm install -g embedded-mcp
```

From source, clone this repository, then run these in its folder:

```powershell
npm ci
npm run build
```

Check that it runs:

```powershell
node dist\index.js --doctor
```

For a global install, use `embedded-mcp --doctor` instead. The doctor exits cleanly
even with no toolchain installed, and it lists every location it searched.

## 3. Install the toolchains you need

You only need the ones for your boards. Desktop MCP clients do not always pass your
terminal's `PATH` to the server, so it also searches the usual install locations.
If a tool is installed somewhere else, set the variable in the last column.

| Tool | Used for | Install | Path setting |
| --- | --- | --- | --- |
| arduino-cli | Arduino and Arduino-core boards | `winget install ArduinoSA.CLI` | `ARDUINO_CLI_PATH` |
| ESP-IDF | ESP32 family | `winget install Espressif.EIM-CLI`, then `eim install` | `IDF_PATH` |
| STM32CubeProgrammer | STM32 flashing | [ST installer](https://www.st.com/en/development-tools/stm32cubeprog.html) | `STM32_PROGRAMMER_CLI_PATH` |
| PlatformIO | Many boards | `python get-platformio.py` | `PIO_PATH` |
| picotool | Raspberry Pi Pico | [pico-sdk-tools release](https://github.com/raspberrypi/pico-sdk-tools/releases) | `PICOTOOL_PATH` |
| mpremote | MicroPython boards | `pipx install mpremote` | `MPREMOTE_PATH` |
| probe-rs | Debug probes | PowerShell script below | `PROBE_RS_PATH` |
| OpenOCD | Debug probes | `xpm` command below | `OPENOCD_PATH` |

### arduino-cli

Installing Arduino IDE 2.x is also enough, because the server finds the copy bundled
inside it. Other official downloads are on the
[Arduino CLI install page](https://arduino.github.io/arduino-cli/latest/installation/).

### ESP-IDF

```powershell
winget install Espressif.EIM-CLI
eim install
```

For the graphical installer, use `winget install Espressif.eim`. See
[Espressif's Windows guide](https://docs.espressif.com/projects/esp-idf/en/stable/esp32/get-started/windows-setup.html).

The server reads EIM's registry at `C:\Espressif\tools\eim_idf.json`, which also
records installations in a custom folder such as `C:\esp`. Set `IDF_PATH` only if
you moved that registry with `--esp-idf-json-path` or installed without EIM.

Keep ESP-IDF projects in short paths. The server warns when a build directory
exceeds 100 characters.

### STM32CubeProgrammer

Install it from ST; the download may ask you to sign in. The default location is:

```text
C:\Program Files\STMicroelectronics\STM32Cube\STM32CubeProgrammer\bin
```

The server prefers this over the copy inside STM32CubeIDE, because the bundled copy
can lag behind. For headless STM32CubeIDE builds, it looks under
`C:\ST\STM32CubeIDE_<version>`.

### PlatformIO `[R]`

Requires Python 3.9 or newer. Download
[`get-platformio.py`](https://raw.githubusercontent.com/platformio/platformio-core-installer/master/get-platformio.py)
and run:

```powershell
python get-platformio.py
```

PlatformIO's data lives in `%USERPROFILE%\.platformio`, with the virtual environment
in its `penv` folder. Point `PIO_PATH` at `pio.exe` there if needed. See the
[PlatformIO install guide](https://docs.platformio.org/en/latest/core/installation/methods/installer-script.html).

### picotool `[R]`

Prebuilt Windows binaries are in the
[pico-sdk-tools releases](https://github.com/raspberrypi/pico-sdk-tools/releases).
After extracting, set `PICOTOOL_PATH` to `picotool\picotool.exe`. RP2040 boards also
need a driver; see [USB drivers](#4-install-usb-drivers).

### mpremote `[R]`

```powershell
pipx install mpremote
```

`pip install --user mpremote` also works. See the
[mpremote documentation](https://docs.micropython.org/en/latest/reference/mpremote.html).

### probe-rs `[R]`

```powershell
irm https://github.com/probe-rs/probe-rs/releases/latest/download/probe-rs-tools-installer.ps1 | iex
```

This runs a script from the internet, so read it first if you prefer. See the
[probe-rs install guide](https://probe.rs/docs/getting-started/installation/).

### OpenOCD `[R]`

The server finds the global xPack install:

```powershell
npm install --location=global xpm@latest
xpm install @xpack-dev-tools/openocd@latest --global --verbose
```

`winget install xpack-dev-tools.openocd-xpack` is also available, but its install
folder was not confirmed, so you may need `OPENOCD_PATH`. See the
[xPack OpenOCD guide](https://xpack-dev-tools.github.io/openocd-xpack/docs/install/).

The server's STM32 tools do not use OpenOCD; they use STM32CubeProgrammer.
ESP-IDF's OpenOCD is searched before the STM32CubeIDE copy, so the doctor may report
that one if you have both.

## 4. Install USB drivers

Boards with a USB-to-serial chip need that chip's driver. In Device Manager, a
device with a warning icon, or one under "Other devices", usually means it is
missing.

| Chip or device | Common on | Driver |
| --- | --- | --- |
| CH340, CH341, CH343, CH9102 | Uno clones, ESP32 boards, NodeMCU | [WCH CH34x](https://www.wch-ic.com/downloads/CH341SER_EXE.html) |
| CP210x | ESP32 DevKitC, NodeMCU | [Silicon Labs](https://www.silabs.com/developer-tools/usb-to-uart-bridge-vcp-drivers) |
| FTDI | Older Nanos, JTAG adapters | [FTDI VCP](https://ftdichip.com/drivers/vcp-drivers/) |
| ST-Link | Nucleo, Discovery | [STSW-LINK009](https://www.st.com/en/development-tools/stsw-link009.html) |
| J-Link | nRF DKs | [SEGGER](https://www.segger.com/downloads/jlink/) |

Unplug and replug the board after installing a driver. If the warning stays,
uninstall the device in Device Manager, tick the option to delete its driver, and
replug it.

Genuine Arduino boards, native USB on ESP32-S3, C3 and C6, and a running Pico use
the operating system's own drivers.

### Zadig and WinUSB `[R]`

Some tools need the WinUSB driver, which you install with
[Zadig](https://zadig.akeo.ie/) (`winget install akeo.ie.Zadig`).

- **RP2040 with picotool:** to use `picotool` in BOOTSEL mode, select
  `RP2 Boot (Interface 1)` and `WinUSB`. RP2350 does not need this.
- **probe-rs:** keep the official drivers for ST-Link, and use WinUSB for FTDI. For
  J-Link, set WinUSB in J-Link Configurator. See the
  [probe setup guide](https://probe.rs/docs/getting-started/probe-setup/).

WinUSB replaces the vendor driver, so the vendor's own tools may stop working with
that device. Only change the device you intend to.

## 5. Register the server with a client

The server name must be `embedded-mcp`, with a hyphen. Project folders must be listed
before build or flash tools will run; separate several with `;`.

Many clients start servers without a shell, and on Windows `npx` and global npm
commands are `.cmd` files. The form below avoids that by running `node` directly.

Find the global folder with `npm root -g`. For Claude Desktop, edit
`%APPDATA%\Claude\claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "embedded-mcp": {
      "command": "node",
      "args": ["C:\\Users\\you\\AppData\\Roaming\\npm\\node_modules\\embedded-mcp\\dist\\index.js"],
      "env": {
        "EMBEDDED_MCP_PROJECT_ROOTS": "C:\\Users\\you\\firmware"
      }
    }
  }
}
```

For a source build, point `args` at `dist\index.js` in your clone. Fully quit and
restart the client after editing.

For Claude Code:

```powershell
claude mcp add embedded-mcp --env EMBEDDED_MCP_PROJECT_ROOTS=C:\Users\you\firmware -- node C:\Users\you\AppData\Roaming\npm\node_modules\embedded-mcp\dist\index.js
```

Once the package is published, the `npx` form works through `cmd`:

```json
{ "command": "cmd", "args": ["/c", "npx", "-y", "embedded-mcp"] }
```

Other clients are in [docs/clients.md](../clients.md).

## 6. Check it worked

Ask your client to run `embedded_doctor`, or run `--doctor` yourself. You want to see
your toolchains found, your project folder configured and your board listed.

## WSL

You do not need WSL. The server runs natively on Windows and reaches COM ports
directly. If you do want it inside WSL, see
[WSL2 in the Linux guide](linux.md#wsl2).
