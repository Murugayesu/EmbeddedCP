#!/bin/sh

get_env_var_pairs() {
cat << 'EOF'
IDF_TOOLS_PATH:/home/user/.espressif/tools
IDF_COMPONENT_LOCAL_STORAGE_URL:file:///home/user/.espressif/tools
IDF_PATH:/home/user/.espressif/v5.5.5/esp-idf
ESP_ROM_ELF_DIR:/home/user/.espressif/tools/esp-rom-elfs/20241011/
OPENOCD_SCRIPTS:/home/user/.espressif/tools/openocd-esp32/v0.12.0-esp32-20260424/openocd-esp32/share/openocd/scripts
IDF_PYTHON_ENV_PATH:/home/user/.espressif/tools/python/v5.5.5/venv
IDF_CCACHE_ENABLE:1
EOF
}

# --- Capture absolute eim path early (before PATH changes) ---
_EIM_BIN="$(command -v eim 2>>/dev/null || true)"

parse_cmake_version() {
    cmake_file="/home/user/.espressif/v5.5.5/esp-idf/tools/cmake/version.cmake"

    # Check if file exists
    if [ ! -f "$cmake_file" ]; then
        echo "Error: CMake version file not found at: $cmake_file" >&2
        return 1
    fi

    major=""
    minor=""
    patch=""

    # Read the file and extract version numbers using POSIX tools
    while IFS= read -r line || [ -n "$line" ]; do
        # Trim leading whitespace using parameter expansion
        line=$(printf '%s\n' "$line" | sed 's/^[[:space:]]*//')

        # Check for version lines using case statement (POSIX compatible)
        case "$line" in
            "set(IDF_VERSION_MAJOR "*)
                # Extract number using sed
                major=$(printf '%s\n' "$line" | sed 's/.*set(IDF_VERSION_MAJOR[[:space:]]*\([0-9]*\).*/\1/')
                ;;
            "set(IDF_VERSION_MINOR "*)
                # Extract number using sed
                minor=$(printf '%s\n' "$line" | sed 's/.*set(IDF_VERSION_MINOR[[:space:]]*\([0-9]*\).*/\1/')
                ;;
            "set(IDF_VERSION_PATCH "*)
                # Extract number using sed
                patch=$(printf '%s\n' "$line" | sed 's/.*set(IDF_VERSION_PATCH[[:space:]]*\([0-9]*\).*/\1/')
                ;;
        esac
    done < "$cmake_file"

    # Check if both versions were found
    if [ -z "$major" ] || [ -z "$minor" ]; then
        echo "Error: Could not find both major and minor version numbers" >&2
        return 1
    fi

    if [ -n "$patch" ]; then
        printf '%s.%s.%s\n' "$major" "$minor" "$patch"
    else
        printf '%s.%s\n' "$major" "$minor"
    fi
    printf '%s.%s\n' "$major" "$minor"
    return 0
}

_IDF_VERSION_OUTPUT=$(parse_cmake_version)
IDF_VERSION=$(printf '%s\n' "$_IDF_VERSION_OUTPUT" | sed -n '1p')
IDF_VERSION_MAJOR_MINOR=$(printf '%s\n' "$_IDF_VERSION_OUTPUT" | sed -n '2p')
unset _IDF_VERSION_OUTPUT
ENV_VAR_PAIRS=$(get_env_var_pairs)

# Function to print environment variables
print_env_variables() {
    printf '%s\n' "PATH=/home/user/.espressif/tools/cmake/3.30.2/bin:/home/user/.espressif/tools/ninja/1.12.1:/home/user/.espressif/tools/xtensa-esp-elf/esp-14.2.0_20260121/xtensa-esp-elf/bin:/home/user/.espressif/tools/riscv32-esp-elf/esp-14.2.0_20260121/riscv32-esp-elf/bin:/home/user/.espressif/tools/python/v5.5.5/venv/bin"
    printf '%s\n' "SYSTEM_PATH=/usr/local/bin:/usr/bin:/bin"
    printf '%s\n' "ESP_IDF_VERSION=$IDF_VERSION_MAJOR_MINOR"
    printf '%s\n' "IDF_VERSION=$IDF_VERSION"

    # Process environment variables
    printf '%s\n' "$ENV_VAR_PAIRS" | while read -r pair; do
        if [ -n "$pair" ]; then
            key="${pair%%:*}"
            value="${pair#*:}"
            printf '%s=%s\n' "$key" "$value"
        fi
    done
}

