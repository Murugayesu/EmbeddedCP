# ESP-IDF 5.5.5 on Windows 11

Recorded 2026-10-27 for the `espidf` adapter.

- ESP-IDF `v5.5.5` at `C:\esp\v5.5.5\esp-idf`, installed by Espressif's **EIM 2.0**
- Tools under `C:\Espressif\tools\<tool>\<version>\` (EIM layout, no `tools\` level)
- Python 3.11.15, venv `C:\Espressif\tools\python\v5.5.5\venv`
- Windows 11 Pro 22621, no IDF variables set globally
- Redacted: the Windows user name is `<user>`. In `eim_idf.json` the base64
  `installationConfig` blob (it embeds user paths) is replaced by a marker.

`.stdout.txt` / `.stderr.txt` / `.exit.txt` are one run each, byte for byte
apart from the redactions. `.command.txt` is the command line as this server's
`ProcessRunner` rendered it.

## Captured through the adapter's own environment capture

These ran from a Node scratch script calling `IdfRuntime` (discovery, Python
lookup, activation-script parsing) with the real `RealProcessRunner`, a host
environment holding **no** `IDF_*`/`ESP_*` variables and no ESP-IDF directories
on PATH, and with `MSYSTEM=MINGW64` and `MSYS=disable_pcon` set as a Git Bash
host would have. The project is a copy of
`C:\esp\v5.5.5\esp-idf\examples\get-started\hello_world`.

Command, in every case:
`python.exe C:\esp\v5.5.5\esp-idf\tools\idf.py -C <project> -B <project>\build <action>`

| Files | Action and setup | Exit |
| --- | --- | --- |
| `build-hello-world.*` | `build`, project at `%LOCALAPPDATA%\Temp\emcp-hw\hello_world` (path contains a space). 57 s cold. | 0 |
| `size-json2.*`, `size.json2.json` | `size --format json2 --output-file <build>\size.json2.json` after the build above | 0 |
| `flasher_args.json` | Written by that build, unmodified | - |
| `build-long-path.*` | `build` with the project under a 150-character scratch path. Fails as `opening dependency file ...: No such file or directory` after hundreds of `CMAKE_OBJECT_PATH_MAX` warnings: the Windows path limit, not a code error. Further scratch-path redactions: `<session>`, `<project>`. | 2 |
| `build-broken-compile.*` | `build` after appending a function using an undeclared identifier and an unused variable to `main/hello_world_main.c` | 2 |
| `build-broken-link.*` | `build` with `app_main` calling a function that is declared but never defined | 2 |
| `build-broken-cmake.*` | `build` with `not_a_real_component` added to `PRIV_REQUIRES` in `main/CMakeLists.txt`. stderr holds the CMake error and idf.py's ANSI-coloured `HINT:` block. | 2 |

## Captured directly

From PowerShell (`Start-Process` with file redirection, so stderr stays
byte-exact), with `MSYSTEM`/`MSYS` removed, `IDF_PATH`, `IDF_TOOLS_PATH=C:\Espressif\tools`,
`IDF_PYTHON_ENV_PATH` and a minimal PATH (cmake, ninja, both toolchains, the
venv `Scripts`) set.

| Files | Command | Exit |
| --- | --- | --- |
| `idf-version.*` | `idf.py --version` | 0 |
| `idf-help.*` | `idf.py --help` (source of the `-C`, `-B`, `-p`, `-b`, `--preview` flags) | 0 |
| `idf-help-{build,set-target,size,flash,fullclean}.*` | `idf.py <action> --help` | 0 |
| `idf-list-targets.*` | `idf.py --list-targets` (preview targets are not listed) | 0 |
| `idf-version-under-msystem.*` | `idf.py --version` with `MSYSTEM=MINGW64`. Prints "MSys/Mingw is no longer supported" and **exits 0 without running the command**. | 0 |
| `idf-tools-export-eim.*` | `idf_tools.py export --format key-value` with `IDF_TOOLS_PATH=C:\Espressif\tools` (EIM's own value). Fails: "tool ... has no installed versions". | 1 |
| `idf-tools-export-eim-parent-root.*` | The same with `IDF_TOOLS_PATH=C:\Espressif`. Succeeds: idf_tools.py looks in `$IDF_TOOLS_PATH\tools\<tool>`. | 0 |
| `eim_idf.json` | Copy of `C:\Espressif\tools\eim_idf.json` (redacted) | - |
| `Microsoft.v5.5.5.PowerShell_profile.ps1` | Copy of EIM's activation script (redacted). Parsed as data by the adapter, never executed. | - |

## Not yet seen in the wild

- An EIM activation script on macOS or Linux (the `.sh` parser follows
  `export.sh` conventions).
- A build of a project with managed components (`idf_component.yml`), which
  needs network access.
- `idf.py set-target` output: the adapter ran it successfully end to end
  (hello_world to `esp32c3`), but its output was not saved as a fixture.
