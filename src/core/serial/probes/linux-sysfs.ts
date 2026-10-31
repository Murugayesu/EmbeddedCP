/**
 * Asking Linux what is plugged in, including the devices with no serial node.
 *
 * Everything is read from `/sys/bus/usb/devices`, so this needs no `lsusb` and
 * no subprocess, which matters on a minimal image and inside a container. The
 * `serialport` lister shells out to `udevadm`, so this is also the only source of
 * ports where that is missing.
 *
 * sysfs answers a question the other two platforms cannot: each USB interface
 * has a `driver` link, so "no port" splits into distinct failures. No driver at
 * all usually means the module is absent, often because the kernel was upgraded
 * and the machine has not rebooted. `usbfs` means a userspace program took the
 * interface away from the serial driver, and on Ubuntu that program is brltty.
 *
 * The layouts below are from kernel documentation
 * (Documentation/ABI/stable/sysfs-bus-usb, Documentation/usb/) and have never
 * been read on a real Linux machine. [R]
 */

import type { Logger } from '../../logging.js';
import type { HostFs } from '../../os/host-fs.js';
import { listIfPresent, readIfPresent } from '../../os/host-fs.js';
import { UDEV_RULES_ADVICE } from '../../os/linux-access.js';
import { BRLTTY_ADVICE, brlttyRulesMatch, readBrlttyRules } from '../../os/linux-host.js';
import type { ProbedPort, ProbedUsbDevice, UsbDeviceProbe, UsbProbeResult } from '../enumerator.js';
import { expectsSerialPort, normalizeId } from '../usb-ids.js';

export const SYS_USB_DEVICES = '/sys/bus/usb/devices';

const CACHE_TTL_MS = 5_000;

/** `1-1.4` is a device, `1-1.4:1.0` an interface, and `usb1` a root hub. */
const DEVICE_NAME = /^\d+-\d+(?:\.\d+)*$/;
const TTY_NAME = /^tty[A-Za-z][A-Za-z0-9]*$/;

export interface SysfsInterface {
  name: string;
  /** Basename of the `driver` link. Absent when nothing has bound the interface. */
  driver?: string;
  ttys: string[];
}

export interface SysfsUsbDevice {
  name: string;
  vendorId: string;
  productId: string;
  serialNumber?: string;
  manufacturer?: string;
  product?: string;
  /** `/dev/bus/usb/BBB/DDD`, the node libusb-based tools have to open. */
  usbNode?: string;
  interfaces: SysfsInterface[];
}

/**
 * The tty names under an interface. A usb-serial driver nests them as
 * `<iface>/ttyUSB0/tty/ttyUSB0` and `cdc_acm` as `<iface>/tty/ttyACM0`; the first
 * level alone tells both apart, without following either to the end.
 */
async function interfaceTtys(hostFs: HostFs, base: string): Promise<string[]> {
  const entries = await listIfPresent(hostFs, base);
  const direct = entries.filter((e) => TTY_NAME.test(e));
  if (direct.length > 0) return direct;
  if (!entries.includes('tty')) return [];
  return (await listIfPresent(hostFs, `${base}/tty`)).filter((e) => TTY_NAME.test(e));
}

async function readInterface(hostFs: HostFs, name: string): Promise<SysfsInterface> {
  const base = `${SYS_USB_DEVICES}/${name}`;
  const link = await hostFs.readlink(`${base}/driver`).catch(() => undefined);
  const iface: SysfsInterface = { name, ttys: await interfaceTtys(hostFs, base) };
  const driver = link?.split('/').pop();
  if (driver) iface.driver = driver;
  return iface;
}

