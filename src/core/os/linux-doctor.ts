/**
 * The Linux half of the doctor.
 *
 * These checks exist because on Linux "the toolchain is installed and the board
 * is plugged in" is not the end of the story. A permission, a daemon or a sandbox
 * can each stand between the two, and each shows up to the user as an error that
 * mentions none of them. Every check gathers evidence from the machine, so
 * nothing is reported on a host that is not affected, and a default Ubuntu laptop
 * is not told about ModemManager until a port exists that it could interfere with.
 *
 * Tested only through injected `OsInfo` and fixtures. [R]
 */

import type { DoctorCheck, DoctorReport } from '../diagnostics.js';
import { check, summarize } from '../diagnostics.js';
import type { ProbedUsbDevice } from '../serial/enumerator.js';
import type { HostBoard } from './host-board.js';
import { readPiUartState } from './host-board.js';
import type { HostFs, ProcessIdentity } from './host-fs.js';
import {
  checkTtyAccess,
  missingSerialGroup,
  readGroups,
  UDEV_RULES_ADVICE,
} from './linux-access.js';
import {
  BRLTTY_ADVICE,
  brlttyRulesMatch,
  detectSnaps,
  detectWsl,
  hasOwnRules,
  installedProbeRules,
  MODEMMANAGER_ADVICE,
  readBrlttyRules,
  runningProcesses,
  snapAdvice,
  WSL1_ADVICE,
  WSL2_USB_ADVICE,
} from './linux-host.js';
import type { OsInfo } from './platform.js';

export interface LinuxHostInputs {
  os: OsInfo;
  fs: HostFs;
  identity: ProcessIdentity;
  board: HostBoard | undefined;
  /** Every serial port path, not only the likely boards. */
  ports: string[];
  devices: ProbedUsbDevice[];
  /** Programs that may be sandboxed: this Node, and each located tool. */
  programs: readonly (string | undefined)[];
}

/** Whether a node is one this user could plausibly want, not a phantom on the motherboard. */
function isBoardNode(port: string): boolean {
  return /^\/dev\/tty(?:USB|ACM|AMA|XRUSB)\d/.test(port);
}

async function wslCheck(inputs: LinuxHostInputs): Promise<DoctorCheck | undefined> {
  const wsl = await detectWsl(inputs.os, inputs.fs);
  if (wsl === 'wsl1') {
    return check('linux-wsl', 'WSL', 'warn', 'Running under WSL1, which has no USB devices.', {
      remediation: [...WSL1_ADVICE],
    });
  }
  if (wsl !== 'wsl2') return undefined;
  if (inputs.devices.length > 0) {
    return check('linux-wsl', 'WSL', 'ok', 'Running under WSL2, with USB forwarded from Windows.', {
      detail: `${inputs.devices.length} USB device(s) are attached through usbipd.`,
    });
  }
  return check('linux-wsl', 'WSL', 'warn', 'Running under WSL2, where USB is invisible.', {
    remediation: [...WSL2_USB_ADVICE],
  });
}

async function serialAccessCheck(inputs: LinuxHostInputs): Promise<DoctorCheck> {
  const { fs, identity } = inputs;
  const nodes = inputs.ports.filter(isBoardNode);
  const access = await Promise.all(nodes.map((p) => checkTtyAccess(p, { fs, identity })));
  const denied = access.filter((a) => a.status === 'denied');
  const first = denied[0];
  if (first) {
    return check(
      'linux-serial-access',
      'Serial port permission',
      'fail',
      `This user cannot open ${denied.map((a) => a.port).join(', ')} (group ${first.group}).`,
      { remediation: first.remediation },
    );
  }
  if (nodes.length > 0) {
    return check(
      'linux-serial-access',
      'Serial port permission',
      'ok',
      `This user can open ${nodes.join(', ')}.`,
    );
  }
  // No port to ask yet, but the failure can still be seen coming.
  const missing = missingSerialGroup(await readGroups(fs), identity);
  if (!missing) {
    return check(
      'linux-serial-access',
      'Serial port permission',
      'ok',
      'This user is in the serial group, or none is defined.',
    );
  }
  return check(
    'linux-serial-access',
    'Serial port permission',
    'warn',
    `This process is not in group ${missing.group}, so it will be denied any board plugged in.`,
    { remediation: missing.remediation },
  );
}

async function brlttyCheck(inputs: LinuxHostInputs): Promise<DoctorCheck | undefined> {
  const rules = await readBrlttyRules(inputs.fs);
  if (rules === undefined) return undefined;
  const affected = inputs.devices.filter(
    (d) =>
      d.vendorId !== undefined &&
      d.productId !== undefined &&
      brlttyRulesMatch(rules, d.vendorId, d.productId),
  );
  const taken = affected.filter((d) => d.problem?.code === 'LINUX_BRLTTY');
  if (taken.length > 0) {
    return check(
      'linux-brltty',
      'brltty',
      'fail',
      `brltty has taken ${taken.map((d) => d.description).join(', ')}.`,
      { remediation: [...BRLTTY_ADVICE] },
    );
  }
  return check(
    'linux-brltty',
    'brltty',
    // Shipped by default on Ubuntu, so it only counts against a machine holding
    // hardware it matches. Otherwise it is a warning for the day one is plugged in.
    affected.length > 0 ? 'warn' : 'skip',
    'brltty is installed, and removes the port of a CH340 or CP210x board seconds after it is plugged in.',
    { remediation: [...BRLTTY_ADVICE] },
  );
}

