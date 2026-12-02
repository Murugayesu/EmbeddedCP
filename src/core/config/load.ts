/**
 * Assembling the configuration.
 *
 * Precedence, lowest to highest: built-in defaults, the JSON config file,
 * environment variables, then command-line flags. Environment variables carry
 * the MCPB `user_config` answers, so they must beat the file a user may also
 * have on disk.
 */

import fs from 'node:fs/promises';
import { z } from 'zod';
import { EmbeddedError } from '../errors.js';
import type { LogLevel } from '../logging.js';
import { isLogLevel } from '../logging.js';
import type { OsInfo } from '../os/platform.js';
import {
  configDir,
  cacheDir as defaultCacheDir,
  lockDir as defaultLockDir,
} from '../os/platform.js';
import type { AdapterId, Config, ConfirmPolicy, SerialBackendId } from './schema.js';
import { CONFIRM_POLICIES, ConfigSchema, SERIAL_BACKENDS } from './schema.js';

export interface CliOverrides {
  projectRoots?: string[];
  logLevel?: LogLevel;
  configFile?: string;
  toolPaths?: Record<string, string>;
}

export interface LoadedConfig {
  /** Settings that were ignored, for the caller to show. */
  warnings: string[];
  config: Config;
  sources: {
    file?: string;
    envKeys: string[];
    cliKeys: string[];
  };
}

/**
 * MCPB leaves an unset optional `user_config` value as an empty string or as
 * the literal `${user_config.x}` placeholder. Both mean "the user did not
 * answer", and treating the placeholder as a real path produces baffling
 * "no such file" errors.
 */
function envValue(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const raw = env[key];
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.startsWith('${')) return undefined;
  return trimmed;
}

function envBool(env: NodeJS.ProcessEnv, key: string): boolean | undefined {
  const raw = envValue(env, key);
  if (raw === undefined) return undefined;
  return ['1', 'true', 'yes', 'on'].includes(raw.toLowerCase());
}

function envInt(env: NodeJS.ProcessEnv, key: string): number | undefined {
  const raw = envValue(env, key);
  if (raw === undefined) return undefined;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : undefined;
}

export async function loadConfig(os: OsInfo, cli: CliOverrides = {}): Promise<LoadedConfig> {
  const env = os.env;
  const envKeys: string[] = [];
  const cliKeys: string[] = [];
  const track = (list: string[], key: string, value: unknown) => {
    if (value !== undefined) list.push(key);
    return value;
  };

  // 1. File
  const explicitFile = cli.configFile ?? envValue(env, 'EMBEDDED_MCP_CONFIG');
  const filePath = explicitFile ?? os.path.join(configDir(os), 'config.json');
  const fileData = await readConfigFile(filePath, explicitFile !== undefined);

  // 2. Environment
  const envToolPaths: Record<string, string> = {};
  const toolPathEnv: Array<[string, string]> = [
    ['arduino-cli', 'ARDUINO_CLI_PATH'],
    ['idf.py', 'IDF_PATH'],
    ['esptool', 'ESPTOOL_PATH'],
    ['openocd', 'OPENOCD_PATH'],
    ['stm32-programmer-cli', 'STM32_PROGRAMMER_CLI_PATH'],
    ['nrfutil', 'NRFUTIL_PATH'],
    ['pio', 'PIO_PATH'],
    ['picotool', 'PICOTOOL_PATH'],
    ['mpremote', 'MPREMOTE_PATH'],
    ['probe-rs', 'PROBE_RS_PATH'],
    ['ssh', 'SSH_PATH'],
    ['scp', 'SCP_PATH'],
  ];
  for (const [id, key] of toolPathEnv) {
    const v = envValue(env, key);
    if (v !== undefined) {
      envToolPaths[id] = v;
      envKeys.push(key);
    }
  }

  const envRoots = envValue(env, 'EMBEDDED_MCP_PROJECT_ROOTS');
  const envConfig: Record<string, unknown> = {
    toolPaths: Object.keys(envToolPaths).length > 0 ? envToolPaths : undefined,
    projectRoots: envRoots ? envRoots.split(os.delimiter).filter(Boolean) : undefined,
    defaults: dropUndefined({
      port: track(envKeys, 'EMBEDDED_MCP_DEFAULT_PORT', envValue(env, 'EMBEDDED_MCP_DEFAULT_PORT')),
      fqbn: track(envKeys, 'EMBEDDED_MCP_DEFAULT_FQBN', envValue(env, 'EMBEDDED_MCP_DEFAULT_FQBN')),
      baud: track(envKeys, 'EMBEDDED_MCP_DEFAULT_BAUD', envInt(env, 'EMBEDDED_MCP_DEFAULT_BAUD')),
    }),
    serial: dropUndefined({
      backend: track(
        envKeys,
        'EMBEDDED_MCP_SERIAL_BACKEND',
        enumValue(envValue(env, 'EMBEDDED_MCP_SERIAL_BACKEND'), SERIAL_BACKENDS),
      ),
    }),
    safety: dropUndefined({
      confirm: track(
        envKeys,
        'EMBEDDED_MCP_CONFIRM',
        enumValue(envValue(env, 'EMBEDDED_MCP_CONFIRM'), CONFIRM_POLICIES),
      ),
      allowMassErase: track(
        envKeys,
        'EMBEDDED_MCP_ALLOW_MASS_ERASE',
        envBool(env, 'EMBEDDED_MCP_ALLOW_MASS_ERASE'),
      ),
      allowIrreversible: track(
        envKeys,
        'EMBEDDED_MCP_ALLOW_IRREVERSIBLE',
        envBool(env, 'EMBEDDED_MCP_ALLOW_IRREVERSIBLE'),
      ),
    }),
    limits: dropUndefined({
      maxResultChars: track(
        envKeys,
        'EMBEDDED_MCP_MAX_RESULT_CHARS',
        envInt(env, 'EMBEDDED_MCP_MAX_RESULT_CHARS'),
      ),
      defaultTimeoutMs: track(
        envKeys,
        'EMBEDDED_MCP_DEFAULT_TIMEOUT_MS',
        envInt(env, 'EMBEDDED_MCP_DEFAULT_TIMEOUT_MS'),
      ),
    }),
    adapters: parseAdapters(envValue(env, 'EMBEDDED_MCP_ADAPTERS')),
    cacheDir: envValue(env, 'EMBEDDED_MCP_CACHE_DIR'),
    lockDir: envValue(env, 'EMBEDDED_MCP_LOCK_DIR'),
    logLevel: isLogLevel(envValue(env, 'EMBEDDED_MCP_LOG_LEVEL'))
      ? envValue(env, 'EMBEDDED_MCP_LOG_LEVEL')
      : undefined,
    logFormat: enumValue(envValue(env, 'EMBEDDED_MCP_LOG_FORMAT'), ['pretty', 'json'] as const),
  };
  if (envRoots) envKeys.push('EMBEDDED_MCP_PROJECT_ROOTS');

  // 3. CLI
  const cliConfig: Record<string, unknown> = {
    projectRoots: track(cliKeys, '--allowed-root', cli.projectRoots),
    logLevel: track(cliKeys, '--log-level', cli.logLevel),
    toolPaths: track(cliKeys, '--tool-path', cli.toolPaths),
  };

  const merged = mergeDeep(
    mergeDeep(fileData ?? {}, dropUndefined(envConfig)),
    dropUndefined(cliConfig),
  );

  const parsed = ConfigSchema.safeParse(merged);
  if (!parsed.success) {
    throw new EmbeddedError('INVALID_ARGUMENT', 'The configuration is not valid.', {
      details: { issues: z.treeifyError(parsed.error) },
      remediation: ['Correct the reported settings in the config file or environment.'],
    });
  }

  const config = parsed.data;
  const warnings: string[] = [];
  // A relative path means a different folder to each process, so locks would not meet.
  if (config.lockDir && !os.path.isAbsolute(config.lockDir)) {
    warnings.push(
      `Ignoring the lock directory "${config.lockDir}": it must be an absolute path. Using the default.`,
    );
    config.lockDir = undefined;
  }
  config.cacheDir ??= defaultCacheDir(os);
  config.lockDir ??= defaultLockDir(os);

  return {
    config,
    sources: { file: fileData ? filePath : undefined, envKeys, cliKeys },
    warnings,
  };
}

