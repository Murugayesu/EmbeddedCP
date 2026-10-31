"""Regenerates src/adapters/stm32/device-table.ts from CubeProgrammer's own database.

The Data_Base XML files that ship with STM32CubeProgrammer are the source of
truth for device ids, flash layouts and sector codes. They are read here, never
modified, and only the compact table is committed: ST's files are not ours to
redistribute. Run it with the install's Data_Base directory, after upgrading
STM32CubeProgrammer, then run `npx biome check --write src/adapters/stm32`:

  python -I gen-device-table.py "<install>/Data_Base" "<version>" > device-table.ts

Layouts are reduced to what the adapter needs. Sizes are summed from the sector
fields rather than read from the `Parameters` size attribute, because that
attribute has typos in the database (0x433 claims 0x800000 for a 512 KB part).
"""

import glob
import os
import sys
import xml.etree.ElementTree as ET


def num(text):
    return int(text.strip(), 16)


def rdp_scheme(device):
    """Which of the option-byte encodings this device uses, from its own value table."""
    values = set()
    names = set()
    for bit in device.iter("Bit"):
        name = (bit.findtext("Name") or "").strip().upper()
        if name in ("RDP", "RDP_LEVEL", "PRODUCT_STATE"):
            names.add(name)
            for val in bit.iter("Val"):
                values.add((val.get("value") or "").strip().upper().replace("0X", "0x"))
    if "PRODUCT_STATE" in names:
        return "ps"
    if "RDP_LEVEL" in names:
        return "c5"
    if "0xABACABAD" in values:
        return "wb0"
    if "0x55" in values or "0xDC" in values:
        return "tz"
    if "0xA5" in values:
        return "f1"
    if values:
        return "aa"
    return "-"


def layouts(device):
    found = []
    eeprom = False
    for peripheral in device.iter("Peripheral"):
        if (peripheral.findtext("Name") or "").strip() != "Embedded Flash":
            continue
        for config in peripheral.findall("Configuration"):
            org = (config.findtext("Organization") or "Single").strip()
            fields = []
            for bank in config.findall("Bank"):
                for field in bank.findall("Field"):
                    p = field.find("Parameters")
                    code = int((p.get("name") or "sector0").strip().replace("sector", "") or 0)
                    if code > 60000 or (bank.get("name") or "").startswith("EEPROM"):
                        eeprom = True
                        continue
                    fields.append((code, num(p.get("address")), num(p.get("occurrence")), num(p.get("size"))))
            if fields:
                found.append(("D" if org == "Dual" else "S", tuple(fields)))
    unique = []
    for layout in found:
        if layout not in unique:
            unique.append(layout)
    # A TrustZone-secure view of the same flash is the same sectors at 0x0Cxxxxxx.
    non_secure = {(o, tuple((c, a, n, s) for c, a, n, s in f)) for o, f in unique}
    kept = []
    for org, fields in unique:
        rebased = tuple((c, a - 0x04000000 if a >= 0x0C000000 else a, n, s) for c, a, n, s in fields)
        if rebased != fields and (org, rebased) in non_secure:
            continue
        kept.append((org, fields))
    return kept, eeprom


def encode(layout):
    org, fields = layout
    return org + ":" + ",".join(f"{c}@{a:X}:{n}x{s:X}" for c, a, n, s in fields)


def main():
    db, version = sys.argv[1], sys.argv[2]
    rows = {}
    for path in sorted(glob.glob(os.path.join(db, "STM32_Prog_DB_*.xml"))):
        device = ET.parse(path).getroot().find("Device")
        device_id = num(device.findtext("DeviceID"))
        if device_id in rows:
            continue  # 0x485 has a second file for its SWV variant
        found, eeprom = layouts(device)
        flags = ("e" if eeprom else "") + ("m" if device.findtext("Type") == "MPU" else "")
        rows[device_id] = "|".join(
            [
                f"{device_id:03X}",
                device.findtext("Series").strip(),
                device.findtext("Name").strip().replace("|", "/"),
                device.findtext("CPU").strip(),
                rdp_scheme(device),
                flags or "-",
                ";".join(encode(l) for l in found) or "-",
            ]
        )
    print("/**")
    print(" * Generated from STM32CubeProgrammer's Data_Base files; do not edit by hand.")
    print(" *")
    print(" * Regenerate with test/fixtures/stm32cubeprogrammer/tools/gen-device-table.py.")
    print(" * One device per line: id|series|name|cpu|rdp|flags|layouts, where a layout is")
    print(" * `S|D:` (single or dual bank) then comma-separated")
    print(" * `firstCode@hexAddress:countxhexSize` runs, with layouts separated by `;`.")
    print(" * Flags: e = has EEPROM, m = MPU. `-` means none.")
    print(" */")
    print()
    print(f"export const DEVICE_TABLE_SOURCE = 'STM32CubeProgrammer {version}';")
    print()
    print("export const RAW_DEVICE_TABLE = `")
    for key in sorted(rows):
        print(rows[key])
    print("`;")


main()
