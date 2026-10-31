# Arduino IDE 2.3.10 on Windows 11

Recorded for the Arduino IDE companion tools (`arduino_ide_status`,
`arduino_sketch_write`), whose parsers are tested against these files.

- Arduino IDE `2.3.10` at `C:\Program Files\Arduino IDE` (a second, per-user
  2.3.6 install at `%LOCALAPPDATA%\Programs\Arduino IDE` was present too)
- arduino-cli `1.5.1` (commit `01f3d4f2b`) at `C:\Program Files\Arduino CLI`
- Windows 11 Pro 22621, Indian-locale digit grouping (`1,68,868 K`)
- Redacted: the Windows user name is `User Name` (`User%20Name` inside URIs, so
  the encoded space is still exercised) and `<HOST>\<USER>` in tasklist's
  user column. Personal project folders in `recent-sketches.json` and
  `recentworkspace.json` are renamed `sketch_project_a` to `sketch_project_d`, and
  this is why those two files are not byte-exact. Nothing else was changed.

## Recorded from the real system

| File | Source | Notes |
| --- | --- | --- |
| `tasklist-v-ide-running.stdout.csv` | `%SystemRoot%\System32\tasklist.exe /V /FO CSV /NH /FI "IMAGENAME eq Arduino IDE.exe"`, spawned with an argv array (no shell), exit 0, stdout | Eleven Electron processes, one IDE window open. Only the main process carries a title, `<sketch> \| Arduino IDE <version>`; helpers say `N/A`. Took about 250 ms. |
| `tasklist-v-serial-monitor-running.stdout.csv` | the same with `IMAGENAME eq serial-monitor.exe`, while the IDE's Serial Monitor tab was open | `serial-monitor.exe` owns no window. Its port is not visible in the process list. |
| `tasklist-v-no-match.stdout.txt` | the same with an image name that is not running | "No match" is an `INFO:` line on **stdout** with exit code **0**, not empty output. |
| `recentworkspace.json` | `%USERPROFILE%\.arduinoIDE\recentworkspace.json` | `recentRoots`: sketch folder URIs, most recent first. The drive colon is encoded (`c%3A`), the letter lower case; one entry has `%20` and `%28`/`%29`. History, not the set of open windows. |
| `recent-sketches.json` | `%USERPROFILE%\.arduinoIDE\recent-sketches.json` | URI to last-opened epoch ms; some values are fractional. |
| `settings.json` | `%USERPROFILE%\.arduinoIDE\settings.json` | `"files.autoSave": "afterDelay"`, no `files.autoSaveDelay` (Theia's 1000 ms default applies [R]). |
| `package.excerpt.json` | `name` and `version` from `C:\Program Files\Arduino IDE\resources\app\package.json` | How the install is identified without starting the Electron app. |
| `board-attach.sketch.yaml` | `arduino-cli board attach -b arduino:avr:uno -p COM99 -l serial <sketch>` (arduino-cli 1.5.1) | The exact keys arduino-cli writes. |

## Behaviour established on this machine

- `Arduino IDE.exe --version` was **not** run: it is an Electron app and would
  open a window. The version comes from `package.json`.
- With `sketch.yaml` holding only `default_fqbn`, `arduino-cli compile <sketch>`
  (no `-b`) builds for that board.
- With `default_port: COM99` (not connected), `arduino-cli compile` fails with
  `Error getting port metadata: port not found: COM99 serial`, **even when
  `-b arduino:avr:uno` is passed**.
- `arduino-cli sketch new` refuses names that do not match "the first character
  must be alphanumeric or "_", the following ones can also contain "-" and ".".
  The last one cannot be "."", longer than 63 characters, and `con`, `COM1`,
  `lpt9`.
- `%APPDATA%\arduino-ide\config.json` has a `workspaces` list, but it held a
  different sketch from the one whose window was open: it is the
  restore-on-launch set, so it is not used.
- Launching `Arduino IDE.exe <sketch>\<sketch>.ino` (detached, argv only, no
  shell) while the IDE was running opened the sketch in a new window and the
  call returned in well under a second. Afterwards `tasklist /V` listed only
  the **new** window's title: with two windows open, one title is visible for
  the whole IDE.
- While a window shows a sketch, the IDE holds the sketch folder open: its
  files can be deleted, but removing the folder fails with `EBUSY` until that
  window is closed.

## Not verified here [R]

- Theia's "● " title prefix for unsaved editors was not observed; the parser
  accepts it but nothing relies on it.
- macOS paths (`/Applications/Arduino IDE.app/Contents/MacOS/Arduino IDE`,
  `.../Contents/Resources/app/package.json`, `~/.arduinoIDE`) are from the
  IDE's packaging and Theia's defaults, not seen on a test machine.
- Whether a second launch of a *different* install (2.3.6 while 2.3.10 runs) is
  handed to the running instance. The tools prefer the install whose version a
  window shows, so this is not relied on.
