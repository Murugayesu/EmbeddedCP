# probe-rs fixtures

**Nothing in this directory is a real capture. probe-rs has never been run for
this project.** It was not on the machine, and fetching and running release
binaries was not permitted.

Every file ending `.synthetic.txt` is hand-written from the probe-rs source on its
master branch, read in October 2026. A passing test against these files shows that
the parser agrees with how the source was read, nothing more. A real run may
differ, especially on an older release.

| File | Written from |
| --- | --- |
| `version.synthetic.txt` | Memory of clap's version line. Not in the source read; the weakest file here |
| `list-none.synthetic.txt` | `cmd/list.rs`: `println!("No debug probes were found.")` |
| `list-one-stlink.synthetic.txt`, `list-three-probes.synthetic.txt` | `cmd/list.rs` (`[{num}]: {link}{marker}`, marker ` (inaccessible)`) and `DebugProbeInfo`'s `Display` in `probe/mod.rs` (`{} -- {:04x}:{:04x}`, `-{}`, `:{} ({})`). The probe names and serials are invented |
| `list-older-format.synthetic.txt` | Memory of output from early releases; `parse.ts` keeps it as a tolerated older shape |
| `info-detected.synthetic.txt` | `cmd/info.rs` format strings |
| `download-finished.stderr.synthetic.txt` | `util/flash.rs`: `"     {} in {:.02}s"` with `Finished`, on stderr, without its colour codes |

Replace these with real captures once probe-rs is installed, but read the warning
below first. Only `probe-rs --version` and `probe-rs list` are safe to run casually.
`list` enumerates USB without attaching to a target. Do not run `info`, `download`
or `reset` to capture output unless you mean to touch the attached board, and never
without naming the probe.

There is no JSON mode. `--format` was renamed `--binary-format` in 0.27 and selects
the image format, not the output format, and `list`, `info`, `download` and `reset`
print text.

`source-2026-10/any/list-esp-usb-jtag-mac.synthetic.txt` is synthetic: the line shape of
`list-one-stlink.synthetic.txt` with the MAC-formatted serial that probe-rs 0.32 was seen
printing for an Espressif USB-JTAG probe on real hardware. The serial is a placeholder, not
the real board's; the probe name and driver label are assumed.

`source-2026-10/any/reset-method-rejected.stderr.synthetic.txt` is clap's usual wording for an
unknown flag, written by hand (the usage line is abbreviated), after `probe_reset` with
`method: core` failed on probe-rs 0.32.0 with an empty-looking TOOL_FAILED. That `reset` has no
`--method` in 0.32.0 was read from the v0.32.0 source, not run; the real stderr was not captured.
