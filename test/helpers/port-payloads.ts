/**
 * Strings that must never reach a tool as a port, shared so that every adapter is
 * tested against the same list. The first ran calc on a real cmd.exe through SCons;
 * the second gave a real avrdude its own `-U` through arduino-cli's recipe re-split.
 */
export const PORT_PAYLOADS: readonly string[] = [
  'COM5" & calc & "',
  'COM5" "-Ulfuse:w:0xFF:m',
  '$(calc)',
  'COM5$(calc)',
  '`calc`',
  'COM5`calc`',
  'COM5\ncalc',
  'COM5\n',
  '/dev/ttyUSB0\n',
  ' COM5',
  '-Ulfuse:w:0xFF:m',
  '--port',
  'COM*',
  '/dev/tty USB0',
  '/dev/ttyUSB0;calc',
  '/dev/ttyUSB0|calc',
  '/dev/ttyUSB0>calc',
  '/dev/serial/by-id/usb-x"y',
  '/dev/serial/by-id/usb-(x)',
];
