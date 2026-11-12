/**
 * What a board's platform says about how it is uploaded to.
 *
 * Read from `board details --show-properties=expanded`, the property set the
 * upload itself expands, so nothing here is a table of boards going stale. It
 * opens no port and touches no device, which is what lets a dry run answer these
 * questions.
 *
 * The question that matters most is whether an upload may run with no port at
 * all, and getting it wrong destroys firmware. Some uploaders really do find
 * their own target (dfu-util by USB id, picotool by BOOTSEL, a mass-storage copy
 * by drive label). But an uploader that takes a port and is simply not given one
 * can auto-detect: esptool does, and writes to whichever chip it reaches first.
 * Reading the wrong property makes those two look alike. esp32's main
 * `upload.pattern` has no port in it at all, because `--port` lives in
 * `upload.pattern_args` (recorded on esp32:esp32 3.3.12).
 *
 * So portless needs two independent conditions: the uploader is on an allowlist
 * of tools known to select their own target, AND no upload property mentions a
 * port. A new tool, or a recipe this module misreads, fails towards requiring a
 * port. Even then the caller has to ask with `noPort: true`; nothing here is a
 * fallback for a port that could not be found.
 */

export interface UploadProfile {
  /** The `tools.<id>` block the platform uploads with. */
  tool?: string;
  /** False only when no upload property refers to a port. */
  usesPort: boolean;
  /** True when the caller may ask for an upload with no port. */
  portless: boolean;
  /** Native USB: the board is reset by opening its port at 1200 baud. */
  touch1200: boolean;
  /**
   * The board can come back on another port. arduino-cli then uploads to
   * whichever new port appears, so the port given is where it starts, not
   * necessarily what is written to.
   */
  portMayChange: boolean;
  /**
   * The upload would erase the chip first. Read from the value rather than an option
   * name so a menu in a core nobody here has read is caught too: esp32, esp8266 and
   * rp2040 all report `upload.erase_cmd`, empty unless a board option sets it.
   */
  erases: boolean;
  /** What the upload recipe flashes, most specific first. Empty when it does not say. */
  imageExtensions: string[];
  /** What the upload recipe does beyond the sketch, when the uploader is avrdude. */
  uploadEffects?: RecipeEffects;
  /** The same for the recipe arduino-cli runs instead when a `programmer` is given. */
  programEffects?: RecipeEffects;
}

/** What one avrdude recipe does to a chip besides writing the sketch to flash. */
export interface RecipeEffects {
  /**
   * The whole chip is erased first, either asked for with `-e` or left to avrdude,
   * which erases before writing flash unless `-D` is given [R: avrdude's manual].
   * Through a programmer that takes the bootloader with it.
   */
  erasesChip: boolean;
  /** Memories other than flash it writes, such as `fuse2`, `lock` or `eeprom`. */
  writes: string[];
}

/** `-U mem:w:...`, with or without a space and the quotes recipes put around it. */
const MEMORY_WRITE = /(?:^|\s)"?-U\s*"?([A-Za-z0-9_]+):w:/g;
const flag = (name: string) => new RegExp(`(?:^|\\s)"?${name}"?(?=\\s|$)`);

/**
 * Read from the recipe text rather than a list of boards, so a core nobody here has
 * read is judged by what it does. The Nano Every's stock recipe is the reason: it
 * erases and writes `fuse2`, `fuse5` and `fuse8` on every upload.
 */
export function avrdudeEffects(pattern: string): RecipeEffects {
  const memories = [...pattern.matchAll(MEMORY_WRITE)].map((m) => (m[1] ?? '').toLowerCase());
  const writesFlash = memories.includes('flash');
  return {
    erasesChip: flag('-e').test(pattern) || (writesFlash && !flag('-D').test(pattern)),
    writes: [...new Set(memories.filter((m) => m !== 'flash'))],
  };
}

/**
 * Uploaders that find their target without a port, read from their recipes in
 * arduino:renesas_uno 1.6.0, rp2040:rp2040 6.3.1 and STMicroelectronics:stm32
 * 3.0.0. stm32CubeProg over SWD or DFU qualifies; its serial mode puts a port in
 * `upload.options`, which the second condition catches.
 */
const SELF_TARGETING_TOOLS: ReadonlySet<string> = new Set([
  'dfu-util',
  'picotool',
  'massStorageCopy',
  'stm32CubeProg',
]);

const PORT_REFERENCE = /\{(?:serial\.port|upload\.port\.)/;
const IMAGE_REFERENCE = /\{build\.project_name\}((?:\.[A-Za-z0-9_-]+)+)/g;

export function uploadProfile(props: ReadonlyMap<string, string>): UploadProfile {
  const tool = props.get('upload.tool.default') ?? props.get('upload.tool');
  const toolPrefix = tool ? `tools.${tool}.upload.` : undefined;

  let usesPort = false;
  const images: string[] = [];
  for (const [key, value] of props) {
    const inTool = toolPrefix !== undefined && key.startsWith(toolPrefix);
    if ((inTool || key.startsWith('upload.')) && PORT_REFERENCE.test(value)) usesPort = true;
    if (inTool && !key.includes('network')) {
      for (const match of value.matchAll(IMAGE_REFERENCE)) {
        if (match[1]) images.push(match[1]);
      }
    }
  }

  const touch1200 = props.get('upload.use_1200bps_touch') === 'true';
  const profile: UploadProfile = {
    usesPort,
    portless: tool !== undefined && SELF_TARGETING_TOOLS.has(tool) && !usesPort,
    touch1200,
    portMayChange: touch1200 || props.get('upload.wait_for_upload_port') === 'true',
    erases: (props.get('upload.erase_cmd') ?? '').trim() !== '',
    imageExtensions: primaryFirst(images),
  };
  if (tool) profile.tool = tool;
  const uploadPattern = tool === 'avrdude' ? props.get('tools.avrdude.upload.pattern') : undefined;
  if (uploadPattern) profile.uploadEffects = avrdudeEffects(uploadPattern);
  const programPattern = props.get('tools.avrdude.program.pattern');
  if (programPattern) profile.programEffects = avrdudeEffects(programPattern);
  return profile;
}

/**
 * esptool's recipe lists `.bootloader.bin`, `.partitions.bin` and `.bin`. The
 * application is the one with a single extension, so it goes first.
 */
function primaryFirst(extensions: string[]): string[] {
  const unique = [...new Set(extensions)];
  const single = (ext: string) => ext.lastIndexOf('.') === 0;
  return [...unique.filter(single), ...unique.filter((e) => !single(e))];
}

/**
 * Discovery reports a mounted UF2 drive as a port with this address
 * (`tools/pluggable_discovery.py` in rp2040:rp2040). It names no particular
 * board, and uf2conv writes to whichever drive it finds, so it is never
 * inferred: the caller has to pass it.
 */
export const UF2_PORT_ADDRESS = 'UF2_Board';
export const UF2_PORT_PROTOCOL = 'uf2conv';

/**
 * What a portless upload holds instead of a port, so two uploads to one kind of
 * board queue rather than race. Keyed on the board because a portless uploader
 * chooses among boards of that kind on its own.
 */
export function portlessLeaseKey(fqbn: string): string {
  return `no-port:${fqbn.split(':').slice(0, 3).join(':')}`;
}