async function readConfigFile(
  path: string,
  explicit: boolean,
): Promise<Record<string, unknown> | undefined> {
  let text: string;
  try {
    text = await fs.readFile(path, 'utf8');
  } catch (err) {
    if (!explicit && (err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new EmbeddedError('INVALID_ARGUMENT', `The config file at ${path} could not be read.`, {
      hint: err instanceof Error ? err.message : String(err),
      remediation: ['Check the config file path and read permissions.'],
      cause: err,
    });
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('the top level must be a JSON object');
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    throw new EmbeddedError('INVALID_ARGUMENT', `The config file at ${path} could not be read.`, {
      hint: err instanceof Error ? err.message : String(err),
      remediation: ['Fix the JSON syntax, or delete the file to fall back to defaults.'],
      cause: err,
    });
  }
}

function parseAdapters(raw: string | undefined): AdapterId[] | undefined {
  if (!raw || raw === 'auto' || raw === 'all') return undefined;
  const ids = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  // Left unfiltered so the schema rejects a typo. Dropping it quietly would turn
  // a setting meant to narrow the tool list into one that widens it.
  return ids.length > 0 ? (ids as AdapterId[]) : undefined;
}

function enumValue<T extends readonly string[]>(
  raw: string | undefined,
  allowed: T,
): T[number] | undefined {
  if (raw === undefined) return undefined;
  return (allowed as readonly string[]).includes(raw) ? (raw as T[number]) : undefined;
}

function dropUndefined<T extends Record<string, unknown>>(obj: T): Partial<T> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined) continue;
    if (typeof v === 'object' && v !== null && !Array.isArray(v) && Object.keys(v).length === 0)
      continue;
    out[k] = v;
  }
  return out as Partial<T>;
}

function mergeDeep(
  base: Record<string, unknown>,
  overlay: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(overlay)) {
    const existing = out[key];
    const bothPlainObjects =
      typeof value === 'object' &&
      value !== null &&
      !Array.isArray(value) &&
      typeof existing === 'object' &&
      existing !== null &&
      !Array.isArray(existing);
    out[key] = bothPlainObjects
      ? mergeDeep(existing as Record<string, unknown>, value as Record<string, unknown>)
      : value;
  }
  return out;
}

export type { ConfirmPolicy, SerialBackendId };
