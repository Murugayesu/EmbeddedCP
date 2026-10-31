/**
 * Driver downloads, kept to chips that really need one.
 *
 * A device absent from these sets is bound by the operating system's class
 * driver, so suggesting a download for it would send someone chasing a fault
 * that does not exist. The WCH split matters for the same reason: the CH340
 * family needs CH341SER on Windows, while the CH343 and CH910x family are CDC
 * devices Windows 10 and later bind on their own, and they have a different
 * vendor package when that goes wrong.
 */

import type { DriverSet } from './types.js';

export const WCH: DriverSet = {
  win32: {
    name: 'WCH CH34x VCP driver',
    url: 'https://www.wch-ic.com/downloads/CH341SER_EXE.html',
  },
  darwin: {
    name: 'WCH CH34x VCP driver for macOS',
    url: 'https://www.wch-ic.com/downloads/CH34XSER_MAC_ZIP.html',
    bundled: 'recent',
  },
};

export const WCH_CDC: DriverSet = {
  win32: {
    name: 'WCH CH343 CDC driver',
    url: 'https://www.wch-ic.com/downloads/CH343SER_EXE.html',
    bundled: 'recent',
  },
  darwin: {
    name: 'WCH CH34x VCP driver for macOS',
    url: 'https://www.wch-ic.com/downloads/CH34XSER_MAC_ZIP.html',
    bundled: 'recent',
  },
};

const SILABS_URL = 'https://www.silabs.com/developer-tools/usb-to-uart-bridge-vcp-drivers';
export const SILABS: DriverSet = {
  win32: { name: 'Silicon Labs CP210x VCP driver', url: SILABS_URL },
  darwin: { name: 'Silicon Labs CP210x VCP driver', url: SILABS_URL, bundled: 'recent' },
};

const FTDI_URL = 'https://ftdichip.com/drivers/vcp-drivers/';
export const FTDI: DriverSet = {
  win32: { name: 'FTDI VCP driver', url: FTDI_URL },
  darwin: { name: 'FTDI VCP driver', url: FTDI_URL, bundled: 'always' },
};

export const STLINK: DriverSet = {
  win32: {
    name: 'ST-LINK USB driver (STSW-LINK009)',
    url: 'https://www.st.com/en/development-tools/stsw-link009.html',
  },
};

export const SEGGER: DriverSet = {
  win32: {
    name: 'SEGGER J-Link software and drivers',
    url: 'https://www.segger.com/downloads/jlink/',
  },
};
