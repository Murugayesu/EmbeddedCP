# macOS setup

Everything needed to run `embedded-mcp` on a Mac, Apple silicon or Intel. If
something fails, see [troubleshooting](../troubleshooting.md).

## How far this guide has been tested

`[R]` means read from vendor documentation or this repository's source, not run.

The project's software checks have run on an Apple-silicon Mac with macOS 27.2,
Node 22.14 and `arduino-cli` 1.5.1: lint, typecheck, build, the unit and package tests,
the MCP protocol tests and the Arduino integration tests. `arduino-cli` was found at
`/opt/homebrew/bin/arduino-cli` with `PATH` unset, and the USB probe identified a real
ESP32-C3. Hardware results are in the [board list](../boards.md).

**The steps in this guide were not followed from scratch**, because that Mac was already
set up. Treat them all as `[R]`. An Intel Mac and older macOS releases have not been tried.

## 1. Install Node.js 22 or newer

```bash
brew install node@24
```

Versioned Homebrew formulas are not linked into `/opt/homebrew/bin`, so note the full
path, which is `/opt/homebrew/opt/node@24/bin/node` on Apple silicon. CI is configured to
test Node 22 and 24, and Node 26 in the unit and MCP smoke jobs.
`brew install node` also works but installs a newer major version.

You can also use the [official installer](https://nodejs.org/en/download).

If you use `nvm`, desktop apps will not find its `node`, because they do not read
your shell profile. Use the full path to `node` when you register the server.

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

If serial tools fail to load after installing, look for an `os=` or `cpu=` line in
`~/.npmrc`. It makes npm fetch binaries for the wrong platform.

## 3. Install the toolchains you need

You only need the ones for your boards. Desktop apps do not see paths exported in
`.zshrc`, so the server also searches the usual install locations. If a tool is
installed somewhere else, set the variable in the last column.

| Tool | Used for | Install | Path setting |
| --- | --- | --- | --- |
| arduino-cli | Arduino and Arduino-core boards | `brew install arduino-cli` | `ARDUINO_CLI_PATH` |
| ESP-IDF | ESP32 family | `brew install eim`, then `eim install` | `IDF_PATH` |
| STM32CubeProgrammer | STM32 flashing | [ST installer](https://www.st.com/en/development-tools/stm32cubeprog.html) | `STM32_PROGRAMMER_CLI_PATH` |
| PlatformIO | Many boards | `brew install platformio` | `PIO_PATH` |
| picotool | Raspberry Pi Pico | `brew install picotool` | `PICOTOOL_PATH` |
| mpremote | MicroPython boards | `pipx install mpremote` | `MPREMOTE_PATH` |
| probe-rs | Debug probes | Homebrew, below | `PROBE_RS_PATH` |
| OpenOCD | Debug probes | `brew install open-ocd` | `OPENOCD_PATH` |

### arduino-cli

Installing Arduino IDE 2.x is also enough, because the server finds the copy inside
`Arduino IDE.app`. See the
[Arduino CLI install page](https://arduino.github.io/arduino-cli/latest/installation/).

### ESP-IDF

```bash
brew install libgcrypt glib pixman sdl2 libslirp dfu-util cmake python
brew tap espressif/eim
brew install eim
eim install
```

For the graphical installer, use `brew install --cask eim-gui`. See
[Espressif's macOS guide](https://docs.espressif.com/projects/esp-idf/en/stable/esp32/get-started/macos-setup.html).

The server reads EIM's registry at `~/.espressif/tools/eim_idf.json`, and also checks
the older default checkout at `~/esp/esp-idf`.

### STM32CubeProgrammer

Install it from ST; the download may ask you to sign in. ST's 2.23.0 documentation
lists macOS 15 and 26. The server looks in these places, for the Apple silicon build
and then the Intel build:

```text
/Applications/STMicroelectronics/STM32Cube/STM32CubeProgrammer/STM32CubeProgrammer.app/Contents/Resources/bin/STM32_Programmer_CLI
/Applications/STMicroelectronics/STM32Cube/STM32CubeProgrammer/STM32CubeProgrammer.app/Contents/MacOs/bin/STM32_Programmer_CLI
```

`MacOs` is spelled that way in ST's installer. For headless builds, the server looks
for STM32CubeIDE at `/Applications/STM32CubeIDE.app`.

### PlatformIO

`brew install platformio` puts `pio` in Homebrew's `bin` folder. The
[installer script](https://docs.platformio.org/en/latest/core/installation/methods/installer-script.html)
is the alternative:

```bash
curl -fsSL -o get-platformio.py https://raw.githubusercontent.com/platformio/platformio-core-installer/master/get-platformio.py
python3 get-platformio.py
```

That installs into `~/.platformio/penv`, so set `PIO_PATH` to `pio` inside its `bin`
folder.

### picotool, mpremote and probe-rs

```bash
brew install picotool
brew install pipx
pipx install mpremote
brew tap probe-rs/probe-rs
brew install probe-rs
```

See the [picotool repository](https://github.com/raspberrypi/picotool), the
[mpremote documentation](https://docs.micropython.org/en/latest/reference/mpremote.html)
and the [probe-rs install guide](https://probe.rs/docs/getting-started/installation/).

### OpenOCD

`brew install open-ocd` is found at `/opt/homebrew/bin/openocd` or
`/usr/local/bin/openocd`. The
[xPack build](https://xpack-dev-tools.github.io/openocd-xpack/docs/install/) in
`~/Library/xPacks` is also searched.

The server's STM32 tools do not use OpenOCD; they use STM32CubeProgrammer. ESP-IDF's
copy under `~/.espressif` is searched after the Homebrew locations.

## 4. USB drivers and permissions

### Allow the accessory

On Apple silicon laptops, macOS asks before a new USB accessory can connect. If you
choose not to allow it, no serial port appears. Unplug the board, replug it and accept
the prompt. The setting is under **System Settings > Privacy & Security > Accessories**.
See [Apple's guide](https://support.apple.com/en-us/102282).

### Serial drivers

Try the board before installing anything, because recent macOS versions already
include drivers for these chips.

| Chip | Needs a driver? | If it does not work |
| --- | --- | --- |
| FTDI | No, included | [FTDI VCP](https://ftdichip.com/drivers/vcp-drivers/) |
| CP210x | Usually not on recent macOS | [Silicon Labs](https://www.silabs.com/developer-tools/usb-to-uart-bridge-vcp-drivers) |
| CH340, CH341, CH343, CH9102 | Usually not on recent macOS | [WCH for macOS](https://www.wch-ic.com/downloads/CH34XSER_MAC_ZIP.html) |

Debug probes need no driver according to the
[probe-rs setup guide](https://probe.rs/docs/getting-started/probe-setup/).

An old third-party kernel extension can claim a device. Remove stale Silicon Labs,
FTDI or WCH extensions from `/Library/Extensions` and restart.

### Port names

A board appears twice, as `/dev/cu.usbserial-X` and `/dev/tty.usbserial-X`. Use the
`cu` name; the server treats both as the same port and prefers it.

### Project folders

macOS blocks apps from Desktop, Documents and Downloads until you allow them. If a
project in one of those reports "permission denied", either grant your MCP client
access under **System Settings > Privacy & Security > Files and Folders**, or move the
project to a folder such as `~/Projects`.

## 5. Register the server with a client

The server name must be `embedded-mcp`, with a hyphen. Project folders must be listed
before build or flash tools will run; separate several with `:`.

Desktop apps may not find `node` on `PATH`, so use full paths. Find them with:

```bash
which node
npm root -g
```

For Claude Desktop, edit
`~/Library/Application Support/Claude/claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "embedded-mcp": {
      "command": "/opt/homebrew/opt/node@24/bin/node",
      "args": ["/path/from/npm-root-g/embedded-mcp/dist/index.js"],
      "env": {
        "EMBEDDED_MCP_PROJECT_ROOTS": "/Users/you/Projects/firmware"
      }
    }
  }
}
```

Replace `command` with the output of `which node`, and start `args` with the output of
`npm root -g`. For a source build, point `args` at `dist/index.js` in your clone. Fully quit and restart the client after editing. Logs are written to
`~/Library/Logs/Claude/mcp-server-embedded-mcp.log`.

For Claude Code, which starts from your terminal:

```bash
claude mcp add embedded-mcp --env EMBEDDED_MCP_PROJECT_ROOTS="$HOME/Projects/firmware" \
  -- node "$(npm root -g)/embedded-mcp/dist/index.js"
```

Once the package is published, `npx -y embedded-mcp` also works wherever `npx` is
found. Other clients are in [docs/clients.md](../clients.md).

## 6. Check it worked

Ask your client to run `embedded_doctor`, or run `--doctor` yourself. You want to see
your toolchains found, your project folder configured and your board listed.
