/**
 * Server configuration.
 *
 * Settings arrive from three places that all end up here: environment variables
 * (which is also how Claude Desktop delivers MCPB `user_config` answers), an
 * optional JSON file, and command-line flags. Parsing them into one validated
 * shape keeps the precedence rules in a single readable place.
 */

import { z } from 'zod';
import { LOG_LEVELS } from '../logging.js';

export const ADAPTER_IDS = [
  'arduino',
  'espidf',
  'stm32',
  'platformio',
  'pico',
  'micropython',
  'probe',
  'rpi',
] as const;
export type AdapterId = (typeof ADAPTER_IDS)[number];

export const SERIAL_BACKENDS = ['auto', 'native', 'arduino-cli'] as const;
export type SerialBackendId = (typeof SERIAL_BACKENDS)[number];

export const CONFIRM_POLICIES = ['destructive', 'always', 'never'] as const;
export type ConfirmPolicy = (typeof CONFIRM_POLICIES)[number];

export const ConfigSchema = z
  .object({
    toolPaths: z
      .object({
        'arduino-cli': z.string().optional(),
        'idf.py': z.string().optional(),
        esptool: z.string().optional(),
        openocd: z.string().optional(),
        'stm32-programmer-cli': z.string().optional(),
        nrfutil: z.string().optional(),
        'arm-none-eabi-gcc': z.string().optional(),
        python: z.string().optional(),
        pio: z.string().optional(),
        picotool: z.string().optional(),
        mpremote: z.string().optional(),
        'probe-rs': z.string().optional(),
        ssh: z.string().optional(),
        scp: z.string().optional(),
      })
      .strict()
      .prefault({}),
    /** Directories the server may build and flash from. Empty means nothing is allowed. */
    projectRoots: z.array(z.string()).default([]),
    defaults: z
      .object({
        port: z.string().optional(),
        fqbn: z.string().optional(),
        baud: z.number().int().min(300).max(4_000_000).default(115_200),
      })
      .strict()
      .prefault({}),
    serial: z
      .object({
        backend: z.enum(SERIAL_BACKENDS).default('auto'),
        bufferBytes: z
          .number()
          .int()
          .min(4096)
          .max(8 * 1024 * 1024)
          .default(1024 * 1024),
        idleTtlMs: z.number().int().min(10_000).default(600_000),
        maxSessions: z.number().int().min(1).max(16).default(4),
      })
      .strict()
      .prefault({}),
    safety: z
      .object({
        confirm: z.enum(CONFIRM_POLICIES).default('destructive'),
        allowMassErase: z.boolean().default(false),
        allowIrreversible: z.boolean().default(false),
      })
      .strict()
      .prefault({}),
    limits: z
      .object({
        maxResultChars: z.number().int().min(1000).max(500_000).default(40_000),
        defaultTimeoutMs: z.number().int().min(1000).default(120_000),
        buildTimeoutMs: z.number().int().min(1000).default(600_000),
      })
      .strict()
      .prefault({}),
    adapters: z.array(z.enum(ADAPTER_IDS)).optional(),
    cacheDir: z.string().optional(),
    lockDir: z.string().optional(),
    logLevel: z.enum(LOG_LEVELS).default('info'),
    logFormat: z.enum(['pretty', 'json']).default('pretty'),
  })
  .strict();

export type Config = z.infer<typeof ConfigSchema>;
export type ToolPathKey = keyof Config['toolPaths'];