add_env_variable() {
    export ESP_IDF_VERSION="$IDF_VERSION_MAJOR_MINOR"
    export IDF_VERSION="$IDF_VERSION"
    printf '%s\n' "Added environment variable ESP_IDF_VERSION = $ESP_IDF_VERSION"
    printf '%s\n' "Added environment variable IDF_VERSION = $IDF_VERSION"

    # Process environment variables
    while read -r pair; do
        if [ -n "$pair" ]; then
            key="${pair%%:*}"
            value="${pair#*:}"
            eval "export $key=\"$value\""
            printf '%s\n' "Added environment variable $key = $value"
        fi
    done << EOF
$ENV_VAR_PAIRS
EOF
}

# Function to add a directory to the system PATH
add_to_path() {
    export PATH="/home/user/.espressif/tools/cmake/3.30.2/bin:/home/user/.espressif/tools/ninja/1.12.1:/home/user/.espressif/tools/xtensa-esp-elf/esp-14.2.0_20260121/xtensa-esp-elf/bin:/home/user/.espressif/tools/riscv32-esp-elf/esp-14.2.0_20260121/riscv32-esp-elf/bin:/home/user/.espressif/tools/python/v5.5.5/venv/bin:$PATH"
    printf '%s\n' "Added proper directory to PATH"
}

# Function to activate Python virtual environment
activate_venv() {
    venv_path="$1"
    if [ -f "$venv_path/bin/activate" ]; then
        # shellcheck disable=SC1090
        . "$venv_path/bin/activate"
        printf '%s\n' "Activated virtual environment at $venv_path"
    else
        printf '%s\n' "Virtual environment not found at $venv_path"
        return 1
    fi
}
_is_valid_completion() {
    case "$1" in
        *"#compdef"*|*"complete -F"*|*"function "*|*"() {"*) return 0 ;;
        *) return 1 ;;
    esac
}

register_idf_completions() {
    case "$-" in
        *i*) ;;
        *) return 0 ;;
    esac

    idf_py="/home/user/.espressif/v5.5.5/esp-idf/tools/idf.py"
    python_bin="/home/user/.espressif/tools/python/v5.5.5/venv/bin/python"
    idf_path="/home/user/.espressif/v5.5.5/esp-idf"
    idf_venv="/home/user/.espressif/tools/python/v5.5.5/venv"


    if [ -n "$ZSH_VERSION" ]; then
        if ! typeset -f compdef >>/dev/null 2>&1; then
            autoload -Uz compinit 2>>/dev/null || return 1
            compinit -u -C 2>>/dev/null || return 1
        fi

        _idf_completion="$(cd /tmp && env _IDF.PY_COMPLETE=zsh_source \
            IDF_PATH="$idf_path" \
            IDF_PYTHON_ENV_PATH="$idf_venv" \
            IDF_SKIP_DEPS=1 \
            IDF_COMPONENT_MERGE=0 \
            "$python_bin" "$idf_py" 2>>/dev/null)"

        if _is_valid_completion "$_idf_completion"; then
            _idf_completion="$(echo "$_idf_completion" | sed \
                -e '/(( ! \$+commands\[idf\.py\] )) && return 1/d' \
                -e "s|env COMP_WORDS|env IDF_SKIP_DEPS=1 IDF_COMPONENT_MERGE=0 IDF_PATH='${idf_path}' COMP_WORDS|" \
                -e "s|idf\.py)|\"${python_bin}\" \"${idf_py}\")|g" \
            )"

            eval "$_idf_completion" 2>>/dev/null
            compdef '_idfpy_completion' 'idf.py' 2>>/dev/null && \
                printf '%s\n' "Registered idf.py tab completion (zsh)."
        fi
    elif [ -n "$BASH_VERSION" ]; then
        eval '
        _idf_py_custom_completion() {
            local completions
            completions=$(env COMP_WORDS="${COMP_WORDS[*]}" COMP_CWORD="${COMP_CWORD}" \
                _IDF.PY_COMPLETE=bash_complete \
                IDF_SKIP_DEPS=1 IDF_COMPONENT_MERGE=0 \
                IDF_PATH="/home/user/.espressif/v5.5.5/esp-idf" \
                IDF_PYTHON_ENV_PATH="/home/user/.espressif/tools/python/v5.5.5/venv" \
                "/home/user/.espressif/tools/python/v5.5.5/venv/bin/python" "/home/user/.espressif/v5.5.5/esp-idf/tools/idf.py" 2>>/dev/null)
            completions=$(echo "$completions" | sed "s/^plain,//")
            COMPREPLY=( $completions )
        }
        complete -F _idf_py_custom_completion idf.py 2>>/dev/null && \
            printf "%s\n" "Registered idf.py tab completion (bash)."
        ' 2>>/dev/null
    fi

    unset _idf_completion
    return 0
}

