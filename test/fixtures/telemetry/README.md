# Telemetry fixtures

Every file here is SYNTHETIC. They were written by hand to resemble real sketch
output and were not captured from a board. Lines end in CRLF, as `Serial.println`
produces, and `.gitattributes` keeps them byte-exact.

| File | What it holds |
| --- | --- |
| `csv-bare.txt` | Rows of `512,3.3,21.5` with no header. |
| `csv-header.txt` | A header row, then rows. |
| `plotter-labelled.txt` | `label:value` pairs mixing tab, space and comma separators, and a label containing a space. |
| `labelled-equals.txt` | `temp=21.5,hum=40` style. |
| `json-lines.txt` | ArduinoJson style one-line objects, including a string and a boolean field. |
| `esp32c3-boot-then-csv.txt` | An ESP32-C3 ROM boot banner, a `Free heap` line, a header, then data. The banner is written from memory of the format, not copied from a device. |
| `mixed-log.txt` | CSV rows interleaved with text log lines. |
| `nan-and-ovf.txt` | Rows containing `nan`, `inf`, `-inf`, `ovf` and an empty field. |
| `alternating-labels.txt` | `temp:` and `hum:` on alternate lines after a text line, the way an ordinary sketch prints two readings. No two neighbouring lines match, so only the repeating cycle shows it is telemetry. |
| `event-log.txt` | An event log whose lines look labelled and numeric: distinct labels, and repeated labels in no repeating order. It must stay log lines. |
| `units.txt` | Synthetic labelled lines with trailing units (`21.5 C`, `21.7C`, `40 %`), interleaved with `Free heap: 12345 bytes` and `2 sensors found`, which must stay log lines. |
