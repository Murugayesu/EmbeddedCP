/**
 * Finds personal data and credentials before they become public.
 *
 * A published repository cannot be un-published: mirrors, the npm tarball and
 * the git history all keep what was pushed. So this looks at the things a push
 * or a publish really exposes, including commit history.
 *
 * Personal names are deliberately not written down here. A deny list of real
 * names in a public script would be the very leak it exists to stop, so
 * identities are collected at run time from git and the OS. Findings are masked
 * for the same reason: CI logs of a public repository are public too.
 *
 * An empty result has to mean "looked and found nothing", because that is how
 * the gate opens. So anything that could not be looked at is a ScanError or an
 * `unscanned` finding, and never an empty result.
 */

import { constants } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cleanGitEnv } from './git-env.mjs';

/**
 * Home-directory names that are documented placeholders rather than people.
 * Adding a name here is a claim that it belongs to nobody, so never add one
 * just to silence a finding: redact the file instead.
 */
export const PLACEHOLDER_USERS = new Set([
  '...',
  'a',
  'alice',
  'all',
  'bob',
  'builder',
  'ci',
  'default',
  'dev',
  'developer',
  'example',
  'foo',
  'jane',
  'john',
  // Homebrew's fixed prefix on Linux, a real path that belongs to nobody.
  'linuxbrew',
  'me',
  'name',
  'nobody',
  'pi',
  'public',
  'runner',
  'shared',
  'some',
  'someone',
  'test',
  'tester',
  'u',
  'ubuntu',
  'user',
  'username',
  'x',
  'you',
  'yourname',
]);

const GENERIC_IDENTITIES = new Set([
  ...PLACEHOLDER_USERS,
  'admin',
  'administrator',
  'claude',
  'dependabot[bot]',
  'github-actions',
  'github-actions[bot]',
  'noreply',
  'root',
  'web-flow',
]);

// Stops before anything that marks a template rather than a name: <user>,
// $USER, %USERNAME%, {user}, /home/*.
const NAME = String.raw`([^\\/:"'\x60\s<>$%{}()\[\],;|*?=&#]+)`;
const SEP = String.raw`(?:[\\/]|%5[cC]|%2[fF])+`;

// The lookbehinds keep URLs such as https://example.com/home/page out, while
// still matching file:///Users/x, where the character before is a slash.
const PATH_RULES = [
  // JSON-escaped, forward-slashed and percent-encoded paths are all real forms:
  // the Arduino IDE writes c%3A/Users/... into its state files.
  new RegExp(`(?<![A-Za-z0-9])[A-Za-z](?::|%3[aA])${SEP}users${SEP}${NAME}`, 'gi'),
  // Git Bash and WSL spellings of the same directory.
  new RegExp(String.raw`(?<![\w.\-])(?:/mnt)?/[a-zA-Z]/Users/${NAME}`, 'g'),
  new RegExp(String.raw`(?<![\w.\-])/(?:Users|home)/${NAME}`, 'g'),
];

// What a documented example puts where a value would go. Only the start of a
// value is tested, so a word that happens to sit inside a real token excuses
// nothing, and short words are left out because a random token can begin with one.
const PLACEHOLDER =
  '(?:your|example|sample|dummy|fake|test|change|placeholder|redacted|token|secret|pass(?:word|wd)|x{4,}|1234)';

// A quoted value can be a plain word, but `$`, `<` and `{` inside it mark a
// template, and a leading `+` is code that concatenates: "password="+encode(x)+"".
const QUOTED_PASSWORD = String.raw`(\\?["'\x60])(?!${PLACEHOLDER}|\+)[^\s"'\x60$<>{}]{8,}\1`;
// An unquoted word is usually a variable (password=hashed), and a dot or a bracket
// means code (password=args.password), so this needs a digit or a symbol and has
// to run to where a value ends. A leading `%` is a Windows variable, a leading `/`
// a path to a secrets file, and `*` and `$` are not accepted anywhere.
const BARE_PASSWORD = String.raw`(?!${PLACEHOLDER}|[%/])(?=[a-z_-]*[0-9!@#%^+/~=])[a-z0-9_!@#%^+/~-]{8,}={0,2}(?=[\s"'\x60&;,)\]}<\\]|$)`;

