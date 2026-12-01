/**
 * The characters a path may not contain once arduino-cli will write it into a
 * build or upload recipe.
 *
 * `resolveInsideRoots` proves where a path is, not what its folder names say.
 * arduino-cli substitutes the sketch, build and library paths into the
 * `platform.txt` recipes, then splits the expanded text into arguments again, so
 * a folder name is parsed as recipe syntax, not carried as data. The same hole
 * was closed for `port` in `tools/upload-target.ts`; this is the guard for the
 * paths, shared by every tool that hands one to arduino-cli.
 *
 * Reading, not running (`[R]`): the splitter is `SplitQuotedString` in
 * github.com/arduino/go-properties-orderedmap (`strings.go`), called with the
 * quote set `"'` and its error discarded by `prepareCommandForRecipe` in
 * arduino-cli's builder and by `runTool` in `commands/service_upload.go`. It cuts
 * on single spaces, opens a quote on a word that starts with one, and closes it on
 * the next word that ends with the same one. A path with `" ` in it therefore ends
 * a `"{build.path}"` segment early, and the words after it become arguments of
 * gcc or avrdude, where gcc's `-wrapper` runs a program. NTFS cannot hold a `"`, so
 * on Windows this needs a path that does not exist yet, but the check does not
 * depend on the host: the string is what is refused.
 *
 * The shell characters are a second layer, on macOS and Linux only. The ESP32
 * core's `platform.txt` (`recipe.hooks.*` in arduino-esp32, read on 2026-11-25)
 * wraps paths as `bash -c "... "{build.source.path}" ..."` and
 * `bash -c "echo '...' > '{build.path}/flash_args'"`. The splitter strips only the
 * outer quotes, so bash reads the path again: `'` ends a single-quoted path with no
 * space needed, and `$` and the backtick run commands inside the double quotes. A
 * path ending in `\` escapes the closing `"` there, which leaves the next place the
 * path appears unquoted. An apostrophe is otherwise harmless in a `"`-quoted segment,
 * and `O'Brien` stays usable on Windows.
 *
 * The same core's `.windows` hooks use `cmd /c` (`cmd /c if not exist
 * "{build.path}\partitions.csv" ...`), and there the quotes do not survive either:
 * arduino-cli strips them, and Go puts quotes back only around an argument holding a
 * space or tab [R: `syscall.appendEscapeArg`]. So a path without spaces reaches
 * cmd.exe bare, where `& | < > ^` chain or redirect commands, `, ; =` separate words
 * as a space does, `( )` group inside `if`, and `% !` expand variables. A build path
 * such as `C:\x\q,calc,` ran `calc` this way in a security review (the cmd.exe half
 * was run; the arduino-cli half is [R]). They are refused on Windows whatever the
 * path holds, because a recipe may also split an unquoted path at its spaces.
 *
 * Lookalikes are a third layer, on Windows only. A program that reads its command
 * line in the ANSI code page gets it after Windows' best-fit conversion, which turns
 * `＂` (U+FF02) into `"` and `＼` (U+FF3C) into `\` after every check here has passed.
 * An audit ran it: `C:\root\x＂ -wrapper calc ＂y`, quoted as one argument, reached
 * such a child as four. Whether the cores' MinGW builds of gcc and avrdude read the
 * ANSI command line is [R].
 */

import { EmbeddedError } from '../../core/errors.js';
import type { OsInfo } from '../../core/os/platform.js';
import type { PathCheckOptions } from './paths.js';
import { resolveInsideRoots } from './paths.js';

type Host = Pick<OsInfo, 'platform'>;

interface Verdict {
  /** What to call the character in a message; never the raw character for a control. */
  name: string;
  why: string;
}

const QUOTE_WHY =
  'arduino-cli splits the expanded build recipe on quote characters, so a double quote ' +
  'ends a quoted argument early and the words after it become arguments of the compiler ' +
  'or uploader.';

const CONTROL_WHY =
  'a control character, line break or paragraph separator is not part of a real folder ' +
  'name, and can end a command line inside a recipe.';

