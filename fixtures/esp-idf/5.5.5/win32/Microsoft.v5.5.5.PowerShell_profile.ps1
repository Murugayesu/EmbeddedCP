param(
    [Parameter(Mandatory=$false)]
    [switch]$e
)

# Capture absolute eim path early (before PATH changes)
$_EimBinPath = (Get-Command eim -ErrorAction SilentlyContinue).Source

$env_var_pairs = @{
    "IDF_TOOLS_PATH" = "C:\Espressif\tools"
    "IDF_COMPONENT_LOCAL_STORAGE_URL" = "file://C:\Espressif\tools"
    "IDF_PATH" = "C:\esp\v5.5.5\esp-idf"
    "ESP_ROM_ELF_DIR" = "C:\Espressif\tools\esp-rom-elfs\20241011/"
    "OPENOCD_SCRIPTS" = "C:\Espressif\tools\openocd-esp32\v0.12.0-esp32-20260424/openocd-esp32/share/openocd/scripts"
    "IDF_PYTHON_ENV_PATH" = "C:\Espressif\tools\python\v5.5.5\venv"
    "IDF_CCACHE_ENABLE" = "1"
}

function Parse-CMakeVersion {

    $cmakeFile = "C:\esp\v5.5.5\esp-idf\tools\cmake\version.cmake"

    # Check if file exists
    if (-not (Test-Path $cmakeFile)) {
        Write-Error "CMake version file not found at: $cmakeFile"
        return $null
    }

    $major = $null
    $minor = $null
    $patch = $null

    try {
        # Read the file content
        $content = Get-Content $cmakeFile -ErrorAction Stop

        foreach ($line in $content) {
            $line = $line.Trim()

            if ($line -match '^set\(IDF_VERSION_MAJOR') {
                # Extract first number from the line
                if ($line -match '\d+') {
                    $major = $matches[0]
                }
            }
            elseif ($line -match '^set\(IDF_VERSION_MINOR') {
                # Extract first number from the line
                if ($line -match '\d+') {
                    $minor = $matches[0]
                }
            }
            elseif ($line -match '^set\(IDF_VERSION_PATCH') {
                # Extract first number from the line
                if ($line -match '\d+') {
                    $patch = $matches[0]
                }
            }
        }

        # Check if both versions were found
        if ($null -eq $major -or $null -eq $minor) {
            Write-Error "Could not find both major and minor version numbers"
            return $null
        }

        # Return the version (include patch if available)
        if ($null -ne $patch) {
            return "$major.$minor.$patch"
        } else {
            return "$major.$minor"
        }
    }
    catch {
        Write-Error "Failed to read CMake version file: $($_.Exception.Message)"
        return $null
    }
}

$IdfVersion = Parse-CMakeVersion
$IdfVersionMajorMinor = if ($IdfVersion -and $IdfVersion -match '^\d+\.\d+') { $Matches[0] } else { "" }

