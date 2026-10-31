/**
 * Board Manager index URLs: which ones arduino-cli needs, and how to pass them.
 *
 * Most cores outside `arduino:*` are not in Arduino's own index. Installing one
 * needs its package index URL, which an assistant cannot be expected to know, so
 * the well-known ones are built in, keyed by packager (the part before the colon
 * in a core id or FQBN).
 *
 * Three behaviours recorded on arduino-cli 1.5.1 shape this module:
 *
 * - `--additional-urls` REPLACES `board_manager.additional_urls` from the config
 *   file; it does not add to it. With STM32 configured and the flag naming only
 *   RP2040, `core search stm32` came back empty. Passing the flag naively would
 *   hide the user's own cores, so the configured list is always merged back in,
 *   and the flag is left off when it would add nothing.
 * - A URL whose index was never downloaded is not fatal to `core list`: it exits
 *   0 with a `warnings` entry. Only `core update-index` fetches it, which is why
 *   a new URL has to be followed by an index update before a core is installed.
 * - An installed third-party core keeps working with no URL at all: esp8266,
 *   rp2040 and teensy all compiled with the flag absent. The index is needed to
 *   find or update a core, not to build with one.
 *
 * Only https is accepted. An index names toolchain archives that this machine
 * then executes during a build, so a plain-http URL would let anyone on the
 * network path choose what runs.
 */

import { EmbeddedError } from '../../core/errors.js';

export const MAX_ADDITIONAL_URLS = 8;
const MAX_URL_LENGTH = 2048;

/**
 * Packager, lower-cased, to its index. Every URL here was downloaded on
 * 2026-10-31 and its `packages[].name` read from the JSON, so a key is a packager
 * that index really publishes rather than a remembered name.
 */
const KNOWN_INDEXES: Readonly<Record<string, string>> = {
  esp32: 'https://espressif.github.io/arduino-esp32/package_esp32_index.json',
  esp8266: 'https://arduino.esp8266.com/stable/package_esp8266com_index.json',
  rp2040:
    'https://github.com/earlephilhower/arduino-pico/releases/download/global/package_rp2040_index.json',
  stmicroelectronics:
    'https://github.com/stm32duino/BoardManagerFiles/raw/main/package_stmicroelectronics_index.json',
  teensy: 'https://www.pjrc.com/teensy/package_teensy_index.json',
  adafruit: 'https://adafruit.github.io/arduino-board-index/package_adafruit_index.json',
  sparkfun:
    'https://raw.githubusercontent.com/sparkfun/Arduino_Boards/main/IDE_Board_Manager/package_sparkfun_index.json',
  seeeduino: 'https://files.seeedstudio.com/arduino/package_seeeduino_boards_index.json',
  m5stack: 'https://static-cdn.m5stack.com/resource/arduino/package_m5stack_index.json',
  'heltec-esp32': 'https://resource.heltec.cn/download/package_heltec_esp32_index.json',
  minicore: 'https://mcudude.github.io/MiniCore/package_MCUdude_MiniCore_index.json',
  mightycore: 'https://mcudude.github.io/MightyCore/package_MCUdude_MightyCore_index.json',
  megacore: 'https://mcudude.github.io/MegaCore/package_MCUdude_MegaCore_index.json',
  attinycore: 'https://drazzy.com/package_drazzy.com_index.json',
  megatinycore: 'https://drazzy.com/package_drazzy.com_index.json',
  dxcore: 'https://drazzy.com/package_drazzy.com_index.json',
  sandeepmistry: 'https://sandeepmistry.github.io/arduino-nRF5/package_nRF5_boards_index.json',
  digistump:
    'https://raw.githubusercontent.com/digistump/arduino-boards-index/master/package_digistump_index.json',
};

/** The index a core id or FQBN comes from, when it is one of the well-known ones. */
export function knownIndexUrl(coreOrFqbn: string): string | undefined {
  const packager = coreOrFqbn.split(':')[0]?.trim().toLowerCase();
  if (!packager || !Object.hasOwn(KNOWN_INDEXES, packager)) return undefined;
  return KNOWN_INDEXES[packager];
}