async function readDevice(
  hostFs: HostFs,
  name: string,
  all: string[],
): Promise<SysfsUsbDevice | undefined> {
  const base = `${SYS_USB_DEVICES}/${name}`;
  const vendorId = await readIfPresent(hostFs, `${base}/idVendor`);
  const productId = await readIfPresent(hostFs, `${base}/idProduct`);
  // A device can vanish between the listing and this read; that is not a fault.
  if (!vendorId || !productId) return undefined;

  const device: SysfsUsbDevice = {
    name,
    vendorId: normalizeId(vendorId),
    productId: normalizeId(productId),
    interfaces: [],
  };
  const serial = await readIfPresent(hostFs, `${base}/serial`);
  if (serial) device.serialNumber = serial;
  const manufacturer = await readIfPresent(hostFs, `${base}/manufacturer`);
  if (manufacturer) device.manufacturer = manufacturer;
  const product = await readIfPresent(hostFs, `${base}/product`);
  if (product) device.product = product;

  const bus = await readIfPresent(hostFs, `${base}/busnum`);
  const dev = await readIfPresent(hostFs, `${base}/devnum`);
  if (bus && dev) device.usbNode = `/dev/bus/usb/${bus.padStart(3, '0')}/${dev.padStart(3, '0')}`;

  const prefix = `${name}:`;
  for (const entry of all) {
    if (entry.startsWith(prefix)) device.interfaces.push(await readInterface(hostFs, entry));
  }
  return device;
}

/** Every attached USB device. An absent `/sys/bus/usb`, as in WSL1 or a container, is empty. */
export async function readSysfsUsbDevices(hostFs: HostFs): Promise<SysfsUsbDevice[]> {
  const all = await listIfPresent(hostFs, SYS_USB_DEVICES);
  const out: SysfsUsbDevice[] = [];
  for (const name of all.filter((e) => DEVICE_NAME.test(e)).sort()) {
    const device = await readDevice(hostFs, name, all);
    if (device) out.push(device);
  }
  return out;
}

/**
 * Hardware a tool reaches through libusb rather than a serial port, so a
 * permission problem appears as a tool error instead of a missing port.
 */
const DIRECT_USB: ReadonlyArray<{ vendorId: string; productIds?: RegExp }> = [
  { vendorId: '0483', productIds: /^(?:3744|3748|374[a-f]|375[2-7]|df11)$/ }, // ST-Link, STM32 DFU
  { vendorId: '1366' }, // SEGGER J-Link
  { vendorId: '0d28', productIds: /^0204$/ }, // DAPLink
  { vendorId: '2e8a', productIds: /^(?:0003|000c|000f)$/ }, // Pico BOOTSEL, Debug Probe
  { vendorId: '303a', productIds: /^100[12]$/ }, // ESP USB-JTAG
  { vendorId: '1915', productIds: /^52[01]f$/ }, // Nordic DFU
  { vendorId: '16c0', productIds: /^0478$/ }, // Teensy HalfKay
];

export function needsDirectUsb(vendorId: string, productId: string): boolean {
  return DIRECT_USB.some(
    (d) => d.vendorId === vendorId && (d.productIds === undefined || d.productIds.test(productId)),
  );
}

const MODULE_FOR_VENDOR: Record<string, string> = {
  '1a86': 'ch341',
  '10c4': 'cp210x',
  '0403': 'ftdi_sio',
};

interface ProbeContext {
  /** Text of installed brltty rules; undefined when brltty is not installed. */
  brlttyRules?: string;
  /** usbfs nodes this process cannot open. */
  deniedNodes: ReadonlySet<string>;
}

type Problem = NonNullable<ProbedUsbDevice['problem']>;

/** Why a device with no tty has none, from what its interfaces are bound to. */
function diagnoseNoTty(device: SysfsUsbDevice, ctx: ProbeContext): Problem | undefined {
  if (!expectsSerialPort(device.vendorId, device.productId)) return undefined;
  const claimed = device.interfaces.some((i) => i.driver === 'usbfs');
  const unbound = device.interfaces.every((i) => i.driver === undefined);

  const named =
    ctx.brlttyRules !== undefined &&
    brlttyRulesMatch(ctx.brlttyRules, device.vendorId, device.productId);
  if (named && (claimed || unbound)) {
    return {
      code: 'LINUX_BRLTTY',
      explanation: 'brltty is taking this device away from its serial driver.',
      driverMissing: false,
      remediation: [...BRLTTY_ADVICE],
    };
  }
  if (claimed) {
    return {
      code: 'LINUX_USBFS_CLAIMED',
      explanation: 'A program has claimed this device directly, so no serial port exists for it.',
      driverMissing: false,
      remediation: [
        'Close anything using the device over libusb, such as a debugger or a flashing tool.',
        'Run `sudo lsof /dev/bus/usb/*/*` to see which program holds it.',
      ],
    };
  }
  if (unbound) {
    const module = MODULE_FOR_VENDOR[device.vendorId];
    return {
      code: 'LINUX_NO_DRIVER',
      explanation: 'No kernel driver is bound to this device.',
      driverMissing: true,
      remediation: [
        module
          ? `Load the driver: \`sudo modprobe ${module}\`.`
          : 'Check `dmesg` for what the kernel said when the device was plugged in.',
        'If that reports a missing module, the kernel was probably upgraded since the last boot: reboot.',
      ],
    };
  }
  return undefined;
}

