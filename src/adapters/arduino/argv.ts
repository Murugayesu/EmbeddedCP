/**
 * Argument vectors for every arduino-cli subcommand this adapter runs.
 *
 * These are pure functions with no I/O so a dry run can show the exact command
 * without executing it, and so a test can assert the vector rather than a string
 * that has already lost its word boundaries.
 *
 * Two conventions hold throughout. Every positional argument goes after a `--`
 * separator, which stops a sketch name or a search term that begins with a dash
 * from being read as a flag. And `--json --no-color` is appended to every
 * invocation: in 1.5.x these are global flags accepted by all subcommands, and
 * `--json` moves errors out of stderr and into a parseable `error` field.
 *
 * Every flag used here was read from `arduino-cli <cmd> --help` on 1.5.1.
 */

/** Applied to every invocation; `--json` also changes how failures are reported. */
const OUTPUT_FLAGS = ['--json', '--no-color'];

function build(subcommand: string[], flags: string[], positionals: string[] = []): string[] {
  const argv = [...subcommand, ...flags, ...OUTPUT_FLAGS];
  if (positionals.length > 0) argv.push('--', ...positionals);
  return argv;
}

/** Validated and merged by `board-manager.ts`; empty means leave the flag off. */
export interface IndexOptions {
  additionalUrls?: readonly string[];
}

/**
 * A global flag taking one comma-separated value. It replaces the configured
 * list rather than adding to it, so callers pass the merged list.
 */
function indexFlags(options: IndexOptions): string[] {
  const urls = options.additionalUrls ?? [];
  return urls.length > 0 ? ['--additional-urls', urls.join(',')] : [];
}

export function versionArgv(): string[] {
  return build(['version'], []);
}

export function configDumpArgv(): string[] {
  return build(['config', 'dump'], []);
}

export interface BoardListRequest {
  /** Restricts the listing to ports whose detected board matches this FQBN. */
  fqbn?: string;
  /** How long the discovery daemon is given to answer, as a Go duration ("5s"). */
  discoveryTimeout?: string;
}

export function boardListArgv(req: BoardListRequest = {}): string[] {
  const flags: string[] = [];
  if (req.fqbn) flags.push('--fqbn', req.fqbn);
  if (req.discoveryTimeout) flags.push('--discovery-timeout', req.discoveryTimeout);
  return build(['board', 'list'], flags);
}

export function boardDetailsArgv(
  fqbn: string,
  options: { full?: boolean } & IndexOptions = {},
): string[] {
  const flags = ['--fqbn', fqbn, ...indexFlags(options)];
  if (options.full) flags.push('--full');
  return build(['board', 'details'], flags);
}

export function boardListAllArgv(
  query?: string,
  options: { showHidden?: boolean } & IndexOptions = {},
): string[] {
  const flags = [...indexFlags(options), ...(options.showHidden ? ['--show-hidden'] : [])];
  return build(['board', 'listall'], flags, query ? [query] : []);
}

/**
 * Unlike `board listall`, this also returns boards of cores that are in an index
 * but not installed, so it is the one that can answer "which core has this board?".
 */
export function boardSearchArgv(
  query?: string,
  options: { showHidden?: boolean } & IndexOptions = {},
): string[] {
  const flags = [...indexFlags(options), ...(options.showHidden ? ['--show-hidden'] : [])];
  return build(['board', 'search'], flags, query ? [query] : []);
}

export function coreListArgv(
  options: { all?: boolean; updatable?: boolean } & IndexOptions = {},
): string[] {
  const flags = indexFlags(options);
  if (options.all) flags.push('--all');
  if (options.updatable) flags.push('--updatable');
  return build(['core', 'list'], flags);
}

export function coreUpdateIndexArgv(options: IndexOptions = {}): string[] {
  return build(['core', 'update-index'], indexFlags(options));
}