# Function to print environment variables
function Print-EnvVariables {
    "PATH=C:\Espressif\tools\ccache\4.12.1\ccache-4.12.1-windows-x86_64;C:\Espressif\tools\cmake\3.30.2\bin;C:\Espressif\tools\dfu-util\0.11\dfu-util-0.11-win64;C:\Espressif\tools\esp-clang\esp-19.1.2_20250312\esp-clang\bin;C:\Espressif\tools\esp-rom-elfs\20241011\;C:\Espressif\tools\esp32ulp-elf\2.38_20240113\esp32ulp-elf\bin;C:\Espressif\tools\esp32ulp-elf\2.38_20240113\esp32ulp-elf\esp32ulp-elf\bin;C:\Espressif\tools\idf-exe\1.0.3\;C:\Espressif\tools\ninja\1.12.1\;C:\Espressif\tools\openocd-esp32\v0.12.0-esp32-20260424\openocd-esp32\bin;C:\Espressif\tools\riscv32-esp-elf-gdb\17.1_20260402\riscv32-esp-elf-gdb\bin;C:\Espressif\tools\riscv32-esp-elf\esp-14.2.0_20260121\riscv32-esp-elf\bin;C:\Espressif\tools\riscv32-esp-elf\esp-14.2.0_20260121\riscv32-esp-elf\riscv32-esp-elf\bin;C:\Espressif\tools\xtensa-esp-elf-gdb\17.1_20260402\xtensa-esp-elf-gdb\bin;C:\Espressif\tools\xtensa-esp-elf\esp-14.2.0_20260121\xtensa-esp-elf\bin;C:\Espressif\tools\xtensa-esp-elf\esp-14.2.0_20260121\xtensa-esp-elf\xtensa-esp-elf\bin;C:\Espressif\tools\python\v5.5.5\venv\Scripts"
    "ESP_IDF_VERSION=$IdfVersionMajorMinor"
    "IDF_VERSION=$IdfVersion"
    "SYSTEM_PATH=C:\Espressif\tools\python\Scripts;C:\Espressif\tools\python;C:\Users\<user>\.espressif\eim_gui;c:\Users\<user>\AppData\Roaming\Code\User\globalStorage\github.copilot-chat\debugCommand;c:\Users\<user>\AppData\Roaming\Code\User\globalStorage\github.copilot-chat\copilotCli;C:\Windows\system32;C:\Windows;C:\Windows\System32\Wbem;C:\Windows\System32\WindowsPowerShell\v1.0\;C:\Windows\System32\OpenSSH\;C:\Program Files\Git\cmd;C:\Program Files\dotnet\;C:\Program Files\NVIDIA Corporation\NVIDIA App\NvDLISR;C:\Users\<user>\AppData\Local\Microsoft\WindowsApps;C:\Users\<user>\AppData\Local\Programs\Microsoft VS Code\bin;C:\Users\<user>\AppData\Local\Microsoft\WinGet\Packages\Anthropic.ClaudeCode_Microsoft.Winget.Source_8wekyb3d8bbwe;;C:\esp\v5.5.5\esp-idf"
    $env_var_pairs.GetEnumerator() | ForEach-Object {
        Write-Host "$($_.Key)=$($_.Value)"
    }
}

function Register-IdfCompletions {
    try {
        # Set env var only for the duration of this call.
        $previous = ${env:_IDF.PY_COMPLETE}
        ${env:_IDF.PY_COMPLETE} = 'powershell_source'

        $completionScript = & "C:\Espressif\tools\python\v5.5.5\venv\Scripts\python.exe" "C:\esp\v5.5.5\esp-idf\tools\idf.py" 2>$null | Out-String

        # Restore previous value (or remove if unset).
        if ($null -eq $previous) {
            Remove-Item 'Env:_IDF.PY_COMPLETE' -ErrorAction SilentlyContinue
        } else {
            ${env:_IDF.PY_COMPLETE} = $previous
        }

        if (-not [string]::IsNullOrWhiteSpace($completionScript)) {
            # Evaluate the Register-ArgumentCompleter snippet Click emitted.
            Invoke-Expression $completionScript
            Write-Host "Registered idf.py tab completion (powershell)."
        }
    } catch {
        # Older Click versions don't support powershell_source — silently skip.
    }
}

# If -e parameter is provided, print variables and exit
if ($e) {
    Print-EnvVariables
    return
}

# Set environment variables
$env:ESP_IDF_VERSION = "$IdfVersionMajorMinor"
$env:IDF_VERSION = "$IdfVersion"
$env_var_pairs.GetEnumerator() | ForEach-Object {
    Set-Item -Path "env:$($_.Key)" -Value $_.Value
}

