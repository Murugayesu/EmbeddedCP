/** Input fields both rpi_* tools share, so they read and validate the same way. */

import { z } from 'zod';

export const hostField = z
  .string()
  .optional()
  .describe('Host name or IPv4 address, optionally user@host, such as pi@raspberrypi.local.');

export const portField = z
  .number()
  .int()
  .min(1)
  .max(65_535)
  .optional()
  .describe('SSH port. Omit for the default, or what ~/.ssh/config says.');
