/**
 * The fixed script behind `rpi_info`.
 *
 * A constant, and the only thing this adapter ever runs on a Pi. It takes no
 * input, so no tool argument can reach it. It runs through `sh -s` from stdin,
 * both over ssh and on a local Pi, so there is one code path and one parser.
 *
 * Because the shell reads the script from stdin, any command that also reads
 * stdin would swallow the rest of the script, hence `</dev/null` on vcgencmd.
 *
 * Each section is a `@@name` line so one failing command costs one fact. `@@end`
 * shows the output was not cut short. `/proc/cpuinfo` is not read: it holds the
 * board's serial number. `vcgencmd` is optional, since Ubuntu lacks it by default
 * and it needs the `video` group.
 */
export const RPI_INFO_SCRIPT = `section() { printf '\\n@@%s\\n' "$1"; }
section model
[ -r /proc/device-tree/model ] && tr -d '\\000' < /proc/device-tree/model
section os
[ -r /etc/os-release ] && cat /etc/os-release
section kernel
uname -r
section arch
uname -m
section temp
command -v vcgencmd >/dev/null 2>&1 && vcgencmd measure_temp </dev/null 2>&1
section throttled
command -v vcgencmd >/dev/null 2>&1 && vcgencmd get_throttled </dev/null 2>&1
section mem
grep -E '^(MemTotal|MemAvailable):' /proc/meminfo 2>/dev/null
section disk
df -kP / 2>/dev/null
section devices
ls -1 /dev/i2c-* /dev/spidev* /dev/serial0 2>/dev/null
section config
for f in /boot/firmware/config.txt /boot/config.txt; do
  if [ -r "$f" ]; then
    echo "file=$f"
    grep -E '^[[:space:]]*(dtparam=(i2c_arm|i2c|spi)=|enable_uart=)' "$f"
    break
  fi
done
section end
exit 0
`;