# Set system path
$env:PATH = "C:\Espressif\tools\ccache\4.12.1\ccache-4.12.1-windows-x86_64;C:\Espressif\tools\cmake\3.30.2\bin;C:\Espressif\tools\dfu-util\0.11\dfu-util-0.11-win64;C:\Espressif\tools\esp-clang\esp-19.1.2_20250312\esp-clang\bin;C:\Espressif\tools\esp-rom-elfs\20241011\;C:\Espressif\tools\esp32ulp-elf\2.38_20240113\esp32ulp-elf\bin;C:\Espressif\tools\esp32ulp-elf\2.38_20240113\esp32ulp-elf\esp32ulp-elf\bin;C:\Espressif\tools\idf-exe\1.0.3\;C:\Espressif\tools\ninja\1.12.1\;C:\Espressif\tools\openocd-esp32\v0.12.0-esp32-20260424\openocd-esp32\bin;C:\Espressif\tools\riscv32-esp-elf-gdb\17.1_20260402\riscv32-esp-elf-gdb\bin;C:\Espressif\tools\riscv32-esp-elf\esp-14.2.0_20260121\riscv32-esp-elf\bin;C:\Espressif\tools\riscv32-esp-elf\esp-14.2.0_20260121\riscv32-esp-elf\riscv32-esp-elf\bin;C:\Espressif\tools\xtensa-esp-elf-gdb\17.1_20260402\xtensa-esp-elf-gdb\bin;C:\Espressif\tools\xtensa-esp-elf\esp-14.2.0_20260121\xtensa-esp-elf\bin;C:\Espressif\tools\xtensa-esp-elf\esp-14.2.0_20260121\xtensa-esp-elf\xtensa-esp-elf\bin;C:\Espressif\tools\python\v5.5.5\venv\Scripts;$env:PATH"

# Define the Invoke-idfpy function
function global:Invoke-idfpy {
    & "C:\Espressif\tools\python\v5.5.5\venv\Scripts\python.exe" "C:\esp\v5.5.5\esp-idf\tools\idf.py" @args
}

function global:esptool {
    & "C:\Espressif\tools\python\v5.5.5\venv\Scripts\python.exe" "C:\esp\v5.5.5\esp-idf\components\esptool_py\esptool\esptool.py" @args
}

function global:esptool.py {
    esptool @args
}

function global:espefuse {
    & "C:\Espressif\tools\python\v5.5.5\venv\Scripts\python.exe" "C:\esp\v5.5.5\esp-idf\components\esptool_py\esptool\espefuse.py" @args
}

function global:espefuse.py {
    espefuse @args
}

function global:espsecure {
    & "C:\Espressif\tools\python\v5.5.5\venv\Scripts\python.exe" "C:\esp\v5.5.5\esp-idf\components\esptool_py\esptool\espsecure.py" @args
}

function global:espsecure.py {
    espsecure @args
}

function global:otatool.py {
    & "C:\Espressif\tools\python\v5.5.5\venv\Scripts\python.exe" "C:\esp\v5.5.5\esp-idf\components\app_update\otatool.py" @args
}

function global:parttool.py {
    & "C:\Espressif\tools\python\v5.5.5\venv\Scripts\python.exe" "C:\esp\v5.5.5\esp-idf\components\partition_table\parttool.py" @args
}

# Create an alias for the function
New-Alias -Name idf.py -Value Invoke-idfpy -Force -Scope Global

# Activate your Python environment
. "C:\Espressif\tools\python\v5.5.5\venv\Scripts\Activate.ps1"

Register-IdfCompletions

# Display setup information
Write-Host 'IDF PowerShell Environment'
Write-Host '-------------------------'
Write-Host 'Environment variables set:'
Write-Host "IDF_PATH: $env:IDF_PATH"
Write-Host "IDF_TOOLS_PATH: $env:IDF_TOOLS_PATH"
Write-Host "IDF_PYTHON_ENV_PATH: $env:IDF_PYTHON_ENV_PATH"
Write-Host ''
Write-Host 'Custom commands available:'
Write-Host 'idf.py - Use this to run IDF commands (e.g., idf.py build)'
Write-Host 'esptool.py'
Write-Host 'espefuse.py'
Write-Host 'espsecure.py'
Write-Host 'otatool.py'
Write-Host 'parttool.py'
Write-Host ''
Write-Host 'Python environment activated.'
Write-Host 'You can now use IDF commands and Python tools.'

# Sync selection with eim_idf.json for IDEs (silent on failure)
if ($_EimBinPath) {
    try {
        & $_EimBinPath select "v5.5.5" 2>$null
        if ($LASTEXITCODE -eq 0) { Write-Host "eim select v5.5.5" }
    } catch {}
}