# Check if the script is being sourced or executed
is_sourced() {
  if [ -n "$ZSH_VERSION" ]; then
      case $ZSH_EVAL_CONTEXT in *:file:*) return 0;; esac
  else  # Add additional POSIX-compatible shell names here, if needed.
      case ${0##*/} in dash|-dash|bash|-bash|ksh|-ksh|sh|-sh) return 0;; esac
  fi
  return 1  # NOT sourced.
}

# Sample call.
is_sourced && sourced=1 || sourced=0

if [ "$1" = "-e" ]; then
    print_env_variables
    exit 0
else
    if [ "$sourced" -eq 0 ]; then
        echo "This script should be sourced, not executed."
        echo "If you want to print environment variables, run it with the -e parameter."
        exit 1
    fi
fi

if ( eval 'f.x() { :; }; f.x' ) 2>>/dev/null; then

    eval 'idf.py() { "/home/user/.espressif/tools/python/v5.5.5/venv/bin/python" "/home/user/.espressif/v5.5.5/esp-idf/tools/idf.py" "$@"; }'

    eval 'esptool.py() { esptool "$@"; }'

    eval 'espefuse.py() { espefuse "$@"; }'

    eval 'espsecure.py() { espsecure "$@"; }'

    eval 'otatool.py() { "/home/user/.espressif/tools/python/v5.5.5/venv/bin/python" "/home/user/.espressif/v5.5.5/esp-idf/components/app_update/otatool.py" "$@"; }'

    eval 'parttool.py() { "/home/user/.espressif/tools/python/v5.5.5/venv/bin/python" "/home/user/.espressif/v5.5.5/esp-idf/components/partition_table/parttool.py" "$@"; }'
else
    # Fallback: aliases for dot-named commands (dash-compatible)

    alias idf.py="/home/user/.espressif/tools/python/v5.5.5/venv/bin/python /home/user/.espressif/v5.5.5/esp-idf/tools/idf.py"

    alias esptool.py="/home/user/.espressif/tools/python/v5.5.5/venv/bin/python /home/user/.espressif/v5.5.5/esp-idf/components/esptool_py/esptool/esptool.py"

    alias espefuse.py="/home/user/.espressif/tools/python/v5.5.5/venv/bin/python /home/user/.espressif/v5.5.5/esp-idf/components/esptool_py/esptool/espefuse.py"

    alias espsecure.py="/home/user/.espressif/tools/python/v5.5.5/venv/bin/python /home/user/.espressif/v5.5.5/esp-idf/components/esptool_py/esptool/espsecure.py"

    alias otatool.py="/home/user/.espressif/tools/python/v5.5.5/venv/bin/python /home/user/.espressif/v5.5.5/esp-idf/components/app_update/otatool.py"

    alias parttool.py="/home/user/.espressif/tools/python/v5.5.5/venv/bin/python /home/user/.espressif/v5.5.5/esp-idf/components/partition_table/parttool.py"
fi

# shellcheck disable=SC2317
esptool() { "/home/user/.espressif/tools/python/v5.5.5/venv/bin/python" "/home/user/.espressif/v5.5.5/esp-idf/components/esptool_py/esptool/esptool.py" "$@"; }
# shellcheck disable=SC2317
espefuse() { "/home/user/.espressif/tools/python/v5.5.5/venv/bin/python" "/home/user/.espressif/v5.5.5/esp-idf/components/esptool_py/esptool/espefuse.py" "$@"; }
# shellcheck disable=SC2317
espsecure() { "/home/user/.espressif/tools/python/v5.5.5/venv/bin/python" "/home/user/.espressif/v5.5.5/esp-idf/components/esptool_py/esptool/espsecure.py" "$@"; }


# Main execution
add_env_variable
add_to_path

# Activate virtual environment (uncomment and provide the correct path)
venv_default="/home/user/.espressif/tools/python/v5.5.5/venv"
activate_venv "${IDF_PYTHON_ENV_PATH:-$venv_default}"

register_idf_completions

printf '%s\n' "Environment setup complete for the current shell session."
printf '%s\n' "These changes will be lost when you close this terminal."
printf '%s\n' "You are now using IDF version $IDF_VERSION."

# Sync selection with eim_idf.json for IDEs (silent on failure)
if [ -n "$_EIM_BIN" ] && [ -x "$_EIM_BIN" ]; then
    "$_EIM_BIN" select "v5.5.5" >>/dev/null 2>&1 && printf '%s\n' "eim select v5.5.5"
fi
