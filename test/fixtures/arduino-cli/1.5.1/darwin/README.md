# arduino-cli 1.5.1 on macOS

Most files here are real captures with serial numbers redacted to `<SERIAL>` and e-mail
addresses removed, or replaced with `[address removed]`; names with `.synthetic` were not
seen in the wild. In `board-list-no-board.json`, two Bluetooth accessory names were replaced
with `BluetoothHeadset-A` and `BluetoothHeadset-B`, as in `test/fixtures/os/darwin/`, and
nothing else was changed.

| File | What it is |
| --- | --- |
| `lib-search-provides-*.json`, `lib-search-name-*.json` | Real, captured 2026-11-01 from the library index of that day: `lib search --omit-releases-details --json` with `provides:Servo.h`, `name:Servo`, `provides:LiquidCrystal_I2C.h`, `name:LiquidCrystal name:I2C` (one argument), `provides:DHT.h` and `name:DHT`. Author names are the index's own public data. E-mail addresses are removed from `author` and `maintainer`, and replaced in prose, so these files are not byte-exact. |
| `lib-search-servo.json` | Real, with e-mail addresses removed in the same way, so also not byte-exact. |
| `board-list-uno-and-c3.synthetic.json` | `board list --json` with an UNO on `/dev/cu.usbmodem11301` and an ESP32-C3 (native USB, VID 303a PID 1001) on `/dev/cu.usbmodem101`, which arduino-cli identifies as `esp32:esp32:esp32_family`. Written by hand in the shape of `board-list-two-unos.synthetic.json` from what a coordinator reported seeing on that desk; the display name and exact property set are assumed, and the serial is a placeholder. |
| `upload-esp32c3-stub-silent.synthetic.stderr.json` | `upload --json` failing on the XIAO ESP32-C3 (native USB) while it ran MicroPython. Synthetic from observation: arduino-cli's `exit status 2` envelope was seen, and esptool's `Unable to verify flash chip connection (No serial data received.)` is the text the same board produced under `esp_flash`. The surrounding esptool progress lines, its version and the port name are filler. |