/** What `%x00` prints to start a commit's lines. No diff or message line can begin with it. */
const COMMIT_MARK = '\0';

export const SECRET_RULES = [
  ['AWS access key', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ['GitHub token', /\bgh[pousr]_[A-Za-z0-9]{36,}\b/],
  ['GitHub fine-grained token', /\bgithub_pat_[A-Za-z0-9_]{40,}\b/],
  ['npm token', /\bnpm_[A-Za-z0-9]{36}\b/],
  ['npm auth line', /\/\/\S+:_auth(?:Token)?\s*=\s*(?!\$\{)\S+/],
  ['Anthropic API key', /\bsk-ant-[A-Za-z0-9_-]{20,}/],
  ['OpenAI API key', /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}/],
  ['Slack token', /\bxox[abeoprs]-[A-Za-z0-9-]{10,}/],
  ['Google API key', /\bAIza[0-9A-Za-z_-]{35}\b/],
  ['Stripe live key', /\b[rs]k_live_[0-9a-zA-Z]{24,}\b/],
  ['Hugging Face token', /\bhf_[A-Za-z0-9]{34,}\b/],
  ['private key block', /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/],
  // The `i` flags on these rules are for PLACEHOLDER, which a README may capitalise.
  ['GitLab token', new RegExp(String.raw`\bglpat-(?!${PLACEHOLDER})[A-Za-z0-9_.-]{20,}`, 'i')],
  ['JSON Web Token', /\beyJ(?!x{4})[A-Za-z0-9_-]{13,}\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/],
  [
    'password assignment',
    new RegExp(String.raw`pass(?:word|wd)\s*=\s*(?:${QUOTED_PASSWORD}|${BARE_PASSWORD})`, 'i'),
  ],
  // The digit is what separates a token from prose: "Bearer" is an ordinary word
  // in docs, and a hyphenated phrase after it can pass any length. It costs little,
  // since a random token of this length almost always holds one.
  [
    'Bearer token',
    new RegExp(
      String.raw`\bbearer[ \t]+(?!${PLACEHOLDER})(?=[a-z._~+/=-]*[0-9])[a-z0-9._~+/=-]{20,}`,
      'i',
    ),
  ],
];

/** Keeps enough of a value to find it, without repeating it in a public log. */
export function mask(value) {
  return `${value.slice(0, 1)}***`;
}

/**
 * A scan that could not happen. An exception rather than a return value, because
 * a caller that forgets to handle it then crashes the gate instead of opening it.
 */
export class ScanError extends Error {}

/**
 * Decoding to a string throws past MAX_STRING_LENGTH, which would swap the clear
 * ENOBUFS refusal below for a crash with no explanation. The headroom is needed
 * because spawnSync keeps the whole chunk that crossed the limit: at exactly the
 * maximum, overflowing still throws.
 */
const MAX_OUTPUT = constants.MAX_STRING_LENGTH - 2 ** 20;

export function spawnGit(args, cwd) {
  return spawnSync('git', args, {
    env: cleanGitEnv(),
    cwd,
    encoding: 'utf8',
    maxBuffer: MAX_OUTPUT,
    windowsHide: true,
  });
}

/**
 * Tests `error` as well as `status` because they disagree: a child that finishes
 * before the limit is noticed reports ENOBUFS with status 0 and a cut-off stdout,
 * which reads as a successful scan of part of the history.
 */
function gitFailed(result) {
  return Boolean(result.error) || result.status !== 0;
}

/** Git's words are kept only if they are safe to repeat in a public log. */
function whyGitFailed(result, root) {
  if (result.error?.code === 'ENOBUFS') return 'overflowed maxBuffer, cutting its output short';
  if (result.error) return `could not start (${result.error.code ?? 'unknown error'})`;
  if (result.status === null) return `was killed by ${result.signal}`;
  const [said = ''] = (result.stderr ?? '').trim().split(/\r?\n/);
  const message = said.replaceAll(root, '.').slice(0, 200);
  if (scanText(message).length > 0) {
    return `exited with ${result.status}, and its message is withheld because it names a home directory or a secret`;
  }
  return `exited with ${result.status}${message && `: ${message}`}`;
}

function gitOutput(result, args, root, what) {
  if (!gitFailed(result)) return result.stdout;
  throw new ScanError(`could not scan ${what}: git ${args[0]} ${whyGitFailed(result, root)}`);
}

export function readGit(spawn, args, root, what) {
  return gitOutput(spawn(args, root), args, root, what);
}

/**
 * True for the top of a working repository, false where there is none. Git has
 * no exit code for "not a repository" and translates the sentence, which it also
 * prints for a repository that lost its HEAD. So what separates the two is whether
 * a `.git` is here to fail on, and a broken one is an error however git words it.
 * Paths are resolved because git reports the real one: a root reached through a
 * symlink, as macOS /tmp is, would otherwise skip its history scan.
 */
export function isGitRepo(root, spawn = spawnGit) {
  const args = ['rev-parse', '--show-toplevel'];
  const result = spawn(args, root);
  const failed = gitFailed(result);
  if (!failed && fs.realpathSync.native(result.stdout.trim()) === fs.realpathSync.native(root)) {
    return true;
  }
  if (failed && !fs.existsSync(path.join(root, '.git'))) return false;
  const nested = fs.existsSync(path.join(root, '.git'))
    ? 'took its .git for part of another repository'
    : 'took this folder for part of another repository';
  const why = failed ? whyGitFailed(result, root) : nested;
  throw new ScanError(
    `could not scan the git repository, so neither its files nor its history were read: git ${args[0]} ${why}`,
  );
}

/**
 * Committed-to-be content: tracked files plus anything new that is not ignored.
 * New files count because `git add .` is one command away from publishing them.
 */
export function listFiles(root, spawn = spawnGit) {
  if (!isGitRepo(root, spawn)) return walk(root, '');
  const args = ['ls-files', '-z', '--cached', '--others', '--exclude-standard'];
  const out = readGit(spawn, args, root, 'the list of files');
  return [...new Set(out.split('\0').filter(Boolean))];
}

/** Everything under dist/, which git ignores and npm ships. Empty if never built. */
export function listDist(root) {
  return fs.existsSync(path.join(root, 'dist')) ? walk(root, 'dist') : [];
}

function listDirectory(root, relative) {
  try {
    return fs.readdirSync(path.join(root, relative), { withFileTypes: true });
  } catch (err) {
    throw new ScanError(`could not scan ${relative || 'the project directory'}: ${err.code}`);
  }
}

function walk(root, relative) {
  const found = [];
  for (const entry of listDirectory(root, relative)) {
    if (['.git', 'node_modules', 'dist', 'dist-mcpb'].includes(entry.name)) continue;
    const child = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) found.push(...walk(root, child));
    else if (entry.isFile()) found.push(child);
  }
  return found;
}

