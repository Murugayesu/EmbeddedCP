# Telemetry fixtures

Every file here is SYNTHETIC, written by hand to resemble real sketch output, except
the real captures below and the banner lines in `esp32c3-boot-then-csv.txt`, which are
copied from one of them. Lines end in CRLF, as `Serial.println` produces, and
`.gitattributes` keeps them byte-exact.

## The real captures

`uno-reset-noise.txt` is an Arduino UNO R3 running the `AnalogTelemetry` sketch, read as
raw bytes at 115200 baud after a DTR reset on 2026-11-01. It opens with 263 bytes of
noise, then `a0:381 a1:326 up:0.1` with no terminator between them, then
`a0:339 a1:328 up:0.2` and `a0:327 a1:323 up:0.3`, each CRLF-terminated, all three taken as
bytes from the capture. The stream went on, and nothing has been added. The noise holds
no CR or LF and is not valid UTF-8. It repeats exactly every 128 bytes, because it is
the sketch's own output framed at the wrong rate while the UART settles after the reset.
The first reading therefore shares a line with the noise and is lost to the log, and the
parser locks on the second and third.

`esp32c3-boot-analog-telemetry.txt` is a Seeed XIAO ESP32-C3 running the
`AnalogTelemetry` sketch, read over serial at 115200 baud after a DTR/RTS reset on
2026-11-01, with CRLF line endings. It holds the ROM banner and the two telemetry lines
that followed it, and nothing has been added: the stream went on at 10 Hz. The lines
were transcribed from the session log, not saved as bytes from the port.

The first telemetry line follows `entry` with no blank line between them. `Saved PC:`
appears only on this kind of reset. After a power-on the same banner reads
`rst:0x1 (POWERON)`, which was seen but is not captured here.

## All the files

| File | What it holds |
| --- | --- |
| `csv-bare.txt` | Rows of `512,3.3,21.5` with no header. |
| `csv-header.txt` | A header row, then rows. |
| `plotter-labelled.txt` | `label:value` pairs mixing tab, space and comma separators, and a label containing a space. |
| `labelled-equals.txt` | `temp=21.5,hum=40` style. |
| `json-lines.txt` | ArduinoJson style one-line objects, including a string and a boolean field. |
| `esp32c3-boot-analog-telemetry.txt` | REAL: see above. |
| `esp32c3-boot-then-csv.txt` | The real ESP32-C3 banner, followed by a synthetic `Free heap` line, header and data, to cover a banner running straight into CSV. |
| `uno-reset-noise.txt` | REAL: see above. Binary, so open it with a hex viewer. |
| `mixed-log.txt` | CSV rows interleaved with text log lines. |
| `nan-and-ovf.txt` | Rows containing `nan`, `inf`, `-inf`, `ovf` and an empty field. These spellings come from reading `Print.cpp` and the C `printf` rules, not from a board; `src/core/telemetry/units.ts` says which is which. |
| `alternating-labels.txt` | `temp:` and `hum:` on alternate lines after a text line, the way an ordinary sketch prints two readings. No two neighbouring lines match, so only the repeating cycle shows it is telemetry. |
| `event-log.txt` | An event log whose lines look labelled and numeric: distinct labels, and repeated labels in no repeating order. It must stay log lines. |
| `units.txt` | Synthetic labelled lines with trailing units (`21.5 C`, `21.7C`, `40 %`), interleaved with `Free heap: 12345 bytes` and `2 sensors found`, which must stay log lines. |
