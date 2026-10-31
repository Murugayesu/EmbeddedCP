/**
 * The units a reading may carry, such as the C in "temp:21.5C" or the ms in "12.5 ms".
 *
 * Units are a whitelist and never a shape ("any trailing letters"). The parser is
 * strict because a board's log lines look numeric: "Free heap: 12345 bytes",
 * "5 errors", "3 retries", "2 sensors found", "id:12ab" and "Build:2021a" must
 * stay log lines, and a shape rule would turn each of them into a reading. So the
 * list holds only what hobbyists really print, matched case-sensitively, with
 * lowercase aliases (mv, ma, khz) added one by one. Short English words such as
 * "a", "in", "bytes" and "items" are left out on purpose, so "5 a day" and
 * "5 in queue" are not readings. Add a unit here only after asking what log line
 * it would start to swallow.
 */

// µ is U+00B5 (micro sign) and μ is U+03BC (Greek mu); keyboards and sketches
// produce both, and they are different code points.
const PREFIXES = ['n', 'u', 'µ', 'μ', 'm', 'k', 'M', 'G'];
const DATA_PREFIXES = ['k', 'M', 'G'];
const FARAD_PREFIXES = ['p', 'n', 'u', 'µ', 'μ', 'm'];
const PASCAL_PREFIXES = [...PREFIXES, 'h'];

const UNITS: ReadonlySet<string> = buildUnits();

function buildUnits(): Set<string> {
  const units = new Set<string>();
  const add = (bases: string[], prefixes: string[] = []) => {
    for (const base of bases) {
      units.add(base);
      for (const prefix of prefixes) units.add(prefix + base);
    }
  };
  add(['V', 'A', 'W', 'Hz', 'Ω', 'ohm', 'g', 'N', 'J'], PREFIXES);
  add(['Pa'], PASCAL_PREFIXES);
  add(['F'], FARAD_PREFIXES);
  // A prefix before B would collide with words and with the unit-less "mB".
  add(['B', 'bit', 'bps'], DATA_PREFIXES);

  add(['s', 'ms', 'us', 'µs', 'μs', 'ns', 'min', 'h']);
  add(['m', 'cm', 'mm', 'km', 'um', 'µm', 'μm', 'nm']);
  add(['C', 'F', 'K', '°C', '°F', 'degC', 'degF', 'c', 'f']);
  add(['v', 'mv', 'ma', 'ua', 'hz', 'khz', 'mhz', 'kpa', 'hpa']);
  add(['deg', '°', 'rad', 'rad/s', 'deg/s', '°/s', 'dps', 'rpm', 'RPM']);
  add(['%', '%RH', 'RH', 'ppm', 'ppb', 'dB', 'dBm', 'dBA']);
  add(['lx', 'lux', 'bar', 'mbar', 'psi', 'mmHg', 'mph', 'km/h', 'm/s', 'm/s2', 'm/s^2', 'm/s²']);
  add(['G', 'Wh', 'kWh', 'Ah', 'mAh', 'ug/m3', 'µg/m3', 'mg/m3', 'KB', 'l/min', 'L/min']);
  return units;
}

export function isUnit(token: string): boolean {
  return UNITS.has(token);
}

export interface SplitToken {
  /** The leading part that may be a number or a null token. */
  value: string;
  /** Empty when nothing followed the value. */
  rest: string;
}

// The number alternatives cannot overlap, and `.*` always matches, so there is no
// backtracking however long the digit run is. A prefix match lets the exponent win:
// "1.5e3" is all number, while "5eV" leaves "eV", which is not a unit.
const NUMBER_PREFIX_RE = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)(.*)$/s;
// [R] Print.cpp in the Arduino AVR core 1.8.6 and the esp32 core 3.0.5 prints nan, inf
// and ovf, with no sign, because those checks come before the sign is written. -inf
// and +inf are for Serial.printf, where the C library formats the number. None of
// these has been seen from a real board yet.
const NULL_PREFIX_RE = /^(nan|[+-]?inf|ovf)(.*)$/is;

/** Splits "21.5C" into "21.5" and "C", or a null token such as "nanV" likewise. */
export function splitValueToken(token: string): SplitToken | undefined {
  const number = NUMBER_PREFIX_RE.exec(token);
  if (number) return { value: number[1] ?? '', rest: number[2] ?? '' };
  const nulled = NULL_PREFIX_RE.exec(token);
  if (nulled) return { value: nulled[1] ?? '', rest: nulled[2] ?? '' };
  return undefined;
}