/** For the tool description, so a model can see what needs no URL. */
export const KNOWN_PACKAGERS_TEXT =
  'esp32, esp8266, rp2040, STMicroelectronics, teensy, adafruit, SparkFun, Seeeduino, m5stack, ' +
  'Heltec-esp32, MiniCore, MightyCore, MegaCore, ATTinyCore, megaTinyCore, DxCore, ' +
  'sandeepmistry and digistump';

function invalidUrl(url: string, why: string): EmbeddedError {
  return new EmbeddedError(
    'INVALID_ARGUMENT',
    `\`${url}\` is not a usable Board Manager URL: ${why}`,
    {
      hint: 'A package index names the toolchain archives this machine downloads and then runs.',
      remediation: [
        'Use the https URL from the core vendor, e.g. ' +
          'https://espressif.github.io/arduino-esp32/package_esp32_index.json.',
        `Known cores need no URL at all: ${KNOWN_PACKAGERS_TEXT}.`,
      ],
      details: { url },
    },
  );
}

/**
 * Returns the URLs unchanged or throws. Each one becomes part of a single argv
 * element, so a comma would split it into two URLs inside arduino-cli, and a
 * leading dash could read as a flag.
 */
export function assertAdditionalUrls(urls: readonly string[]): string[] {
  if (urls.length > MAX_ADDITIONAL_URLS) {
    throw new EmbeddedError(
      'INVALID_ARGUMENT',
      `${urls.length} Board Manager URLs were given; at most ${MAX_ADDITIONAL_URLS} are accepted.`,
      { remediation: ['Pass only the index for the core being installed.'] },
    );
  }
  for (const url of urls) {
    if (url.length === 0 || url.length > MAX_URL_LENGTH) {
      throw invalidUrl(url.slice(0, 80), `its length must be 1 to ${MAX_URL_LENGTH} characters.`);
    }
    // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting them is the point.
    if (/[\s,\u0000-\u001f\u007f]/.test(url)) {
      throw invalidUrl(url, 'it contains whitespace, a comma or a control character.');
    }
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw invalidUrl(url, 'it does not parse as a URL.');
    }
    if (parsed.protocol !== 'https:') {
      throw invalidUrl(url, `only https is accepted, not ${parsed.protocol.replace(':', '')}.`);
    }
    if (parsed.username || parsed.password) {
      throw invalidUrl(url, 'it must not carry a user name or password.');
    }
  }
  return [...urls];
}

function unique(...lists: ReadonlyArray<readonly string[]>): string[] {
  return [...new Set(lists.flat())];
}

export interface IndexRequest {
  /** URLs the caller passed, already checked with `assertAdditionalUrls`. */
  explicit?: readonly string[] | undefined;
  /** A core id or FQBN whose well-known index should be included. */
  target?: string | undefined;
}

/**
 * The indexes in play for one adapter registration: what the user configured,
 * plus what this server has been told. Scoped to the registration like the rest
 * of the runtime, so two servers in one process never share them.
 */
export class BoardIndexes {
  private readonly session = new Set<string>();

  constructor(private readonly configured: readonly string[]) {}

  /** Kept for this server's lifetime, so a core installed from a custom URL stays findable. */
  remember(urls: readonly string[]): void {
    for (const url of urls) this.session.add(url);
  }

  /** The URLs a request adds, whether or not the config already names them. */
  requested(request: IndexRequest): string[] {
    const known = request.target ? knownIndexUrl(request.target) : undefined;
    return unique(request.explicit ?? [], known ? [known] : []);
  }

  /**
   * What to pass to `--additional-urls`: empty when the config already covers
   * everything, otherwise the full merged list, because the flag replaces it.
   */
  forCall(request: IndexRequest = {}): string[] {
    const extra = unique(this.requested(request), [...this.session]);
    if (extra.every((url) => this.configured.includes(url))) return [];
    return unique(this.configured, extra);
  }
}
