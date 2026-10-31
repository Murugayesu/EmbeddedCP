/**
 * The JSON arduino-cli actually emits, and what this adapter turns it into.
 *
 * Two sets of types live here. The `Raw*` ones mirror the CLI's own snake_case
 * output, declared with every field optional because a field that is present for
 * one subcommand or one platform is routinely absent for another: `libraries` is
 * missing entirely from a search with no hits, `diagnostics` is null after a link
 * failure, `executable_sections_size` is null exactly when a build overflows.
 * The exported ones are the shape the rest of the adapter reads.
 *
 * Keeping the mapping in one file means a CLI release that renames a field
 * changes this module and nothing else.
 *
 * Every shape below was read off recorded 1.5.1 output in
 * test/fixtures/arduino-cli/1.5.1/darwin.
 */

export interface ArduinoDirectories {
  /** The sketchbook: where user sketches and manually installed libraries live. */
  user?: string;
  /** Arduino15: installed cores, tools and the package index. */
  data?: string;
  downloads?: string;
}

export interface DetectedPort {
  address: string;
  label?: string;
  protocol?: string;
  protocolLabel?: string;
  hardwareId?: string;
  properties?: Record<string, string>;
  matchingBoards: Array<{ name?: string; fqbn?: string }>;
}

export interface BoardListing {
  name?: string;
  fqbn?: string;
  platformId?: string;
  platformName?: string;
  installed: boolean;
}

export interface BoardDetails {
  fqbn?: string;
  name?: string;
  version?: string;
  official?: boolean;
  packageName?: string;
  platformName?: string;
  programmers: Array<{ id?: string; name?: string }>;
  identificationProperties: Array<Record<string, string>>;
  toolDependencies: Array<{ name?: string; version?: string }>;
}

export interface PlatformSummary {
  id: string;
  installedVersion?: string;
  latestVersion?: string;
  maintainer?: string;
  name?: string;
  boards: string[];
}

export interface LibrarySearchHit {
  name: string;
  latestVersion?: string;
  author?: string;
  sentence?: string;
  architectures: string[];
  website?: string;
}

/** A search hit with what deciding between libraries needs. */
export interface LibraryCandidate {
  name: string;
  version?: string;
  author?: string;
  /** `Arduino` marks a library Arduino itself publishes; most are `Contributed`. */
  types: string[];
  architectures: string[];
  /** Headers the library declares. Optional for authors, so often absent. */
  providesIncludes: string[];
  /** Libraries `lib install` brings in with this one. */
  dependencies: string[];
}

export interface InstalledLibrary {
  name?: string;
  version?: string;
  location?: string;
  installDir?: string;
  sentence?: string;
}

export interface RawDiagnostic {
  severity?: string;
  message?: string;
  file?: string;
  line?: number;
  column?: number;
  context?: Array<{ message?: string; file?: string; line?: number }>;
  notes?: Array<{ message?: string; file?: string; line?: number; column?: number }>;
}

/** Seen in a 1.5.1 `compile --json` on Windows; only the fields read here are typed. */
export interface RawUsedLibrary {
  name?: string;
  install_dir?: string;
  /** `install_dir` for a flat library, `install_dir\src` for a recursive one. */
  source_dir?: string;
  provides_includes?: string[] | null;
}

export interface RawCompileResult {
  success?: boolean;
  error?: string;
  compiler_out?: string;
  compiler_err?: string;
  builder_result?: {
    build_path?: string;
    /** Libraries the CLI's include resolver picked, even when the compiler then failed. */
    used_libraries?: RawUsedLibrary[] | null;
    diagnostics?: RawDiagnostic[];
    executable_sections_size?: Array<{ name?: string; size?: number; max_size?: number }>;
  } | null;
}

export interface RawPort {
  address?: string;
  label?: string;
  protocol?: string;
  protocol_label?: string;
  hardware_id?: string;
  properties?: Record<string, string>;
}

/**
 * What `upload --json` prints on stdout when it succeeds. The shape is
 * arduino-cli's `uploadResult` (internal/cli/upload/upload.go at v1.5.1); the
 * tail of a real UNO upload ended in `updated_upload_port.hardware_id`, which
 * agrees. [R] No complete success envelope has been recorded: the board was
 * not attached when the fixtures were captured.
 */
export interface RawUploadResult {
  stdout?: string;
  stderr?: string;
  updated_upload_port?: RawPort | null;
}

/**
 * What a failing `upload --json`, or `compile --upload`, prints on stderr. The
 * uploader's own streams are in `output`; `error` alone only ever says "exit
 * status 1". Recorded in test/fixtures/arduino-cli/1.5.1/win32.
 */
export interface RawFailureEnvelope {
  error?: string;
  output?: { stdout?: string; stderr?: string } | null;
}

/** A port as the rest of the adapter reads it, without the board matches `board list` adds. */
export interface UploadPort {
  address: string;
  protocol?: string;
  label?: string;
}

export function toUploadPort(raw: RawPort | null | undefined): UploadPort | undefined {
  if (!raw?.address) return undefined;
  const port: UploadPort = { address: raw.address };
  if (raw.protocol) port.protocol = raw.protocol;
  if (raw.label) port.label = raw.label;
  return port;
}

/** The parts of `build.options.json`, written into every build directory, that are read here. */
export interface RawBuildOptions {
  fqbn?: string;
  sketchLocation?: string;
}

export interface RawVersion {
  VersionString?: string;
  Date?: string;
}

/** `board_manager` is absent when nothing is configured; recorded on 1.5.1. */
export interface RawConfigDump {
  config?: {
    directories?: ArduinoDirectories;
    board_manager?: { additional_urls?: string[] | null } | null;
  };
}

