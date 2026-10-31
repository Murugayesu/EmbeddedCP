# mpremote fixtures

`1.29.0/win32/`, recorded on Windows 11 with mpremote 1.29.0 from PyPI.

**None of these files came from a MicroPython board.** The firmware side of every
file is either a simulator or hand-written, as listed below.

Three kinds of file:

## Real tool output

| File | Command |
| --- | --- |
| `help.stdout.txt` | `mpremote --help`, saved directly to the file |
| `version.stdout.txt` | `mpremote version`, transcribed from the terminal |
| `devs.stdout.txt` | `mpremote devs`, transcribed. The serial number is redacted and the list is shortened |
| `missing-port.stderr.txt` | `mpremote connect COM99 exec "print(1)"`, transcribed. COM99 was absent from `devs` |

## `sim-*`: real mpremote, simulated device

Real mpremote 1.29.0 talking over `socket://127.0.0.1` to a raw REPL simulator
written for this purpose and run with CPython. That simulator was never MicroPython.
These files show what mpremote itself prints and which stream it uses. They show
nothing about firmware behaviour. They were transcribed from the terminal, with local
paths replaced by `C:/project` and `C:\tools\venv`, and the middle of
`sim-silent-device.stderr.txt` shortened.

They cannot be regenerated on the original machine: mpremote is no longer run there,
because real boards are attached and `connect auto` once opened one by mistake. Line
endings are normalised to LF, so the real CRLF behaviour is not captured. The parsers
accept both.

## `*.handwritten.txt`: from documentation

Written by hand from the MicroPython and CircuitPython documentation and never seen
from a device. `run-traceback.handwritten.txt` puts the outermost frame first, as
MicroPython's source does [R]. The simulator printed its frames the other way round,
so its traceback output was not used.

`info-rp2040.handwritten.txt` is what the `mpy_info` script is expected to print [R].
That script compiles under CPython and has never run on real MicroPython.
