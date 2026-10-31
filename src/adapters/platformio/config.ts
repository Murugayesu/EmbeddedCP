/**
 * What a project's configuration says, and what this server refuses to run.
 *
 * The configuration comes from `pio project config --json-output`, not from
 * reading `platformio.ini`. A hand parser would miss what the real file relies on:
 * `extends`, a shared `[env]` section, and `extra_configs` that add environments
 * from other files (all three verified on 6.2.0 to arrive merged in that output).
 * Those are also exactly how a `targets` line could hide from a text search.
 *
 * Passing an explicit `-t` already makes a project's `targets` inert. Refusing
 * such a project as well is deliberate: a project that asks for `fuses` when
 * built is one nobody should be flashing unread, and a failure here costs one
 * clear message, while a bug in the first defence would cost a chip.
 *
 * `extra_scripts` runs arbitrary Python inside every build, and no check here can
 * constrain that. `project-code.ts` finds it, and everything else in a project
 * that runs as code on the host, and asks for confirmation first.
 */

import { EmbeddedError } from '../../core/errors.js';
import { assertEnvName } from './argv.js';

export interface PioEnvironment {
  name: string;
  platform?: string;
  board?: string;
  frameworks: string[];
  uploadProtocol?: string;
  /** May be a wildcard, and is never used as the target; see `tools/upload.ts`. */
  uploadPort?: string;
  targets: string[];
  uploadCommand?: string;
  uploadFlags: string[];
  extraScripts: string[];
  /** Every option this environment ends up with, inherited ones included, as value lists. */
  options: Record<string, string[]>;
}

export interface ProjectConfig {
  environments: PioEnvironment[];
  defaultEnvs: string[];
  coreDir?: string;
  buildDir?: string;
  /** The `[platformio]` section as value lists: it applies to every environment. */
  platformio: Record<string, string[]>;
}

type RawOption = [string, unknown];
type RawSection = [string, RawOption[]];

/** Tolerates a banner before the JSON: `pio system info` printed one on its first run. */
export function jsonFrom(stdout: string): unknown {
  const start = stdout.search(/^[[{]/m);
  if (start < 0) throw new Error('no JSON in the output');
  return JSON.parse(stdout.slice(start));
}

function asList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String);
  return typeof value === 'string' && value.length > 0 ? [value] : [];
}

function asText(value: unknown): string | undefined {
  return asList(value)[0];
}

/**
 * PlatformIO's own `parse_multi_values`. List options arrive as arrays, but an
 * option it does not know arrives as a raw string, newlines and comments included,
 * and a check that saw only the first line would miss the rest.
 */
export function multiValues(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  const items = Array.isArray(value)
    ? value.flatMap((v) => String(v).split('\n'))
    : String(value).split(String(value).includes('\n') ? '\n' : ', ');
  return items
    .map((item) => item.trim())
    .filter((item) => item.length > 0 && !item.startsWith(';') && !item.startsWith('#'))
    .map((item) => item.replace(/\s+;.*$/, '').trim());
}

/**
 * An option's value from the sections it can come from, nearest first: PlatformIO's
 * `walk_options` order, and the child's value replaces the parent's.
 *
 * The real output already has this merged (`config-multi.stdout.json`), so on 6.2.0
 * this changes nothing. It is here because the checks fed by it fail silently: if a
 * later version printed sections unmerged, `[env]` would stop being read with no
 * error anywhere.
 */
function resolveOptions(sections: Map<string, RawOption[]>, root: string): Map<string, unknown> {
  const merged = new Map<string, unknown>();
  const queue = ['env', root];
  const seen = new Set<string>();
  for (let name = queue.pop(); name !== undefined; name = queue.pop()) {
    if (seen.has(name)) continue;
    seen.add(name);
    const options = sections.get(name) ?? [];
    for (const [option, value] of options) {
      if (!merged.has(option)) merged.set(option, value);
    }
    queue.push(...multiValues(new Map(options).get('extends')));
  }
  return merged;
}

function valueLists(options: Iterable<[string, unknown]>): Record<string, string[]> {
  return Object.fromEntries([...options].map(([name, value]) => [name, multiValues(value)]));
}