const SHELL_WHY: Record<string, string> = {
  "'":
    "some cores' build hooks run the path through `bash -c` inside single quotes, so an " +
    'apostrophe ends them early and the rest runs as shell commands.',
  $: "some cores' build hooks run the path through `bash -c` inside double quotes, where $ still runs commands.",
  '`':
    "some cores' build hooks run the path through `bash -c` inside double quotes, where a " +
    'backtick still runs commands.',
};

const CMD_WHY =
  "some cores' build hooks pass the path to `cmd /c`, unquoted when it has no space, " +
  'where this character chains, redirects or groups commands, separates words, or ' +
  'expands a variable.';

/** cmd.exe's command, word and variable syntax outside quotes. */
const CMD_SPECIAL = new Set(['&', '|', '<', '>', '^', ',', ';', '=', '(', ')', '%', '!']);

const CMD_SPACE_WHY =
  "some cores' build hooks pass the path to `cmd /c`, which splits words on this kind of " +
  'space too. The path is put in quotes only for an ordinary space or tab, so this one ' +
  'arrives bare and the text after it runs as a command.';

/**
 * Unicode spaces other than U+0020. cmd.exe splits on them, as a review showed for
 * U+00A0, U+1680, U+2000-U+200A, U+202F, U+205F, U+3000 and U+180E (run on Windows 11),
 * while Go and libuv quote an argument only for an ASCII space or tab. `\s` covers all
 * of those but U+180E, which Unicode no longer counts as a space.
 */
function isCmdSpace(char: string): boolean {
  return char !== ' ' && (/\s/u.test(char) || char === '᠎');
}

const BEST_FIT_WHY =
  'Windows converts it to that ASCII character for a program that reads its command line ' +
  'in the ANSI code page (best-fit mapping), so the compiler or uploader would see the ' +
  'real character even though this one passed every other check.';

/**
 * Every non-ASCII, non-space character that WideCharToMultiByte with default flags
 * turns into `"`, `\`, a tab or a cmd.exe special on code pages 874, 932, 936, 949, 950
 * or 1250-1258, generated by asking the API for every BMP code point on Windows 11.
 * Lookalikes of `'`, `$` and the backtick are left out: those matter only to bash, and
 * best-fit happens only on Windows, where a real apostrophe is allowed.
 */
const BEST_FIT: ReadonlyMap<number, string> = new Map([
  [0x00a1, '!'],
  [0x00a5, '\\'],
  [0x00a6, '|'],
  [0x01c0, '|'],
  [0x01c3, '!'],
  [0x02ba, '"'],
  [0x02c4, '^'],
  [0x02c6, '^'],
  [0x02c7, '^'],
  [0x02d8, '^'],
  [0x0302, '^'],
  [0x030e, '"'],
  [0x037e, ';'],
  [0x066a, '%'],
  [0x2017, '='],
  [0x201a, ','],
  [0x201e, '"'],
  [0x201f, '"'],
  [0x2033, '"'],
  [0x2036, '"'],
  [0x203c, '!'],
  [0x20a9, '\\'],
  [0x2190, '<'],
  [0x2191, '^'],
  [0x2192, '>'],
  [0x2195, '|'],
  [0x21a8, '|'],
  [0x2216, '\\'],
  [0x2223, '|'],
  [0x2261, '='],
  [0x2264, '='],
  [0x2265, '='],
  [0x2303, '^'],
  [0x2320, '('],
  [0x2321, ')'],
  [0x2329, '<'],
  [0x232a, '>'],
  [0x2550, '='],
  [0x25b2, '^'],
  [0x25ba, '>'],
  [0x25c4, '<'],
  [0x25cb, '\t'],
  [0x2642, '>'],
  [0x2758, '|'],
  [0x3008, '<'],
  [0x3009, '>'],
  [0x301b, '='],
  [0x301d, '"'],
  [0x301e, '"'],
  [0xff01, '!'],
  [0xff02, '"'],
  [0xff05, '%'],
  [0xff06, '&'],
  [0xff08, '('],
  [0xff09, ')'],
  [0xff0c, ','],
  [0xff1b, ';'],
  [0xff1c, '<'],
  [0xff1d, '='],
  [0xff1e, '>'],
  [0xff3c, '\\'],
  [0xff3e, '^'],
  [0xff5c, '|'],
]);

