# ssh and scp fixtures

## Real captures

Recorded on Windows 11 from two real clients, saved directly to the files:

- `9.7p1-git/win32/`: `OpenSSH_9.7p1, OpenSSL 3.2.1 30 Jan 2024`, from Git for Windows.
- `9.5p1-windows/win32/`: `OpenSSH_for_Windows_9.5p1, LibreSSL 3.8.2`, from
  `C:\Windows\System32\OpenSSH`.

| File | How it was produced |
| --- | --- |
| `version.stderr.txt` | `ssh -V` |
| `scp-usage.stderr.txt` | `scp` with no arguments, exit 1 |
| `closed-port.stderr.txt` | `ssh -o BatchMode=yes -o ConnectTimeout=4 -p 1 -T -- pi@127.0.0.1 true` |
| `proxycommand-with-dashes.stderr.txt` | `ssh -o BatchMode=yes -o ConnectTimeout=3 -- '-oProxyCommand=whoami' true` |
| `unknown-host.stderr.txt` | BatchMode against a loopback sshd, with an empty known-hosts file |
| `needs-password.stderr.txt` | BatchMode against the same sshd, with no key it accepts |
| `changed-host-key.stderr.txt` | The same sshd, with a different key recorded. Git client only |

The loopback sshd was Git for Windows' `sshd.exe`, bound to 127.0.0.1 with throwaway
keys. Each client was given its own known-hosts file, so the real one was not read or
written. In `changed-host-key.stderr.txt` the paths and the fingerprint are redacted.

## `rpi-info/`: hand-written

Every file here is hand-written from Raspberry Pi's documentation, as indicated by
the `.handwritten.txt` suffix. No Raspberry Pi has been used, so each is `[R]`.

The script that produces this format did run for real, over ssh to that loopback
sshd on Git's `sh`. That proves the script and the section format, but not what a Pi
reports. `vcgencmd`, `/proc/device-tree/model`, I2C and SPI nodes were all absent.