export function parseProjectConfig(stdout: string): ProjectConfig {
  const sections = jsonFrom(stdout) as RawSection[];
  const bySection = new Map(sections);
  const config: ProjectConfig = { environments: [], defaultEnvs: [], platformio: {} };

  for (const [section, options] of sections) {
    if (section === 'platformio') {
      const values = new Map(options);
      config.platformio = valueLists(options);
      config.defaultEnvs = asList(values.get('default_envs'));
      const coreDir = asText(values.get('core_dir'));
      const buildDir = asText(values.get('build_dir'));
      if (coreDir) config.coreDir = coreDir;
      if (buildDir) config.buildDir = buildDir;
      continue;
    }
    if (!section.startsWith('env:')) continue;

    const values = resolveOptions(bySection, section);
    const env: PioEnvironment = {
      name: section.slice('env:'.length),
      frameworks: multiValues(values.get('framework')),
      targets: multiValues(values.get('targets')),
      uploadFlags: multiValues(values.get('upload_flags')),
      extraScripts: multiValues(values.get('extra_scripts')),
      options: valueLists(values),
    };
    const set = (key: 'platform' | 'board' | 'uploadProtocol' | 'uploadPort', raw: string) => {
      const value = asText(values.get(raw));
      if (value) env[key] = value;
    };
    set('platform', 'platform');
    set('board', 'board');
    set('uploadProtocol', 'upload_protocol');
    set('uploadPort', 'upload_port');
    // Whole, not the first line: the destructive check reads all of it.
    const command = asList(values.get('upload_command')).join('\n');
    if (command) env.uploadCommand = command;
    config.environments.push(env);
  }
  return config;
}

/**
 * Targets a project may name without being refused. An allowlist, because
 * platforms define their own: `fuses`, `bootloader`, `erase`, `erase_upload`,
 * `uploadeep`, `uploadfs`, and whatever a future platform adds. `upload` and
 * `monitor` are common in real projects and are ignored under an explicit `-t`.
 */
const HARMLESS_TARGETS = new Set([
  'buildprog',
  'checkprogsize',
  'size',
  'sizedata',
  'compiledb',
  'upload',
  'monitor',
]);

export function assertSafeTargets(envs: readonly PioEnvironment[]): void {
  const refused = envs.flatMap((env) =>
    env.targets
      .filter((t) => !HARMLESS_TARGETS.has(t.toLowerCase()))
      .map((target) => ({ env: env.name, target })),
  );
  const first = refused[0];
  if (!first) return;
  throw new EmbeddedError(
    'NEVER_ALLOWED',
    `Environment ${first.env} sets \`targets = ${first.target}\`, which this server will not run ` +
      'alongside a build or upload. Nothing was built or written.',
    {
      hint: 'Targets such as fuses, erase and bootloader can leave a chip unusable or unrecoverable.',
      remediation: [
        'Remove that target from the `targets` line in platformio.ini, or from the [env] section or extended environment it comes from.',
        'If the operation is really wanted, the user can run it in their own terminal.',
      ],
      details: { refused },
    },
  );
}

/**
 * Upload settings that name what actually runs on the host, checked for the
 * operations this server never exposes.
 *
 * This is a safety net, not a boundary. A regular expression over a shell string
 * can never be complete: a wrapper script, a variable or a split word gets past it,
 * and a form nobody listed here is simply not seen. It exists to stop the plain
 * spelling of a destructive command even after someone has said yes. The real gate
 * on a project's `upload_command` is the confirmation in `project-code.ts`, and a
 * match here refuses regardless of that confirmation.
 */
const DESTRUCTIVE_UPLOAD = new RegExp(
  [
    // avrdude fuses and lock bits.
    '(?:[lhe]fuse|fuses?|efuse\\d*|lock):w:',
    // ESP eFuses and secure boot.
    'espefuse|espsecure|burn[_-]?(?:efuse|key)',
    // esptool erase_flash and erase_region, nrfjprog --eraseall and --eraseuicr, openocd erase_sector.
    'erase[_-]?(?:flash|all|region|sector|page|uicr|chip)',
    // --chip-erase, mass_erase, dfu-util :mass-erase, nrfjprog --sectoranduicrerase.
    '(?:chip|mass|bulk|sector\\w*)[_-]?erase',
    // STM32_Programmer_CLI -e all.
    '(?:^|\\s)(?:-e|--erase)[\\s=]+all\\b',
    // A subcommand of a tool that also has safe ones.
    '\\b(?:st-flash|pyocd|probe-rs|picotool|nrfutil)\\b[^\\n]*\\s(?:erase|unlock)\\b',
    // Nordic readback protection, and the mass erase that clears it.
    '--rbp\\b|--recover\\b|\\bdevice\\s+recover\\b|approtect|protection-set',
    // STM32 read protection and option bytes.
    '\\brdp\\b|option[_-]?bytes?|options_(?:write|load)|(?:^|\\s)-ob(?:\\s|$)|read[_-]?(?:un)?protect|(?:^|\\s)-rdu\\b',
    // openocd's lock and protect commands.
    '\\bstm32\\w*\\s+(?:un)?lock\\b|\\bflash\\s+protect\\b',
    // RP2350 one-time programmable memory.
    '\\botp\\s+(?:set|load|write)\\b',
  ].join('|'),
  'i',
);