function decode(buffer) {
  const sample = buffer.subarray(0, 8192);
  if (sample[0] === 0xff && sample[1] === 0xfe) return buffer.subarray(2).toString('utf16le');
  if (sample[0] === 0xfe && sample[1] === 0xff) {
    const bytes = Buffer.from(buffer.subarray(2, buffer.length - (buffer.length % 2)));
    return bytes.swap16().toString('utf16le');
  }
  if (!sample.includes(0)) return buffer.toString('utf8');

  // Windows text can be UTF-16 without a BOM. A NUL on nearly every other byte
  // distinguishes its ASCII portions from an arbitrary binary blob.
  let evenNuls = 0;
  let oddNuls = 0;
  for (let i = 0; i < sample.length; i++) {
    if (sample[i] === 0) {
      if (i % 2 === 0) evenNuls++;
      else oddNuls++;
    }
  }
  if (sample.length >= 8 && oddNuls * 4 >= sample.length && oddNuls > evenNuls * 4) {
    return buffer.toString('utf16le');
  }
  if (sample.length >= 8 && evenNuls * 4 >= sample.length && evenNuls > oddNuls * 4) {
    const bytes = Buffer.from(buffer.subarray(0, buffer.length - (buffer.length % 2)));
    return bytes.swap16().toString('utf16le');
  }
  return undefined;
}

/**
 * Reads a file as text, or returns undefined for a binary or a missing file. For
 * files the caller treats as optional: scanFiles has to tell those apart.
 */