function usbAccessProblem(device: SysfsUsbDevice, ctx: ProbeContext): Problem | undefined {
  if (!device.usbNode || !ctx.deniedNodes.has(device.usbNode)) return undefined;
  return {
    code: 'LINUX_NO_USB_ACCESS',
    explanation: `This user cannot open ${device.usbNode}, so tools will fail with a permission error.`,
    driverMissing: false,
    remediation: [...UDEV_RULES_ADVICE],
  };
}

function describe(device: SysfsUsbDevice): string {
  const name = device.product ?? `USB device ${device.vendorId}:${device.productId}`;
  return device.manufacturer ? `${name} (${device.manufacturer})` : name;
}

export function toProbeResult(devices: SysfsUsbDevice[], ctx: ProbeContext): UsbProbeResult {
  const probed: ProbedUsbDevice[] = [];
  const ports: ProbedPort[] = [];
  for (const device of devices) {
    const ttys = device.interfaces.flatMap((i) => i.ttys);
    const entry: ProbedUsbDevice = {
      description: describe(device),
      vendorId: device.vendorId,
      productId: device.productId,
    };
    if (device.serialNumber) entry.serialNumber = device.serialNumber;
    const first = ttys[0];
    if (first) entry.portPath = `/dev/${first}`;

    const access = usbAccessProblem(device, ctx);
    if (access) entry.usbAccessDenied = true;
    const problem = (first ? undefined : diagnoseNoTty(device, ctx)) ?? access;
    if (problem) entry.problem = problem;
    probed.push(entry);

    for (const tty of ttys) {
      const port: ProbedPort = {
        path: `/dev/${tty}`,
        vendorId: device.vendorId,
        productId: device.productId,
        description: entry.description,
      };
      if (device.serialNumber) port.serialNumber = device.serialNumber;
      ports.push(port);
    }
  }
  return { kind: 'linux-sysfs', devices: probed, ports };
}

export interface LinuxSysfsProbeDeps {
  fs: HostFs;
  logger: Logger;
}

export class LinuxSysfsProbe implements UsbDeviceProbe {
  readonly kind = 'linux-sysfs' as const;
  private cache?: { at: number; result: UsbProbeResult };

  constructor(private readonly deps: LinuxSysfsProbeDeps) {}

  async scan(options: { refresh?: boolean } = {}): Promise<UsbProbeResult> {
    const now = Date.now();
    if (!options.refresh && this.cache && now - this.cache.at < CACHE_TTL_MS) {
      return this.cache.result;
    }
    const devices = await readSysfsUsbDevices(this.deps.fs);
    const result = toProbeResult(devices, await this.context(devices));
    this.cache = { at: now, result };
    this.deps.logger.debug('linux sysfs probe complete', {
      devices: result.devices.length,
      ports: result.ports.length,
    });
    return result;
  }

  /** Rule files are only read once a device is short of a port. */
  private async context(devices: SysfsUsbDevice[]): Promise<ProbeContext> {
    const { fs } = this.deps;
    const deniedNodes = new Set<string>();
    for (const device of devices) {
      const node = device.usbNode;
      if (!node || !needsDirectUsb(device.vendorId, device.productId)) continue;
      const open = await fs.accessReadWrite(node).then(
        () => true,
        () => false,
      );
      if (!open) deniedNodes.add(node);
    }
    const anyWithoutTty = devices.some((d) => d.interfaces.every((i) => i.ttys.length === 0));
    if (!anyWithoutTty) return { deniedNodes };
    const brlttyRules = await readBrlttyRules(fs);
    return brlttyRules === undefined ? { deniedNodes } : { deniedNodes, brlttyRules };
  }
}
