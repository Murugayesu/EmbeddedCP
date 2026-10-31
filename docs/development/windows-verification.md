# Windows verification: telemetry, recording and the dashboard

Everything below is `[R]`, read but not run, on Windows. On macOS these features have run on a XIAO
ESP32-C3 and an UNO, and [What has been run](../telemetry.md#what-has-been-run) has the details. The
expected results here come from the code, and where a rule could be computed, such as which paths
count as absolute, it was computed with Node's `path.win32`. None of it has been seen on Windows.

Work down the list in order. Each item says what to do and what a pass looks like. If one fails,
keep the exact tool result or error, and move on unless the item says to stop.

| # | Item | Needs | Result |
| --- | --- | --- | --- |
| 1 | [Automated tests on NTFS](#1-automated-tests-on-ntfs) | Nothing | |
| 2 | [Firewall and loopback](#2-firewall-and-loopback) | Nothing | |
| 3 | [COM ports](#3-com-ports) | Board | |
| 4 | [File names on NTFS](#4-file-names-on-ntfs) | Board | |
| 5 | [Drives and paths](#5-drives-and-paths) | Board, second drive helps | |
| 6 | [Open files](#6-open-files) | Board, Excel helps | |
| 7 | [`openBrowser` through `cmd start`](#7-openbrowser-through-cmd-start) | Board | |
| 8 | [The token off the command line](#8-the-token-off-the-command-line) | Board | |
| 9 | [Edge and Chrome, not headless](#9-edge-and-chrome-not-headless) | Board | |
| 10 | [Reconnecting recovery](#10-reconnecting-recovery) | Board | |
| 11 | [A run past 250,000 samples](#11-a-run-past-250000-samples) | Board you can reflash | |
| 12 | [`nan`, `inf` and `ovf` from a board](#12-nan-inf-and-ovf-from-a-board) | Board you can reflash | |
| 13 | [CSV and JSON from a board](#13-csv-and-json-from-a-board) | Board you can reflash | |
| 14 | [Ending the server](#14-ending-the-server) | Board | |
| 15 | [A long unattended run](#15-a-long-unattended-run) | Board, an hour | |
| 16 | [Safari](#16-safari) | A Mac | |

## Setup

1. In your checkout, in PowerShell:

   ```powershell
   npm ci
   npm run build
   node dist\index.js --doctor
   ```

2. Make a folder for the runs, such as `C:\firmware\runs`, and register the server with
   `C:\firmware` as a project root. In PowerShell, for Claude Code:

   ```powershell
   claude mcp add embedded-mcp --env EMBEDDED_MCP_PROJECT_ROOTS=C:\firmware -- node C:\path\to\embedded-mcp\dist\index.js
   ```

3. Put `test/fixtures/sketches/AnalogTelemetry` on a board with `arduino_upload`. It prints
   `a0:861 a1:491 up:0.1` ten times a second at 115200 baud. Uploading replaces what is on the board,
   so use a test board.

The tool calls below show what to send. Asking your assistant in plain words works too, as long as
the arguments match. `COM13` stands for your port, and `session-1` for the id `serial_open` returns.

## 1. Automated tests on NTFS

```powershell
npx vitest run --project unit test/unit/core/telemetry test/unit/core/dashboard test/unit/tools
npm run test:mcp
```

These create real files, so this is the first real run of `createInsideRoots`, the file id check
behind it, and positional writes on NTFS.

**Pass:** no failures. One test, on deleting a folder during a recording, skips itself if Windows
refuses the delete. That skip is expected.

**If it fails:** a failure in `recorder.test.ts` or `telemetry-report.test.ts` means items 4 to 6
will probably fail too. Keep the output, and carry on so that you find them all at once.

## 2. Firewall and loopback

Open a session, then start the dashboard without a browser:

```json
{ "tool": "serial_open", "arguments": { "port": "COM13", "baud": 115200, "telemetry": true } }
{ "tool": "telemetry_dashboard", "arguments": { "action": "start", "sessionId": "session-1", "confirm": true } }
```

Take the port number from the returned URL, then:

```powershell
netstat -ano | findstr <port>
```

**Pass:** one `LISTENING` line, on `127.0.0.1:<port>`, and not on `0.0.0.0`. Windows Firewall shows
no prompt, because a loopback listener should not need one. If it does prompt, note the wording.

## 3. COM ports

```json
{ "tool": "port_list", "arguments": {} }
```

**Pass, listing:** your board appears as `COMn` with a USB chip or likely board, without opening it.

Do the rest with a port numbered 10 or above if you can, because Windows treats those differently
from `COM1` to `COM9`. Device Manager can change a port's number, under Port Settings, Advanced.

```json
{ "tool": "serial_open", "arguments": { "port": "COM13", "baud": 115200, "telemetry": true } }
{ "tool": "telemetry_read", "arguments": { "sessionId": "session-1", "waitMs": 3000 } }
```

**Pass, reading:** `parser` is `labelled`, the channels are `a0`, `a1` and `up`, and samples are
arriving.

Now open the same port again, with a different case:

```json
{ "tool": "serial_open", "arguments": { "port": "com13", "baud": 115200 } }
```

**Pass, case:** refused with `PORT_BUSY`. A second session must not open on the same device. The
same goes for the long form of the name, `"port": "\\\\.\\COM13"`.

Finally, unplug the board.

**Pass, unplug:** a dashboard page, if open, shows **Session error**, and `serial_read` reports the
disconnect. The server keeps running.

## 4. File names on NTFS

```json
{
  "tool": "serial_open",
  "arguments": {
    "port": "COM13",
    "baud": 115200,
    "telemetry": true,
    "label": "bench 3:rev2",
    "recordTo": "C:\\firmware\\runs",
    "confirm": true
  }
}
```

Let it run for 30 seconds, then stop it:

```json
{ "tool": "telemetry_stop", "arguments": { "sessionId": "session-1" } }
```

**Pass:**

- Both paths appear in the result, and both files exist:
  `C:\firmware\runs\bench_3_rev2-YYYYMMDDTHHMMSSZ.csv` and the same name ending `.html`. The colon
  and the space must not reach the file name, and the time is UTC.
- The CSV's first line is `t_ms,text,a0,a1,up,` followed by spaces, and it is 8,192 bytes:

  ```powershell
  (Get-Content C:\firmware\runs\bench_3_rev2-*.csv -TotalCount 1).Length
  ```

  That prints 8191, because the line ending is not counted.
- Rows are about 300, at 10 Hz for 30 seconds.

Repeat with `"label": "CON"`, a name Windows reserves.

**Pass:** the file is `CON-<stamp>.csv` and opens normally. The reserved name is only reserved
without the stamp, so this should be fine, but it is worth seeing once.

## 5. Drives and paths

Register two roots, separated by a semicolon, if you have a second drive. A USB stick will do:

```powershell
claude mcp add embedded-mcp --env "EMBEDDED_MCP_PROJECT_ROOTS=C:\firmware;D:\firmware" -- node C:\path\to\embedded-mcp\dist\index.js
```

Try each of these as `recordTo` on `telemetry_start`, with `confirm: true`:

| `recordTo` | Expected |
| --- | --- |
| `D:\firmware\runs` | Works, on the second drive |
| `C:/firmware/runs` | Works. Forward slashes are absolute on Windows |
| `c:\FIRMWARE\runs` | Works, because Windows paths ignore case. The files land in `C:\firmware\runs` |
| `runs` | Refused with `INVALID_ARGUMENT`: not absolute |
| `C:firmware\runs` | Refused with `INVALID_ARGUMENT`: relative to the drive's current folder |
| `.\runs` | Refused with `INVALID_ARGUMENT`: not absolute |
| `\firmware\runs` | Counts as absolute, on the server's current drive. It works only if that lands inside a root |
| `E:\elsewhere` | Refused with `PATH_NOT_ALLOWED`: outside every root |
| `\\server\share\runs` | Refused unless that share is a root. Note what happens if you have one |

**Pass:** each behaves as in the table, and nothing is ever written outside a root.

Then repeat item 4 on the USB stick if it is exFAT or FAT32. `createInsideRoots` compares file ids to
prove where a file is, and those file systems may not have stable ones.

**Pass:** a recording works there. If it fails with "moved while it was being created", that is a
real finding about these file systems. Keep the error.

## 6. Open files

Start a recording as in item 4, and leave it running through these steps.

1. Open the `.csv` in Notepad, then in Excel.
2. Rename the `.csv` in Explorer.
3. Try to delete the runs folder.

**Pass:**

- Opening the file in Excel does not stop the recording. `telemetry_read` shows no `WARNING:` line,
  and rows keep arriving. Excel may offer the file read-only, which is fine.
- Excel shows a blank column on the right. That is expected.
- The rename either is refused by Windows, or works and later rows go to the renamed file, with no
  new file at the old name. Both are fine. A second CSV appearing is a failure.
- If the folder delete is refused, nothing changes. If it works, the session stays open and a
  warning appears in the next `telemetry_read`.

The session must stay open and the server must keep running throughout.

## 7. `openBrowser` through `cmd start`

This has not launched a browser on any system. The server runs
`C:\Windows\System32\cmd.exe /d /c start "" <link>`.

```json
{ "tool": "telemetry_dashboard", "arguments": { "action": "start", "sessionId": "session-1", "confirm": true, "openBrowser": true } }
```

**Pass:**

- Your default browser opens on the chart, and the label shows **Live**.
- The result has `browser.opened: true` and the real URL as text.
- No console window is left behind.
- The address bar shows a path containing `/s/session-1/`, not `/go`. That proves the redirect ran.

**If it fails:** note what opened. If a console window appears with the URL as its title, the empty
title argument did not survive quoting, which is the likeliest failure here. The tool should still
succeed and return the URL, so open that by hand and carry on.

## 8. The token off the command line

With the page from item 7 open:

```powershell
Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match '127\.0\.0\.1' } | Select-Object Name, CommandLine | Format-List
```

**Pass:** nothing printed contains `/s/session-1/`. A line with `/go` is fine, and may not appear at
all.

Copy any `/go` link from that output, or from the tool result's `browser.display`, and use it again:

```powershell
curl.exe -i <the /go link>
```

**Pass:** `404`, with an empty body. The link works once. `curl.exe` is needed because `curl` alone
is a PowerShell alias.

## 9. Edge and Chrome, not headless

Every browser run so far was headless, so this is the first time a person looks at it. Do this in
Edge, then in Chrome if you have it. Open the returned URL by hand, and press F12 to see the console.

On the live page:

- [ ] The chart moves, and each channel shows its latest value.
- [ ] Hovering shows a crosshair and every channel's value.
- [ ] Each toggle hides a line, and the others keep their colours.
- [ ] The 10 s, 1 min and All windows work.
- [ ] Pause freezes the chart and counts what arrives, and Resume jumps back to live.
- [ ] Split channels gives each channel its own panel, and survives a reload.
- [ ] Download CSV saves a file that opens.
- [ ] The page follows Windows light and dark mode, including the chart.

Then open a report by double-clicking the `.html` from item 4, so that it loads from `file:///C:/...`:

- [ ] The session, port (`COM13`), baud rate and times are right, and the table has a row per channel.
- [ ] The window buttons, toggles and Split channels work.
- [ ] Split channels survives a reload. On `file://` this has been seen only in Chrome.
- [ ] Download CSV saves a file.

**Pass:** all of those, with no red errors in the console on either page.

## 10. Reconnecting recovery

The label was seen stuck on **Reconnecting** once, in a capture that simulated time. That was never
reproduced, and the fix has been shown only by simulating the same state, so this is the first real
test of it. With the live page open and F12 showing:

1. In the Network tab, set the throttling list to **Offline**.
2. Wait 10 seconds.
3. Set it back to **No throttling**.

**Pass:** **Live**, then **Reconnecting**, then **Live** again within a few seconds, by itself, with
no reload. The sample count picks up where it stopped, and the line has no gap, because the page
resumes from its last position.

Then put the computer to sleep for a minute with the page open, and wake it.

**Pass:** the same recovery. If the label stays on **Reconnecting** while the sample count climbs,
that is the original bug. Keep a screenshot.

## 11. A run past 250,000 samples

The largest run so far is 250,000 samples, on scripted data. At 10 Hz this would take seven hours, so
flash a sketch that prints faster. Do not use `test/fixtures/sketches/Firehose`: its lines carry a
text field, so they all stay in the log and produce no samples.

```cpp
unsigned long n = 0;
void setup() { Serial.begin(921600); }
void loop() {
  Serial.print("n:");
  Serial.print(n++);
  Serial.print(" v:");
  Serial.println(analogRead(A0));
}
```

Record it, with `"baud": 921600` and `recordTo` as in item 4. Watch the file grow, and stop it once
the CSV passes 7 MB, which is more than 250,000 rows:

```powershell
(Get-Item C:\firmware\runs\*.csv | Sort-Object LastWriteTime | Select-Object -Last 1).Length
```

Then check that no row is missing. The first column after `text` is `n`, which goes up by one. This
command was tested on a scripted 260,000-sample recording, and reports `gaps: 1` when a row is
removed:

```powershell
node -e "const fs=require('fs');const rows=fs.readFileSync(process.argv[1],'utf8').split('\n').slice(1).filter(Boolean);let gaps=0,last=-1,samples=0;for(const r of rows){const c=r.split(',');if(c[1]!=='')continue;samples++;const n=Number(c[2]);if(last>=0&&n!==last+1)gaps++;last=n;}console.log({rows:rows.length,samples,gaps,lastN:last})" "C:\firmware\runs\<file>.csv"
```

**Pass:**

- `samples` is above 250,000 and `gaps` is 0. Gaps with no **Data lost** banner would be a real bug.
- The report opens, shows a **Reduced points** banner, and offers no Download CSV.
- The table's count for `n` equals `samples`, and its maximum is `lastN`.
- A **Data lost** banner means the disk could not keep up. That is correct behaviour if its count
  matches what is missing, so compare the two and note both.

## 12. `nan`, `inf` and `ovf` from a board

The parser handles these because Arduino's `Print.cpp` was read to say it prints them, and no board
has been seen doing it. Flash this:

```cpp
void setup() { Serial.begin(115200); }
void loop() {
  float zero = 0.0;
  Serial.print("good:1 bad:"); Serial.println(zero / zero);
  Serial.print("good:2 bad:"); Serial.println(1.0 / zero);
  Serial.print("good:3 bad:"); Serial.println(1e12);
  delay(200);
}
```

Read it with `serial_read` first and note the exact spelling. Then use `telemetry_read`.

**Pass:** `serial_read` shows `nan`, `inf` and `ovf`, and every `bad` value is `null` in
`telemetry_read`. In a recording's report the `bad` channel has a count of 0, and the table shows no
number for it.

## 13. CSV and JSON from a board

Only labelled output has run on a real board. Flash each in turn and read it with `telemetry_read`:

```cpp
void setup() { Serial.begin(115200); Serial.println("adc,temp"); }
void loop() { Serial.print(analogRead(A0)); Serial.print(","); Serial.println(21.5); delay(100); }
```

```cpp
void setup() { Serial.begin(115200); }
void loop() { Serial.print("{\"adc\":"); Serial.print(analogRead(A0)); Serial.println(",\"temp\":21.5}"); delay(100); }
```

Open each with `serial_open` and `telemetry: true`, so that parsing starts before the board prints
its header. If the board did not reset on opening, press its reset button.

**Pass:** `parser` is `csv` then `json`, and the channels are `adc` and `temp` in both. If the CSV
channels are `ch0` and `ch1`, the header line was missed, which is correct behaviour rather than a
failure. Reset the board and check again.

## 14. Ending the server

Windows has no signal to ask a process to stop, so the server relies on the client closing its
input. Start a recording, and leave it running for each of these:

1. Close the client normally, such as quitting Claude Code.
2. In a new recording, end it by force: find the process and stop it.

   ```powershell
   Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'dist\\index.js' } | Select-Object ProcessId, CommandLine
   taskkill /F /PID <id>
   ```

**Pass, 1:** the `.html` appears beside the `.csv` within a few seconds, and the port is free:
`serial_open` works from a new client.

**Pass, 2:** the `.csv` keeps every row written, and its first line names every channel. There is no
report, which is expected. The port is free, and a new server can open it. If it says the port is
busy because of a lock left behind, that is a finding.

Then confirm a dashboard does not outlive the server: the page goes to **Reconnecting**, and
`netstat -ano | findstr <port>` shows nothing listening.

## 15. A long unattended run

The longest so far is 11 minutes. With `AnalogTelemetry`, start a recording and leave it for an hour
or more, with nobody reading and no dashboard open. Stop the computer sleeping first, or the run
will measure that instead.

**Pass:** the session is still `open` in `serial_list`, and `telemetry_stop` writes both files. There
are about 36,000 samples per hour, and the report opens. A session that closed at ten minutes would be
the bug fixed on 1 November coming back.

Then leave a session recording, and stop the board printing by holding it in reset.

**Pass:** about ten minutes later the session closes by itself, and the report appears. A board that
goes quiet must not hold the port for ever.

## 16. Safari

Safari does not run on Windows, so this needs a Mac. It has never been run. Repeat
[item 9](#9-edge-and-chrome-not-headless) with the server on the Mac, opening the link with:

```bash
open -a Safari "<the returned URL>"
```

Two things are specific to Safari. Download CSV is the one to watch, because the code delays revoking
the file's address for Safari on the strength of reading alone. And check that a report opened from
`file://` shows its chart: if Safari blocks the page's own script there, nothing will draw.

## What this does not cover

Linux. `xdg-open` and a Linux run of all of this are `[R]` too, and need the same list with their own
commands.
