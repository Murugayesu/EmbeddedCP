# UF2 fixtures

## `real/`: real bytes, cut down

Blocks copied unmodified from official downloads, kept small on purpose. Because they
are cut down they are incomplete images, and the validator rightly reports them as
truncated. `blink-universal.sampled.uf2` keeps blocks 0, 1, 1025 to 1028, 2042, 2043
and 2044 of the original, in order, which preserves its interleaving.

| Fixture | Source file | SHA-256 of the full download | Bytes |
| --- | --- | --- | --- |
| `RPI_PICO-v1.25.0.head8.uf2` | micropython.org `RPI_PICO-20250415-v1.25.0.uf2` | `e0c40eacf1afc550a6add74888c48bb981b28788a6d75a62a0e2444e997b9864` | 667648 |
| `RPI_PICO2-v1.25.0.head8.uf2` | micropython.org `RPI_PICO2-20250415-v1.25.0.uf2` | `c557a32170bda75404f65a7376d9dce42b74c3c1c847b008065dceb532cd4699` | 648704 |
| `RPI_PICO2-RISCV-v1.25.0.head8.uf2` | micropython.org `RPI_PICO2-RISCV-20250415-v1.25.0.uf2` | `ddaa5b74a11f2285dc0005dfddb879813bb309e74df263a57edcc6e120f54aef` | 816128 |
| `blink-universal.sampled.uf2` | datasheets.raspberrypi.com `soft/blink.uf2` | `d1e68082a74d3ffac56bc45b1e2df05810704f2cf7b32d2b0e2519b7dffcfee6` | 1047040 |

`test/unit/adapters/pico/uf2-real-files.test.ts` runs the validator over complete
downloads when `EMBEDDED_MCP_UF2_DIR` names a folder holding them. Those files are
parsed as data and are not committed.

## `info/`: `INFO_UF2.TXT` contents

| File | Provenance |
| --- | --- |
| `rp2040-bootrom.txt` | Byte-exact: `bootrom/info_uf2.txt` in raspberrypi/pico-bootrom-rp2040 |
| `rp2350-bootrom.txt` | Assembled from the template in `src/nsboot/info_uf2_txt.h` and the defaults in `usb_virtual_disk.c`, raspberrypi/pico-bootrom-rp2350 |
| `samd21-spec-example.txt` | The example in the UF2 specification |
| `nrf52840-handwritten.txt` | Hand-written in the Adafruit bootloader's shape; not read from a board |
| `esp32s3-handwritten.txt` | Hand-written in TinyUF2's shape; not read from a board |

None of these was read from a real drive.

## `mount/`: macOS `mount` output

| File | Provenance |
| --- | --- |
| `darwin-stock-autofs.synthetic.txt` | Synthetic. Written by hand in the shape of stock macOS `mount` output, which lists the `map auto_home` and `map -hosts` autofs entries. [R] The `map <name> on <path> (autofs, ...)` form is from the `automount(8)` documentation and public bug reports, and the option lists are from memory of it. Nothing here was captured from a Mac, and the `msdos` line is invented. |

## `uf2families.json`

An unmodified copy of `utils/uf2families.json` from microsoft/uf2, read on 2026-10-31.
`src/adapters/pico/families.ts` is generated from it, and a test keeps them in step.
