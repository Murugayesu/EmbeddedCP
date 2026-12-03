/**
 * The Linux doctor end to end, from a host that is not Linux.
 *
 * The filesystem is a fixture and `serialport` is mocked with a list and nothing
 * else, so `new SerialPort` would throw. Together with the fake filesystem refusing
 * `/dev` reads, that makes opening a port during a doctor run a test failure.
 * Everything here is `[R]`: no check has run on a real Linux machine.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../../../src/core/config/schema.js';
import { silentLogger } from '../../../src/core/logging.js';
import type { ProcessIdentity } from '../../../src/core/os/host-fs.js';
import { buildOsInfo } from '../../../src/core/os/platform.js';
import { SerialPortEnumerator } from '../../../src/core/serial/enumerator.js';
import { ToolchainLocator } from '../../../src/core/toolchain/locator.js';
import { renderDoctor, runDoctor } from '../../../src/tools/doctor.js';
import { FakeProcessRunner } from '../../helpers/fake-runner.js';
import { FakeHostFs, hostFs, loadHostFixture } from '../core/os/fake-host-fs.js';

const native = vi.hoisted(() => ({ ports: [] as unknown[] }));
vi.mock('serialport', () => ({ SerialPort: { list: async () => native.ports } }));

const identity: ProcessIdentity = { uid: 1000, gids: [1000], user: 'dev' };

async function doctor(fs: FakeHostFs, env: NodeJS.ProcessEnv = {}, arch = 'x64') {
  const logger = silentLogger();
  const os = buildOsInfo('linux', { arch, env, homeDir: '/home/dev' });
  const data = await runDoctor(
    {
      os,
      config: { projectRoots: [] } as unknown as Config,
      locator: new ToolchainLocator({ os, runner: new FakeProcessRunner(), logger }),
      enumerator: new SerialPortEnumerator(logger, { os, hostFs: fs }),
      version: '0.0.0',
      hostFs: fs,
      identity,
    },
    false,
  );
  const linux = data.reports.find((r) => r.scope === 'linux');
  if (!linux) throw new Error('expected a linux report');
  const byId = (id: string) => linux.checks.find((c) => c.id === id);
  return { data, linux, byId };
}

beforeEach(() => {
  native.ports = [];
});

describe('a Linux host', () => {
  it('names the group and the exact command for a port it cannot open', async () => {
    native.ports = [{ path: '/dev/ttyUSB0', vendorId: '1a86', productId: '7523' }];
    const { byId } = await doctor(await hostFs('host-pc-phantom-ttys.json'));
    const access = byId('linux-serial-access');
    expect(access?.status).toBe('fail');
    expect(access?.summary).toContain('dialout');
    expect(access?.remediation?.[0]).toBe('Run: sudo usermod -aG dialout dev');
  });

  it('warns about group membership before any board is plugged in', async () => {
    const { byId } = await doctor(await hostFs('host-pc-phantom-ttys.json'));
    expect(byId('linux-serial-access')?.status).toBe('warn');
  });

  it('reports brltty taking a CH340', async () => {
    const { byId } = await doctor(await hostFs('sysfs-ch340-taken-by-brltty.json'));
    expect(byId('linux-brltty')?.status).toBe('fail');
  });

  it('only mentions brltty in passing when nothing it matches is attached', async () => {
    const fs = await hostFs('sysfs-ch340-taken-by-brltty.json', 'sysfs-healthy-boards.json');
    const { byId } = await doctor(fs);
    expect(byId('linux-brltty')?.status).not.toBe('ok');
  });

  it('warns about ModemManager only once it has a port to interfere with', async () => {
    const fixture = await loadHostFixture('host-pc-phantom-ttys.json');
    const fs = new FakeHostFs({
      ...fixture,
      files: { ...fixture.files, '/proc/812/comm': 'ModemManager\n' },
    });
    expect((await doctor(fs)).byId('linux-modemmanager')).toBeUndefined();

    native.ports = [{ path: '/dev/ttyACM0', vendorId: '2341', productId: '0043' }];
    expect((await doctor(fs)).byId('linux-modemmanager')?.status).toBe('warn');
  });

  it('fails a debug probe this user cannot open, even with its VCP working', async () => {
    const { byId } = await doctor(await hostFs('sysfs-stlink-usb-denied.json'));
    const udev = byId('linux-udev');
    expect(udev?.status).toBe('fail');
    expect(udev?.remediation?.join(' ')).toContain('99-embedded-mcp.rules');
  });

  it('does not count absent probe rules against a machine with no probe', async () => {
    const { byId } = await doctor(await hostFs('host-pc-phantom-ttys.json'));
    expect(byId('linux-udev')?.status).toBe('skip');
  });

  it('explains WSL2', async () => {
    const { byId } = await doctor(await hostFs('host-wsl2.json'));
    const wsl = byId('linux-wsl');
    expect(wsl?.status).toBe('warn');
    expect(wsl?.remediation?.join(' ')).toContain('usbipd attach --wsl');
  });

  it('warns about a host confined in a snap', async () => {
    const fs = await hostFs('host-pc-phantom-ttys.json');
    const { byId } = await doctor(fs, { SNAP_NAME: 'arduino-cli' });
    expect(byId('linux-snap-arduino-cli')?.status).toBe('warn');
  });
});

describe('safety with real hardware attached', () => {
  it('diagnoses every failure without reading a device node', async () => {
    native.ports = [{ path: '/dev/ttyUSB0', vendorId: '1a86', productId: '7523' }];
    const fs = await hostFs(
      'host-pc-phantom-ttys.json',
      'sysfs-stlink-usb-denied.json',
      'sysfs-ch340-taken-by-brltty.json',
    );
    await doctor(fs);
    expect(fs.reads.length).toBeGreaterThan(0);
    expect(fs.deviceReads).toEqual([]);
  });
});

describe('a Raspberry Pi host', () => {
  it('exposes the model, and prints it in the header', async () => {
    const { data } = await doctor(await hostFs('host-pi4.json'), {}, 'arm64');
    expect(data.server.hostBoard?.model).toBe('Raspberry Pi 4 Model B Rev 1.4');
    expect(renderDoctor(data)).toContain('(Raspberry Pi 4 Model B Rev 1.4)');
  });

  it('flags the console sitting on the UART', async () => {
    const { byId } = await doctor(await hostFs('host-pi4.json'), {}, 'arm64');
    expect(byId('linux-host-board')?.remediation?.join(' ')).toContain('do_serial_cons');
  });

  it('says the UART may need enabling, and what an ARMv6 board cannot run', async () => {
    const { byId } = await doctor(await hostFs('host-pi-zero-no-serial0.json'), {}, 'arm');
    const steps = byId('linux-host-board')?.remediation?.join(' ');
    expect(steps).toContain('do_serial_hw');
    expect(steps).toContain('ARMv6');
    expect(steps).toContain('Node 22');
  });

  it('names the config file for images on both sides of Bookworm', async () => {
    const { byId } = await doctor(await hostFs('host-pi-zero-no-serial0.json'), {}, 'arm');
    const steps = byId('linux-host-board')?.remediation?.join(' ');
    expect(steps).toContain('/boot/firmware/config.txt');
    expect(steps).toContain('/boot/config.txt');
  });
});

describe('the doctor on other platforms', () => {
  it('adds no Linux report, and reads no Linux files', async () => {
    const logger = silentLogger();
    const os = buildOsInfo('darwin');
    const fs = await hostFs('host-pi4.json');
    const data = await runDoctor(
      {
        os,
        config: { projectRoots: [] } as unknown as Config,
        locator: new ToolchainLocator({ os, runner: new FakeProcessRunner(), logger }),
        enumerator: new SerialPortEnumerator(logger, { os, probe: null, hostFs: fs }),
        version: '0.0.0',
        hostFs: fs,
      },
      false,
    );
    expect(data.reports.map((r) => r.scope)).toEqual(['core', 'toolchains']);
    expect(data.server.hostBoard).toBeUndefined();
    expect(fs.reads).toEqual([]);
  });
});

describe('advice for a missing tool', () => {
  it('never tells a Linux user to run brew', async () => {
    const { data } = await doctor(await hostFs('host-pc-phantom-ttys.json'));
    expect(renderDoctor(data)).not.toContain('brew install');
    expect(renderDoctor(data)).not.toContain('macOS has not blocked');
  });
});

describe('port probe caching in runDoctor', () => {
  it('warns about incomplete USB diagnosis even when a native port is listed', async () => {
    const logger = silentLogger();
    const os = buildOsInfo('win32', { env: { SystemRoot: 'C:\\Windows' } });
    const enumerator = {
      backendStatus: async () => ({ native: 'available' }),
      list: async () => [{ path: 'COM13', chip: 'CH340' }],
      probeIssue: () => 'PnP service unavailable',
    } as unknown as SerialPortEnumerator;
    const data = await runDoctor(
      {
        os,
        config: { projectRoots: [] } as unknown as Config,
        locator: new ToolchainLocator({ os, runner: new FakeProcessRunner(), logger }),
        enumerator,
        version: '0.0.0',
      },
      false,
    );

    const ports = data.reports[0]?.checks.find((item) => item.id === 'ports');
    expect(ports?.status).toBe('warn');
    expect(ports?.summary).toContain('other boards may be missing');
    expect(ports?.detail).toContain('PnP service unavailable');
  });

  it('reports an OS probe failure without claiming no board is connected', async () => {
    const logger = silentLogger();
    const os = buildOsInfo('win32', { env: { SystemRoot: 'C:\\Windows' } });
    const enumerator = new SerialPortEnumerator(logger, {
      os,
      probe: {
        kind: 'windows-pnp',
        scan: async () => {
          throw new Error('PnP service unavailable');
        },
      },
    });
    const data = await runDoctor(
      {
        os,
        config: { projectRoots: [] } as unknown as Config,
        locator: new ToolchainLocator({ os, runner: new FakeProcessRunner(), logger }),
        enumerator,
        version: '0.0.0',
      },
      false,
    );

    const ports = data.reports[0]?.checks.find((item) => item.id === 'ports');
    expect(ports?.status).toBe('warn');
    expect(ports?.summary).toContain('USB probe is unavailable');
    expect(ports?.detail).toContain('PnP service unavailable');
  });

  it('runs a live probe on first default call, reuses cached devices on repeat, and rescans when refresh is true', async () => {
    const logger = silentLogger();
    const os = buildOsInfo('win32', { env: { SystemRoot: 'C:\\Windows' } });
    let scans = 0;
    let cachedResult:
      | {
          kind: 'windows-pnp';
          devices: Array<{
            description: string;
            vendorId: string;
            productId: string;
            problem: { code: string; explanation: string; driverMissing: boolean };
          }>;
          ports: [];
        }
      | undefined;

    const enumerator = new SerialPortEnumerator(logger, {
      os,
      probe: {
        kind: 'windows-pnp',
        scan: async (opts) => {
          if (!opts?.refresh && cachedResult) return cachedResult;
          scans += 1;
          cachedResult = {
            kind: 'windows-pnp',
            devices: [
              {
                description: 'USB-SERIAL CH340',
                vendorId: '1a86',
                productId: '7523',
                problem: {
                  code: 'CM_28',
                  explanation: 'The driver for this device is not installed.',
                  driverMissing: true,
                },
              },
            ],
            ports: [],
          };
          return cachedResult;
        },
      },
    });

    const deps = {
      os,
      config: { projectRoots: [] } as unknown as Config,
      locator: new ToolchainLocator({ os, runner: new FakeProcessRunner(), logger }),
      enumerator,
      version: '0.0.0',
    };

    const first = await runDoctor(deps, false);
    expect(scans).toBe(1);
    expect(first.reports[0]?.checks.find((c) => c.id === 'ports')?.status).toBe('fail');

    const second = await runDoctor(deps, false);
    expect(scans).toBe(1);
    expect(second.reports[0]?.checks.find((c) => c.id === 'ports')?.status).toBe('fail');

    await runDoctor(deps, true);
    expect(scans).toBe(2);
  });
});