export interface RawBoardList {
  detected_ports?: Array<{
    matching_boards?: Array<{ name?: string; fqbn?: string }>;
    port?: {
      address?: string;
      label?: string;
      protocol?: string;
      protocol_label?: string;
      hardware_id?: string;
      properties?: Record<string, string>;
    };
  }>;
}

/**
 * [R] `matching_boards` and the USB properties were never observed with a board
 * actually attached: the capture machine had none. The empty-list path is real
 * 1.5.1 output; the populated one follows the documented schema, so treat every
 * field here as optional until it is confirmed against hardware.
 */
export function toDetectedPorts(raw: RawBoardList): DetectedPort[] {
  return (raw.detected_ports ?? []).map((entry) => {
    const port = entry.port ?? {};
    return {
      address: port.address ?? '',
      label: port.label,
      protocol: port.protocol,
      protocolLabel: port.protocol_label,
      hardwareId: port.hardware_id,
      properties: port.properties,
      matchingBoards: entry.matching_boards ?? [],
    };
  });
}

export interface RawBoardListAll {
  boards?: Array<{
    name?: string;
    fqbn?: string;
    platform?: {
      metadata?: { id?: string };
      release?: { name?: string; installed?: boolean };
    };
  }>;
}

export function toBoardListings(raw: RawBoardListAll): BoardListing[] {
  return (raw.boards ?? []).map((board) => ({
    name: board.name,
    fqbn: board.fqbn,
    platformId: board.platform?.metadata?.id,
    platformName: board.platform?.release?.name,
    installed: board.platform?.release?.installed === true,
  }));
}

export interface RawBoardDetails {
  fqbn?: string;
  name?: string;
  version?: string;
  official?: boolean;
  package?: { name?: string; maintainer?: string };
  platform?: { name?: string };
  programmers?: Array<{ id?: string; name?: string }>;
  identification_properties?: Array<{ properties?: Record<string, string> }>;
  tools_dependencies?: Array<{ name?: string; version?: string }>;
}

export function toBoardDetails(raw: RawBoardDetails): BoardDetails {
  return {
    fqbn: raw.fqbn,
    name: raw.name,
    version: raw.version,
    official: raw.official,
    packageName: raw.package?.name ?? raw.package?.maintainer,
    platformName: raw.platform?.name,
    programmers: (raw.programmers ?? []).map((p) => ({ id: p.id, name: p.name })),
    identificationProperties: (raw.identification_properties ?? []).flatMap((p) =>
      p.properties ? [p.properties] : [],
    ),
    toolDependencies: (raw.tools_dependencies ?? []).map((t) => ({
      name: t.name,
      version: t.version,
    })),
  };
}

export interface RawCoreList {
  platforms?: Array<{
    id?: string;
    maintainer?: string;
    installed_version?: string;
    latest_version?: string;
    releases?: Record<string, { name?: string; boards?: Array<{ name?: string }> } | undefined>;
  }>;
}

/**
 * `releases` carries every indexed version, not only the installed one, so the
 * platform's name and board list are read out of the installed release.
 */
export function toPlatformSummaries(raw: RawCoreList): PlatformSummary[] {
  return (raw.platforms ?? []).map((platform) => {
    const installed = platform.installed_version
      ? platform.releases?.[platform.installed_version]
      : undefined;
    return {
      id: platform.id ?? 'unknown',
      installedVersion: platform.installed_version,
      latestVersion: platform.latest_version,
      maintainer: platform.maintainer,
      name: installed?.name,
      boards: (installed?.boards ?? []).flatMap((b) => (b.name ? [b.name] : [])),
    };
  });
}

export interface RawLibSearch {
  libraries?: Array<{
    name?: string;
    latest?: {
      version?: string;
      author?: string;
      sentence?: string;
      website?: string;
      architectures?: string[];
      types?: string[];
      provides_includes?: string[];
      dependencies?: Array<{ name?: string }>;
    };
  }>;
}

/** A search with no hits omits `libraries` entirely rather than returning []. */
export function toLibrarySearchHits(raw: RawLibSearch): LibrarySearchHit[] {
  return (raw.libraries ?? []).flatMap((lib) =>
    lib.name
      ? [
          {
            name: lib.name,
            latestVersion: lib.latest?.version,
            author: lib.latest?.author,
            sentence: lib.latest?.sentence,
            architectures: lib.latest?.architectures ?? [],
            website: lib.latest?.website,
          },
        ]
      : [],
  );
}

export function toLibraryCandidates(raw: RawLibSearch): LibraryCandidate[] {
  return (raw.libraries ?? []).flatMap((lib) =>
    lib.name
      ? [
          {
            name: lib.name,
            version: lib.latest?.version,
            author: lib.latest?.author,
            types: lib.latest?.types ?? [],
            architectures: lib.latest?.architectures ?? [],
            providesIncludes: lib.latest?.provides_includes ?? [],
            dependencies: (lib.latest?.dependencies ?? []).flatMap((dep) =>
              dep.name ? [dep.name] : [],
            ),
          },
        ]
      : [],
  );
}

export interface RawLibList {
  installed_libraries?: Array<{
    library?: {
      name?: string;
      version?: string;
      location?: string;
      install_dir?: string;
      sentence?: string;
    };
  }>;
}

export function toInstalledLibraries(raw: RawLibList): InstalledLibrary[] {
  return (raw.installed_libraries ?? []).map((entry) => ({
    name: entry.library?.name,
    version: entry.library?.version,
    location: entry.library?.location,
    installDir: entry.library?.install_dir,
    sentence: entry.library?.sentence,
  }));
}
