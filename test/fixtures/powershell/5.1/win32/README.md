# PowerShell 5.1 fixtures, Windows

Output of the one query `windowsFileSystem` in `src/adapters/pico/runtime.ts` sends, with the
drive letter it was asked about:

```
powershell.exe -NoProfile -NonInteractive -Command "Get-CimInstance -ClassName Win32_LogicalDisk -Filter 'DeviceID=''C:'' AND DriveType<>4' | ForEach-Object FileSystem"
```

Windows PowerShell 5.1.26100 on Windows 11 (x64), run as a standard user, not elevated, on
9 Nov 2026, started from Node with an argument array as the server's runner does. Stdout only,
byte for byte. Every real capture exited 0 with nothing on stderr.

| File | Source | Drive |
| --- | --- | --- |
| `filesystem-c-ntfs.txt` | Real capture | `C:`, the fixed system disk |
| `filesystem-c-ntfs-constrained.txt` | Real capture, the same query in Constrained Language Mode | `C:` |
| `filesystem-no-volume.txt` | Real capture: empty | `Q:`, a letter with nothing mounted |
| `filesystem-fat32.synthetic.txt` | Hand-written | A FAT32 removable drive |

Constrained Language Mode was set inside that one PowerShell process by prefixing
`$ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage'; ` to the command, which
is the mode WDAC and AppLocker policies impose. The .NET `DriveInfo` query this replaced fails
there with "Cannot create type. Only core types are supported in this language mode."

No removable drive and no network drive were attached. The FAT answer is written from the
documentation of `Win32_LogicalDisk.FileSystem`, which names `FAT`, `FAT32` and `exFAT` as it
does `NTFS`. That a network drive (`DriveType` 4) prints nothing is also read, not run. The
adapter's use of this query stays [R] until a UF2 drive has been read through it.
