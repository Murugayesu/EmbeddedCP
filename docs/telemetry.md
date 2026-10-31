# Telemetry guide

Telemetry turns the numbers a board prints over serial into named channels. You can read them,
watch them as a live chart, record a whole run to disk, and keep a report to open later.

This guide follows that order. [docs/tools.md](tools.md) lists every argument.

`[R]` means "read, not run": the behaviour comes from the code or documentation and has not been
executed. [What has been run](#what-has-been-run) lists what has. Everything else here was run
against the real parser and server with scripted serial bytes, and the tests cover it, but it has
not been seen on a board.

## The flow in one view

| You want to | Call |
| --- | --- |
| Parse a port from its first line | `serial_open` with `telemetry: true` |
| Parse a session that is already open | `telemetry_start` |
| Keep the whole run on disk | Either of those with `recordTo` and `confirm: true` |
| Read the data in the conversation | `telemetry_read` |
| Watch a live chart | `telemetry_dashboard` |
| Save what the buffer holds now | `telemetry_export` |
| Finish | `telemetry_stop`, then `serial_close` |

## 1. Open a session with telemetry

Call `port_list` first and pass the port you mean. The server will not choose one for you.

```json
{
  "tool": "serial_open",
  "arguments": { "port": "/dev/cu.usbmodem101", "baud": 115200, "telemetry": true }
}
```

With `telemetry: true`, parsing starts from the first line, so nothing from the boot is missed.
Opening a port usually resets the board, so expect a boot banner first. Pass `dtr: false` to try to
avoid that, but check the result: a XIAO ESP32-C3 reset anyway, and `resetLikely` says what to
expect from the port's USB identity.

`telemetry_start` does the same for a session already open. Parsing starts at that moment and does
not go back over earlier output. It uses what is already buffered only to learn the shape, such as
a header line printed in `setup()`.

`serial_read` keeps working alongside telemetry and shows the full, unparsed output.

## 2. What the parser accepts

Each line either fits a shape completely and becomes a sample, or it is kept as a log line. A line
that does not fit is never an error. The parser detects the shape by itself, and needs two matching
lines to trust one, so a stray number in a boot banner does not start a chart.

The first two examples are real output from boards. The others are hand-written test fixtures that
resemble sketch output. All of them were run through the parser, and the results are what it
produced.

| Format | Lines | Channels |
| --- | --- | --- |
| Labelled, real XIAO ESP32-C3 | `a0:861 a1:491 up:0.1` | `a0`, `a1`, `up` |
| Labelled, real Arduino UNO R3 | `a0:339 a1:328 up:0.2` | `a0`, `a1`, `up` |
| Labelled with `=` | `temp=21.5,hum=40` | `temp`, `hum` |
| Labelled, mixed separators | `temp:21.5<tab>hum:40 pres:1013` | `temp`, `hum`, `pres` |
| A label with a space | `Sensor 1:12,Sensor 2:15` | `Sensor 1`, `Sensor 2` |
| CSV with no header | `512,3.3,21.5` | `ch0`, `ch1`, `ch2` |
| CSV with a header | `adc,volts,temp_c`, then `512,3.3,21.5` | `adc`, `volts`, `temp_c` |
| One JSON object per line | `{"temp":21.5,"hum":40,"unit":"C"}` | `temp`, `hum` |

JSON keeps only numbers: the string in `"unit":"C"` above, and any `true` or `false`, are ignored.

A CSV header counts only before the first row of numbers, and it also appears in the log. A status
line printed later stays a log line, so `Sensor warm-up complete` in the middle of a three-column
stream changes nothing.

**One reading per line.** A sketch that prints `temp:21`, then `hum:40`, then repeats, is recognised
once the order repeats, for orders of up to 8 lines. A two-line order needs three passes, so the
first sample arrives after six lines, and up to four of those early lines appear in the log as well
as in the samples. Each pass becomes one sample, with `null` for any label it missed.

**Units.** A value can carry a unit from a fixed list: `temp:21.5C`, `v=3.3V`, `12.5 ms`, or
`temp: 21.5 C, hum: 40 %`. The unit is kept per channel and the number is not converted, so firmware
that prints `950 ms` and then `1.2 s` keeps only the latest unit. The list is fixed on purpose, so
that `Free heap: 12345 bytes` and `5 errors` stay log lines.

**Bad readings.** `nan`, `inf`, `-inf`, `ovf` and an empty field become `null`. The chart shows a
gap there rather than joining across it. Printing `nan` is how a sketch reports a failed read, so
this is a reading that failed, not missing data:

```text
512,3.3,21.5
498,nan,21.6      ch1 is null
505,inf,-inf      ch1 and ch2 are null
530,,21.7         ch1 is null
```

**What stays a log line.** Boot banners, sentences, and labelled lines that do not repeat. On the
real ESP32-C3 capture, all ten ROM banner lines stayed in the log and the telemetry after them
became samples. A fixture of distinct lines such as `Chip rev: 3` and `Tasks: 5` produced no
channels at all.

A labelled line that does repeat is a reading, whatever you meant by it. Three lines of
`Free heap: 12345` in a row become a channel called `Free heap`. That number is a reading, so this
is usually fine, but it can surprise you.

**Noise at reset.** On the real UNO capture, 263 bytes of noise arrive before the sketch's output
settles. The first reading shares a line with the noise, so it is lost to the log, and the parser
locks on the second and third. Fragments such as `:449.1` can also appear in the log when a reset
cuts a line in half. That is what the board sent.

**Forcing it.** If detection does not suit your output, pass these to `telemetry_start`:

- `parser`: `csv`, `labelled` or `json`, which skips detection.
- `channelNames`: names CSV columns by position, overriding any header.

## 3. Keep a run with `recordTo`

The buffer holds the latest 10,000 records by default, which is about 100 seconds at 100 Hz. A
recording does not depend on it: every record goes to a file as it arrives.

```json
{
  "tool": "serial_open",
  "arguments": {
    "port": "/dev/cu.usbmodem101",
    "baud": 115200,
    "telemetry": true,
    "label": "bench",
    "recordTo": "/path/to/firmware/runs",
    "confirm": true
  }
}
```

The same `recordTo` and `confirm` work on `telemetry_start`.

- `recordTo` must be an absolute path inside a project root, set by `EMBEDDED_MCP_PROJECT_ROOTS` or
  `--allowed-root`. A relative path is refused. The folder is created if it is missing.
- `confirm: true` is required, so nothing is saved unless a call asks for it.
- Asking again for the same folder changes nothing. A different folder is refused until you stop
  the first recording.

### Where the files land

```text
/path/to/firmware/runs/bench-20261031T225548Z.csv
/path/to/firmware/runs/bench-20261031T225548Z.html
```

The name is the session's label, or its id if it has none, then the start time in UTC. Anything but
letters, digits, `-` and `_` becomes `_`. A name already taken gets `-2` added, because a recording
never overwrites a file. The tools return the paths as text.

### What is in the CSV

This is real output for three readings and a boot line. The last column of the first line is spare
room, explained below.

```text
t_ms,text,temp (C),hum (%),
1793487348473,,21.5,40
1793487348473,,21.6,41
1793487348473,,,41
1793487348473,Booting sensor node
```

- `t_ms` is Unix time in milliseconds, taken from this computer when the line arrived.
- `text` holds lines that are not numbers. A number row leaves it empty.
- A failed or missing reading is an empty cell, as `temp` is in the third row.
- A channel first seen partway through takes a new column on the right, and earlier rows simply
  have fewer cells.
- The first line is a fixed 8 KiB, padded with spaces in a final empty cell, so a spreadsheet shows
  one blank column on the right. That lets a new channel be named at once without moving any data.
  A run that ends without finishing therefore still has every column name. If 64 long names ever
  do not fit, the ones that do stay, and you get a warning.
- A line's time is when it reached the recorder. Within one USB packet, lines come after samples, so
  the `Booting sensor node` row above is later in the file than it was on the board.
- Text that a spreadsheet would run as a formula gets a leading `'`, because a board controls it.

### When a recording ends

`telemetry_stop` finishes it and returns the paths. So does anything that ends the session:
`serial_close`, an unplugged board, or the server shutting down.

While the board keeps printing, a recording holds the session open and keeps the port, with no time
limit, and the file keeps growing until you stop it. If the board goes quiet for ten minutes, the
session closes as usual and the recording ends with its report.

If the disk fills or a write fails, the recording stops, the session stays open, and the next
`telemetry_read` and `telemetry_stop` carry a warning. The CSV holds what was written and can end
mid-row. No report is written.

If the disk cannot keep up, rows wait in a 64 MiB queue. When that is full, the records that do not
fit are lost, counted, and shown in the report's **Data lost** banner.

If the server is killed, the CSV keeps every row written so far, but there is no report.

## 4. Watch it live

```json
{
  "tool": "telemetry_dashboard",
  "arguments": { "action": "start", "sessionId": "session-1", "confirm": true, "openBrowser": true }
}
```

An assistant cannot draw a live chart in chat, so this starts a small web page on your computer and
returns its link. The link is always in the result, so you can open it by hand. If parsing has not
started, this starts it, and it leaves a running parser alone. `status` lists the links, and `stop`
ends them. Neither needs `confirm`.

The page gives you:

- a line per channel, a toggle for each, and the latest value with its unit
- a 10 s, 1 min or All window, and pause and resume
- Download CSV, for what the page holds
- the lines that are not numbers, labelled **Log (non-numeric lines)**, which is not the full serial
  log: use `serial_read` for that

Binary noise from a restarting board is shortened in the log so it stays readable. Only the display
changes.

**Panels.** Channels whose sizes differ by more than 100 times are stacked in up to four panels over
one time axis, so a small signal is not flattened by a large one. Sensors of similar size stay
together: on the real boards the largest gap was about 5 times, so `a0`, `a1` and `up` share one
axis. **Split channels** gives each channel its own panel, up to four. Your browser remembers that
choice, but the dashboard's port changes each time it starts, so on the live page it lasts until the
dashboard restarts.

**The status label** at the top right says where the session stands:

| Label | Meaning |
| --- | --- |
| Connecting | The page is loading its first data |
| Live | Data is arriving, or could |
| Reconnecting | The page lost its connection and is retrying. It stays here if the dashboard has stopped. The page keeps its data, and Download CSV still works |
| Suspended (flashing) | A flash borrowed the port. The chart resumes afterwards |
| Session closed | The session ended |
| Session error | The session lost its connection |
| Disconnected | The dashboard refused the page, usually because the link is no longer valid |

**Waiting for numeric data** means the session is connected but no shape has been detected. The log
still updates. If your board does print numbers, see [What the parser accepts](#2-what-the-parser-accepts).

### How the page is protected

The page shows what your board prints, so it is treated as private.

- It listens on `127.0.0.1` only, on a random port. Nothing else on your network can reach it.
- Each start makes a new 192-bit token, and the link needs it. A wrong token gets an empty 404.
  Stopping the dashboard ends every link.
- Requests whose `Host` is not `127.0.0.1` or `localhost` on that port are refused, which stops a
  website reaching it through DNS rebinding. It sends no CORS headers.
- The page loads nothing from the internet, and no data leaves your computer. A strict content
  security policy blocks anything else, and text from the board is shown only as text, so a board
  cannot run script in the page.
- It stops after ten minutes with no page connected, and with the server. An open page counts as
  using the session, so the idle sweep leaves that session open.

Treat the link as a password while the dashboard runs, because anyone holding it can read the data.

**`openBrowser` and shared computers.** A program's arguments can be read by other users, so
`openBrowser` never passes the real link. It passes a separate link that works once, expires after
60 seconds and redirects to the page. A second use gets a 404. Until the browser uses it, another
user who read it from the process list could use it first, so on a shared computer leave
`openBrowser` off and open the returned link by hand.

## 5. Save the buffer as a report

```json
{
  "tool": "telemetry_export",
  "arguments": {
    "sessionId": "session-1",
    "path": "/path/to/firmware/runs/after-reset.html",
    "format": "html",
    "confirm": true
  }
}
```

`format` is `csv`, the default, or `html`. The path must be absolute, inside a project root, and end
in the matching extension, and an existing file is never overwritten.

This saves what the buffer holds now, so anything already overwritten is gone. Use `recordTo` from
the start if you need the whole run. The result and the report say what is missing, and the result's
`droppedFrom` says which of two figures it is:

- With no `sinceSample`, `session`: every record this session has overwritten. An HTML report shows
  this in its **Data lost** banner.
- With a `sinceSample`, `cursor`: only the records after that point that were overwritten. Records
  before it do not count, because you did not ask for them.

If the session closes while a CSV is being written, the file keeps what was read and the result says
`truncated: true`.

## 6. Read a report

A report is one `.html` file. It needs nothing else, works offline, and follows light or dark mode.
It holds:

- the session, label, port, baud rate, parser, start and end times and duration, with `unknown` if
  the session had already been cleared
- the same chart as the dashboard, with toggles, Split channels and the 10 s, 1 min or All window
- a table of unit, minimum, maximum, mean, last value and count for each channel, where count leaves
  out failed readings
- the lines that were not numbers

Up to three banners appear above the chart, and only when they apply:

| Banner | What it means | What to do |
| --- | --- | --- |
| **Data lost** | N records were lost before they could be saved | For a recording, the disk could not keep up. For an export, the buffer had overwritten them, so use `recordTo` next time or raise `capacity` |
| **Reduced points** | The run was too long to embed, so the chart shows each period's minimum and maximum, not raw readings. The table still covers every sample | Use the CSV for raw data. The report offers no download in this case, because these points are not readings |
| **Lines left out** | N older text lines are not in this report | A recording's CSV has them all. An export has what the buffer held |

A spike survives reduced points, because each period keeps its extremes.

### What a report is safe from

A report has no server in front of it, so its protection is inside the file. Its own content
security policy gives it no way to make a network connection, and text from the board is held as
data, so a line such as `</script><script>...` is shown and not run. A board cannot make the file
run script or reach out to anything.

That protects the person opening the file, not what is in it. Reports and CSV files hold whatever
the board printed, which can include Wi-Fi passwords or keys, and a report names the port, which on
Linux can include the board's USB serial number. Check a file before you share it.

## Limits

| What | Limit |
| --- | --- |
| Records kept in memory per session | 10,000 by default, up to 1,000,000 with `capacity` or `telemetryCapacity`. Samples and lines share it, and the oldest go first |
| Length of a line | 4 KiB |
| Channels per session | 64 |
| Length of a channel name | 64 characters |
| Repeating one-reading-per-line order | 8 lines |
| CSV write queue | 64 MiB, after which records are counted as lost |
| Samples in a report | 200,000, and 2 million readings, so 64 channels reduce after about 31,000 samples |
| Text in a report | The newest 20,000 lines, and 8 MiB |
| Rows held by the live page | 200,000, then the oldest 10% are trimmed and the page says so |
| Log lines on the live page | 2,000 |
| Panels | 4 |
| Connected pages | 16, and more get a 503 |
| Dashboard with no page connected | Stops after 10 minutes |
| Session with no reads, writes or records | Closes after 10 minutes, by default |

On a computer without GPU rendering, such as a virtual machine, a chart of 200,000 rows in the All
window draws at about 6 frames a second. With a GPU it was about 57. Both figures come from headless
Chrome.

## What has been run

**On real boards, on macOS, on 1 November 2026:** a Seeed XIAO ESP32-C3 and an Arduino UNO R3, both
running the `AnalogTelemetry` sketch at 10 Hz.

- Labelled detection, and the dashboard charting two sessions from one server.
- `recordTo` for 40 seconds on each board, giving 400 and 393 samples. Both HTML reports showed the
  right details, chart, table and log in headless Chrome.
- `recordTo` for 11 minutes on the XIAO with nobody reading, giving 6,597 samples. The session was
  still open past the ten-minute idle window, and `telemetry_stop` wrote the CSV and the report. The
  report showed the full run in headless Chrome.

**With scripted serial bytes through the real session manager, parser and server:** everything else
in this guide. That includes reports opened from `file://` in headless Chrome 156 and Edge 148 with
no console or content security policy errors, panels, units and Split channels on the live page in
Chrome, a board going quiet ending its recording, and a
250,000-sample run.

**`[R]`, read but not run.** [Windows verification](development/windows-verification.md) has the
steps to check these on Windows:

- A recording longer than 11 minutes on a real board.
- Safari, and any browser other than Chrome and Edge. Chrome and Edge ran headless only.
- `openBrowser` launching a real browser on any system. Only the command it builds is tested, and
  the single-use link was tested by opening it directly.
- Windows and Linux, for all of this. That includes file creation on Windows, and `xdg-open` and
  `cmd start`.
- Runs past 250,000 samples.
- The status label recovering from **Reconnecting**. It was seen stuck once, on a real board in a
  capture that simulates time. That was not reproduced, and the fix was shown only by simulating
  the same state.