export function coreInstallArgv(
  spec: string,
  options: { noOverwrite?: boolean } & IndexOptions = {},
): string[] {
  const flags = indexFlags(options);
  if (options.noOverwrite) flags.push('--no-overwrite');
  // Post-install scripts install USB drivers and udev rules and can block on a
  // prompt; the CLI only skips them by default when it thinks it is interactive.
  // Ran for nine cores on 1.5.1 for Windows; every install exited 0.
  flags.push('--skip-post-install');
  return build(['core', 'install'], flags, [spec]);
}

export function libSearchArgv(query: string): string[] {
  // Without this the index for a common term is megabytes of per-release
  // metadata that no caller of this adapter reads.
  return build(['lib', 'search'], ['--omit-releases-details'], [query]);
}

export function libListArgv(
  options: { all?: boolean; updatable?: boolean; fqbn?: string } = {},
): string[] {
  const flags: string[] = [];
  if (options.all) flags.push('--all');
  if (options.updatable) flags.push('--updatable');
  if (options.fqbn) flags.push('--fqbn', options.fqbn);
  return build(['lib', 'list'], flags);
}

export function libInstallArgv(spec: string, options: { noDeps?: boolean } = {}): string[] {
  const flags = options.noDeps ? ['--no-deps'] : [];
  return build(['lib', 'install'], flags, [spec]);
}

export type WarningLevel = 'none' | 'default' | 'more' | 'all';

export interface CompileRequest extends IndexOptions {
  /** Absolute, already checked against the allowed roots. */
  sketch: string;
  fqbn: string;
  buildPath?: string;
  warnings?: WarningLevel;
  exportBinaries?: boolean;
  /** Directories holding library collections, passed as repeated --libraries. */
  libraries?: string[];
  clean?: boolean;
}

export function compileArgv(req: CompileRequest): string[] {
  const flags = ['--fqbn', req.fqbn, ...indexFlags(req)];
  if (req.buildPath) flags.push('--build-path', req.buildPath);
  if (req.warnings) flags.push('--warnings', req.warnings);
  if (req.exportBinaries) flags.push('--export-binaries');
  if (req.clean) flags.push('--clean');
  // Repeated rather than comma-joined: a directory name may contain a comma.
  for (const dir of req.libraries ?? []) flags.push('--libraries', dir);
  return build(['compile'], flags, [req.sketch]);
}

/**
 * Asks where a build of this sketch would go, without building it.
 *
 * Verified on 1.5.1 for Windows: exits 0, reports the default build directory
 * in `builder_result.build_path`, compiles nothing, and leaves an existing
 * build directory's files untouched. The flag takes an optional value, so the
 * bare form must not be followed by something it could swallow; `--json` is
 * a flag and is not.
 */
export function compileShowPropertiesArgv(
  sketch: string,
  fqbn: string,
  options: IndexOptions = {},
): string[] {
  return build(
    ['compile'],
    ['--fqbn', fqbn, ...indexFlags(options), '--show-properties'],
    [sketch],
  );
}

export interface UploadRequest extends IndexOptions {
  /** Absolute, already checked against the allowed roots. */
  sketch: string;
  fqbn: string;
  /**
   * Absent only for an upload the caller explicitly marked `noPort`. The
   * uploader then picks the device itself, so `tools/upload.ts` never reaches
   * this state by inference.
   */
  port?: string;
  /** Discovery protocol of a port that is not plain serial: dfu, teensy, uf2conv, network. */
  protocol?: string;
  programmer?: string;
  verify?: boolean;
  /**
   * The directory whose binaries are flashed. `arduino_upload` always sets it,
   * so the binaries it checked are the ones arduino-cli reads, rather than
   * whatever the CLI's own default lookup would find.
   */
  buildPath?: string;
}

export function uploadArgv(req: UploadRequest): string[] {
  const flags = ['--fqbn', req.fqbn, ...indexFlags(req)];
  if (req.port) flags.push('--port', req.port);
  if (req.protocol) flags.push('--protocol', req.protocol);
  if (req.programmer) flags.push('--programmer', req.programmer);
  if (req.verify) flags.push('--verify');
  if (req.buildPath) flags.push('--build-path', req.buildPath);
  return build(['upload'], flags, [req.sketch]);
}