async function modemManagerCheck(
  inputs: LinuxHostInputs,
  rules: string[],
): Promise<DoctorCheck | undefined> {
  const acm = inputs.ports.filter((p) => p.startsWith('/dev/ttyACM'));
  if (acm.length === 0 || hasOwnRules(rules)) return undefined;
  const running = await runningProcesses(inputs.fs, ['ModemManager']);
  if (!running.has('ModemManager')) return undefined;
  return check(
    'linux-modemmanager',
    'ModemManager',
    'warn',
    `ModemManager is running and will probe ${acm.join(', ')}.`,
    { remediation: [...MODEMMANAGER_ADVICE] },
  );
}

function udevCheck(inputs: LinuxHostInputs, rules: string[]): DoctorCheck {
  const denied = inputs.devices.filter((d) => d.usbAccessDenied);
  if (denied.length > 0) {
    return check(
      'linux-udev',
      'USB probe permission',
      'fail',
      `This user cannot open ${denied.map((d) => d.description).join(', ')}, so tools will fail with a permission error.`,
      {
        detail: rules.length > 0 ? `Rules present: ${rules.join(', ')}` : 'No probe rules found.',
        remediation: [...UDEV_RULES_ADVICE],
      },
    );
  }
  if (rules.length > 0) {
    return check('linux-udev', 'USB probe permission', 'ok', `Rules present: ${rules.join(', ')}.`);
  }
  // Nothing is broken until a probe is attached, and many users never attach one.
  return check(
    'linux-udev',
    'USB probe permission',
    'skip',
    'No udev rules for debug probes are installed. ST-Link, J-Link, CMSIS-DAP, Pico and DFU devices will need them.',
    { remediation: [...UDEV_RULES_ADVICE] },
  );
}

function snapChecks(inputs: LinuxHostInputs): DoctorCheck[] {
  return detectSnaps(inputs.os, inputs.programs).map((found) =>
    check(
      `linux-snap-${found.snap}`,
      `Snap: ${found.snap}`,
      'warn',
      `${found.path} comes from a snap, which may not be able to reach /dev.`,
      { remediation: snapAdvice(found.snap) },
    ),
  );
}

/** Official Node builds stopped at ARMv7, though `serialport` still ships an ARMv6 binary. */
const ARMV6_NODE_NOTE =
  'This board is ARMv6. nodejs.org publishes no Node 22 build for it, so use an unofficial build from unofficial-builds.nodejs.org, or a 64-bit-capable Pi.';

async function hostBoardCheck(inputs: LinuxHostInputs): Promise<DoctorCheck | undefined> {
  const { board } = inputs;
  if (!board) return undefined;
  if (board.family !== 'raspberry-pi') {
    return check('linux-host-board', 'Host board', 'ok', board.model);
  }

  const uart = await readPiUartState(inputs.fs);
  const notes: string[] = [];
  if (board.armv6) notes.push(ARMV6_NODE_NOTE);
  if (uart.console) {
    notes.push(
      `The kernel console is on the GPIO UART (console=${uart.console}), so a board wired there will fight it. Disable it: \`sudo raspi-config nonint do_serial_cons 1\`, then reboot.`,
    );
  }
  if (!uart.enabled) {
    notes.push(
      'The GPIO UART is not enabled, so /dev/serial0 does not exist. Enable it: `sudo raspi-config nonint do_serial_hw 0`, or add `enable_uart=1` to /boot/firmware/config.txt (/boot/config.txt before Bookworm), then reboot.',
    );
  }
  return check(
    'linux-host-board',
    'Host board',
    notes.length > 0 ? 'warn' : 'ok',
    uart.enabled ? `${board.model}, GPIO UART on /dev/serial0.` : `${board.model}.`,
    { remediation: notes },
  );
}

/** Everything Linux-specific, as a report of its own alongside `core` and `toolchains`. */
export async function linuxHostReport(inputs: LinuxHostInputs): Promise<DoctorReport> {
  const rules = await installedProbeRules(inputs.fs);
  const checks = [
    await hostBoardCheck(inputs),
    await wslCheck(inputs),
    await serialAccessCheck(inputs),
    await brlttyCheck(inputs),
    await modemManagerCheck(inputs, rules),
    udevCheck(inputs, rules),
    ...snapChecks(inputs),
  ].filter((c) => c !== undefined);
  return { scope: 'linux', status: summarize(checks), checks };
}