export function assertSafeUploadSettings(env: PioEnvironment): void {
  const settings = [env.uploadCommand ?? '', ...env.uploadFlags];
  const found = settings.find((s) => DESTRUCTIVE_UPLOAD.test(s));
  if (found === undefined) return;
  throw new EmbeddedError(
    'NEVER_ALLOWED',
    `Environment ${env.name} has an upload setting that would write fuses, lock bits or protection, or erase the chip: \`${found}\`. Nothing was built or written.`,
    {
      remediation: [
        'Remove it from upload_command or upload_flags in platformio.ini.',
        'If the operation is really wanted, the user can run it in their own terminal.',
      ],
      details: { env: env.name, setting: found },
    },
  );
}

/**
 * What a person should see before a project's upload is trusted, beyond what
 * `project-code.ts` already lists: flags are not a finding, but they are not nothing.
 */
export function projectUploadNotes(env: PioEnvironment): string[] {
  if (env.uploadFlags.length === 0) return [];
  return [`The project adds uploader flags: ${env.uploadFlags.join(' ')}`];
}

function names(config: ProjectConfig): string {
  return config.environments.map((e) => e.name).join(', ');
}

function unknownEnv(wanted: string, config: ProjectConfig): EmbeddedError {
  return new EmbeddedError('INVALID_ARGUMENT', `This project has no environment \`${wanted}\`.`, {
    remediation: [`Pass one of: ${names(config)}.`],
    details: { env: wanted, environments: config.environments.map((e) => e.name) },
  });
}

function findEnv(config: ProjectConfig, wanted: string): PioEnvironment {
  const name = assertEnvName(wanted);
  const env = config.environments.find((e) => e.name === name);
  if (!env) throw unknownEnv(wanted, config);
  return env;
}

function requireEnvironments(config: ProjectConfig, project: string): void {
  if (config.environments.length > 0) return;
  throw new EmbeddedError(
    'UNSUPPORTED_PROJECT',
    `${project} has a platformio.ini with no [env:<name>] section, so there is nothing to build.`,
    { remediation: ['Call pio_init with a board to add one.'], details: { project } },
  );
}

/**
 * Which environments a build covers. `pio run` with no `-e` builds every
 * environment, or every `default_envs` one: on a project with twenty boards that
 * is an hour nobody asked for, so several environments have to be asked for.
 */
export function chooseBuildEnvs(
  config: ProjectConfig,
  project: string,
  args: { env?: string | undefined; allEnvs?: boolean | undefined },
): PioEnvironment[] {
  requireEnvironments(config, project);
  if (args.env !== undefined && args.allEnvs) {
    throw new EmbeddedError('INVALID_ARGUMENT', 'Pass either `env` or `allEnvs`, not both.', {
      remediation: ['Name one environment, or set allEnvs: true to build them all.'],
    });
  }
  if (args.env !== undefined) return [findEnv(config, args.env)];
  if (args.allEnvs) return config.environments;

  const only = config.environments[0];
  if (config.environments.length === 1 && only) return [only];
  const preferred = config.defaultEnvs[0];
  if (config.defaultEnvs.length === 1 && preferred) return [findEnv(config, preferred)];

  throw new EmbeddedError(
    'INVALID_ARGUMENT',
    `This project has ${config.environments.length} environments (${names(config)}), and building them all can take a long time.`,
    {
      remediation: ['Pass `env` to build one, or allEnvs: true to build every one of them.'],
      details: {
        environments: config.environments.map((e) => e.name),
        defaultEnvs: config.defaultEnvs,
      },
    },
  );
}

/** An upload never falls back to `default_envs`: each environment can be a different board. */
export function chooseUploadEnv(
  config: ProjectConfig,
  project: string,
  wanted: string | undefined,
): PioEnvironment {
  requireEnvironments(config, project);
  if (wanted !== undefined) return findEnv(config, wanted);
  const only = config.environments[0];
  if (config.environments.length === 1 && only) return only;
  throw new EmbeddedError(
    'INVALID_ARGUMENT',
    `This project has ${config.environments.length} environments (${names(config)}), so the board to write is ambiguous.`,
    {
      hint: 'Each environment can be a different board; flashing the wrong build is a real risk.',
      remediation: ['Pass `env` with the one that matches the connected board.'],
      details: { environments: config.environments.map((e) => e.name) },
    },
  );
}