const TRAILING_BACKSLASH_WHY =
  "some cores' build hooks run the path through `bash -c` inside double quotes, where a " +
  'backslash at its end escapes the closing quote and leaves the rest of the command ' +
  'unquoted.';

function isControl(code: number): boolean {
  return code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029;
}

function judge(char: string, host: Host): Verdict | undefined {
  const code = char.codePointAt(0) ?? 0;
  if (isControl(code)) {
    return {
      name: `control character U+${code.toString(16).toUpperCase().padStart(4, '0')}`,
      why: CONTROL_WHY,
    };
  }
  if (char === '"') return { name: 'double quote (")', why: QUOTE_WHY };
  if (host.platform === 'win32') {
    if (isCmdSpace(char)) {
      return {
        name: `space character U+${code.toString(16).toUpperCase().padStart(4, '0')}`,
        why: CMD_SPACE_WHY,
      };
    }
    const target = BEST_FIT.get(code);
    if (target !== undefined) {
      const hex = code.toString(16).toUpperCase().padStart(4, '0');
      return {
        name: `lookalike of ${target === '\t' ? 'a tab' : `\`${target}\``} (U+${hex})`,
        why: BEST_FIT_WHY,
      };
    }
    return CMD_SPECIAL.has(char) ? { name: `\`${char}\``, why: CMD_WHY } : undefined;
  }
  const shellWhy = SHELL_WHY[char];
  if (shellWhy) return { name: `\`${char}\``, why: shellWhy };
  return undefined;
}

/** The folder or file name holding position `index`, so the message points at it. */
function componentAt(value: string, index: number): string {
  const start = Math.max(value.lastIndexOf('/', index - 1), value.lastIndexOf('\\', index - 1)) + 1;
  const ends = [value.indexOf('/', index), value.indexOf('\\', index)].filter((i) => i >= 0);
  const end = ends.length > 0 ? Math.min(...ends) : value.length;
  return value.slice(start, end);
}

/**
 * Throws INVALID_ARGUMENT, naming the character and why, if any part of `value`
 * would be read as recipe syntax. Returns `value` so it can wrap an expression.
 */
export function assertRecipeSafePath(value: string, label: string, host: Host): string {
  let index = 0;
  for (const char of value) {
    const verdict = judge(char, host);
    if (verdict) refuse(value, label, index, verdict);
    index += char.length;
  }
  // Only at the very end: inside bash double quotes a backslash is special just
  // before the closing quote (and before $, the backtick, " and a line break, which
  // are refused above), and on Windows it is the separator.
  if (host.platform !== 'win32' && value.endsWith('\\')) {
    refuse(value, label, value.length - 1, {
      name: 'backslash at the end',
      why: TRAILING_BACKSLASH_WHY,
    });
  }
  return value;
}

function refuse(value: string, label: string, index: number, verdict: Verdict): never {
  // JSON escaping keeps a control character from reaching the model's context raw,
  // and a Unicode space is spelled out, since printed it looks like an ordinary one.
  const component = JSON.stringify(componentAt(value, index)).replace(
    /[^\S ]|᠎/gu,
    (c) => `\\u${(c.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}`,
  );
  throw new EmbeddedError(
    'INVALID_ARGUMENT',
    `The \`${label}\` path has a ${verdict.name} in the folder or file name ${component}.`,
    {
      hint: `Refused because ${verdict.why}`,
      remediation: [`Rename or move the ${label} so no part of its path contains that character.`],
      details: { argument: label, character: verdict.name },
    },
  );
}

/**
 * `resolveInsideRoots`, plus the character check on both the path as given and the
 * path it resolves to. The second matters because a link inside a root can lead to a
 * folder whose name was never typed by the caller, and the resolved form is what
 * arduino-cli receives. The given form is checked first so that a refusal happens
 * before the filesystem is touched.
 */
export async function resolveForRecipe(
  candidate: string,
  roots: readonly string[],
  options: PathCheckOptions,
  host: Host,
): Promise<string> {
  assertRecipeSafePath(candidate, options.label, host);
  const resolved = await resolveInsideRoots(candidate, roots, options);
  return assertRecipeSafePath(resolved, options.label, host);
}