export function readText(file) {
  try {
    return decode(fs.readFileSync(file));
  } catch {
    return undefined;
  }
}

/** The repository's own commit identity: the project's name, not a person's. */
const PROJECT_IDENTITIES = new Set(['embedded-mcp', 'embedded-mcp contributors', 'contributors']);

function genericIdentity(value) {
  const lower = value.toLowerCase();
  return (
    GENERIC_IDENTITIES.has(lower) ||
    PROJECT_IDENTITIES.has(lower) ||
    lower.endsWith('@users.noreply.github.com') ||
    lower.startsWith('noreply@')
  );
}

/** Whole values plus their distinctive parts: a first name leaks on its own. */
function identityTerms(value) {
  const terms = [value];
  const [local] = value.split('@');
  if (value.includes('@') && local) terms.push(local);
  if (!value.includes('@')) terms.push(...value.split(/\s+/).filter((part) => part.length >= 5));
  return terms;
}

/**
 * One git identity setting. Exit 1 is git's answer for a key with no value, which
 * is every CI runner, and with no git installed nothing is configured either.
 * Neither skips a scan. Any other failure means names went unlooked for, and a
 * repository that needed the missing git is refused by isGitRepo.
 */
function configuredIdentity(args, root, spawn) {
  const result = spawn(args, root);
  if (result.error ? result.error.code === 'ENOENT' : result.status === 1) return undefined;
  return gitOutput(result, args, root, 'for personal names');
}

/**
 * Whoever is running this, plus EMBEDDED_MCP_PREFLIGHT_DENY. Commit authors are
 * left out on purpose: on a public project they are contributors, whose names
 * may legitimately appear in the tree, and a contributor whose surname is an
 * ordinary word would fail every build. A CI runner therefore knows no names,
 * which is fine because the home-directory rules need none.
 */
/**
 * `owner` is left out because it is public by design: it appears in every address
 * set-owner writes, and an email on the deny list adds its local part as a term, so
 * `owner@example.com` would otherwise refuse the project's own URLs. The whole
 * address stays on the list, and a noreply address never was on it.
 */
export function collectIdentities(root, env = process.env, spawn = spawnGit, owner = undefined) {
  const raw = [
    configuredIdentity(['config', 'user.name'], root, spawn),
    configuredIdentity(['config', 'user.email'], root, spawn),
    os.userInfo().username,
    path.basename(os.homedir()),
    env.USERNAME,
    env.USER,
    env.EMBEDDED_MCP_PREFLIGHT_DENY?.replaceAll(',', '\n'),
  ];
  const terms = new Set();
  for (const value of raw.flatMap((item) => item?.split(/\r?\n/) ?? [])) {
    const trimmed = value.trim();
    if (trimmed.length < 4 || genericIdentity(trimmed)) continue;
    for (const term of identityTerms(trimmed)) {
      const isOwner = term.toLowerCase() === owner?.toLowerCase();
      if (term.length >= 4 && !genericIdentity(term) && !isOwner) terms.add(term);
    }
  }
  return [...terms];
}

export function identityPattern(terms) {
  if (terms.length === 0) return undefined;
  const escaped = terms
    .sort((a, b) => b.length - a.length)
    .map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`));
  return new RegExp(`(?<![A-Za-z0-9])(?:${escaped.join('|')})(?![A-Za-z0-9])`, 'gi');
}

/** The exact source fixtures also exist in old commits, so path scanning needs this context. */
const UNICODE_HOME_TEST_FILES = new Set([
  'test/unit/adapters/arduino/recipe-paths.test.ts',
  'test/unit/adapters/platformio/paths.test.ts',
]);

function isUnicodeHomeTest(file, line, match) {
  if (!UNICODE_HOME_TEST_FILES.has(file.replaceAll('\\', '/'))) return false;
  if (match[1]?.toLowerCase() !== 'jos') return false;
  return line.slice((match.index ?? 0) + match[0].length).startsWith(String.raw`\u00e9`);
}

/** Returns findings for one blob of text, never the matched secret itself. */
export function scanText(text, identity, file = '') {
  const findings = [];
  const lines = text.split('\n');
  for (const [index, line] of lines.entries()) {
    const at = index + 1;
    for (const rule of PATH_RULES) {
      for (const match of line.matchAll(rule)) {
        const name = match[1] ?? '';
        if (PLACEHOLDER_USERS.has(name.toLowerCase()) || isUnicodeHomeTest(file, line, match))
          continue;
        findings.push({ line: at, kind: 'path', detail: `home directory of "${mask(name)}"` });
      }
    }
    for (const [label, rule] of SECRET_RULES) {
      if (rule.test(line)) findings.push({ line: at, kind: 'secret', detail: label });
    }
    if (identity) {
      for (const match of line.matchAll(identity)) {
        findings.push({ line: at, kind: 'identity', detail: `personal name "${mask(match[0])}"` });
      }
    }
  }
  return findings;
}

/**
 * What a listed path can be without holding anything to read: a tracked file
 * since deleted, or a submodule or a link to a directory, whose content is not
 * this repository's. Anything else, such as EACCES, is content we failed to see.
 */
const NOTHING_TO_READ = new Set(['ENOENT', 'ENOTDIR', 'EISDIR']);

/**
 * One unreadable file is a finding and not a ScanError, so that it costs the
 * report only that file and not the findings for all the others.
 */
export function scanFiles(root, files, identity, read = fs.readFileSync) {
  const results = [];
  for (const file of files) {
    let buffer;
    try {
      buffer = read(path.join(root, file));
    } catch (err) {
      if (NOTHING_TO_READ.has(err.code)) continue;
      results.push({ file, kind: 'unscanned', detail: `could not be read (${err.code})` });
      continue;
    }
    const text = decode(buffer);
    if (text === undefined) continue;
    for (const finding of scanText(text, identity, file)) results.push({ file, ...finding });
  }
  return results;
}

/**
 * Scans what history adds, because a file fixed today is still public in the
 * commit that introduced it. Only lines a commit added are read: a line it
 * removed was added earlier and is already reported there.
 */
/** The short hash is for reading, and the full one for a rewrite, which cannot be ambiguous. */
function readHashes(line) {
  const [fullCommit, commit] = line.replace(COMMIT_MARK, '').trim().split(' ');
  return { fullCommit, commit };
}

export function scanHistory(root, identity, spawn = spawnGit) {
  // By default git prints no diff for a merge commit at all, so a line that only a
  // merge added would be published without ever being read. Against the first parent
  // is enough: what matches it was already read in the commit that added it. The
  // textconv and external drivers are off so that the bytes read are the bytes stored.
  const log = readGit(
    spawn,
    [
      'log',
      '--all',
      '-p',
      '--diff-merges=first-parent',
      '--text',
      '--no-color',
      '--no-ext-diff',
      '--no-textconv',
      '--unified=0',
      '--format=%x00%H %h',
    ],
    root,
    'the git history',
  );
  const results = [];
  let file = '(unknown)';
  let hashes = {};
  for (const line of log.split('\n')) {
    if (line.startsWith(COMMIT_MARK)) {
      hashes = readHashes(line);
    } else if (line.startsWith('+++ ')) {
      file = line.slice(4).replace(/^b\//, '').trim();
    } else if (line.startsWith('+')) {
      // A line number would point at nothing: each diff line is scanned alone.
      for (const { kind, detail } of scanText(line.slice(1), identity, file)) {
        results.push({ file, ...hashes, kind, detail });
      }
    }
  }
  const messages = readGit(
    spawn,
    ['log', '--all', '--format=%x00%H %h%n%B'],
    root,
    'the commit messages',
  );
  for (const record of messages.split(COMMIT_MARK).slice(1)) {
    const [line = '', ...body] = record.split('\n');
    for (const { kind, detail } of scanText(body.join('\n'), identity)) {
      results.push({ file: '(commit message)', ...readHashes(line), kind, detail });
    }
  }
  return results;
}

/** Commit identities that are not GitHub noreply addresses. */
export function personalAuthorEmails(root, spawn = spawnGit) {
  const log = readGit(spawn, ['log', '--all', '--format=%ae%n%ce'], root, 'the commit identities');
  const emails = log.split(/\r?\n/).filter((value) => value.includes('@'));
  return [...new Set(emails)].filter((value) => !genericIdentity(value));
}
