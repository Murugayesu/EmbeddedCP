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
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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
];

/** Keeps enough of a value to find it, without repeating it in a public log. */
export function mask(value) {
  return `${value.slice(0, 1)}***`;
}

function run(command, args, cwd) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 2 ** 30,
    windowsHide: true,
  });
  return result.status === 0 ? result.stdout : undefined;
}

export function isGitRepo(root) {
  const top = run('git', ['rev-parse', '--show-toplevel'], root);
  return top !== undefined && path.resolve(top.trim()) === path.resolve(root);
}

/**
 * Committed-to-be content: tracked files plus anything new that is not ignored.
 * New files count because `git add .` is one command away from publishing them.
 */
export function listFiles(root) {
  if (isGitRepo(root)) {
    const out = run('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], root);
    if (out !== undefined) return [...new Set(out.split('\0').filter(Boolean))];
  }
  return walk(root, '');
}

function walk(root, relative) {
  const found = [];
  for (const entry of fs.readdirSync(path.join(root, relative), { withFileTypes: true })) {
    if (['.git', 'node_modules', 'dist', 'dist-mcpb'].includes(entry.name)) continue;
    const child = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) found.push(...walk(root, child));
    else if (entry.isFile()) found.push(child);
  }
  return found;
}

/** Reads a file as text, or returns undefined for a binary or a deleted file. */
export function readText(file) {
  let buffer;
  try {
    buffer = fs.readFileSync(file);
  } catch {
    return undefined;
  }
  return buffer.subarray(0, 8192).includes(0) ? undefined : buffer.toString('utf8');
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
 * Whoever is running this, plus EMBEDDED_MCP_PREFLIGHT_DENY. Commit authors are
 * left out on purpose: on a public project they are contributors, whose names
 * may legitimately appear in the tree, and a contributor whose surname is an
 * ordinary word would fail every build. A CI runner therefore knows no names,
 * which is fine because the home-directory rules need none.
 */
export function collectIdentities(root, env = process.env) {
  const raw = [
    run('git', ['config', 'user.name'], root),
    run('git', ['config', 'user.email'], root),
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
      if (term.length >= 4 && !genericIdentity(term)) terms.add(term);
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

/** Returns findings for one blob of text, never the matched secret itself. */
export function scanText(text, identity) {
  const findings = [];
  const lines = text.split('\n');
  for (const [index, line] of lines.entries()) {
    const at = index + 1;
    for (const rule of PATH_RULES) {
      for (const match of line.matchAll(rule)) {
        const name = match[1] ?? '';
        if (PLACEHOLDER_USERS.has(name.toLowerCase())) continue;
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

export function scanFiles(root, files, identity) {
  const results = [];
  for (const file of files) {
    const text = readText(path.join(root, file));
    if (text === undefined) continue;
    for (const finding of scanText(text, identity)) results.push({ file, ...finding });
  }
  return results;
}

/**
 * Scans what history adds, because a file fixed today is still public in the
 * commit that introduced it. Only lines a commit added are read: a line it
 * removed was added earlier and is already reported there.
 */
export function scanHistory(root, identity) {
  const log = run(
    'git',
    ['log', '--all', '-p', '--text', '--no-color', '--no-ext-diff', '--unified=0', '--format='],
    root,
  );
  const results = [];
  if (log === undefined) return results;
  let file = '(unknown)';
  for (const line of log.split('\n')) {
    if (line.startsWith('+++ ')) {
      file = line.slice(4).replace(/^b\//, '').trim();
    } else if (line.startsWith('+')) {
      // A line number would point at nothing: each diff line is scanned alone.
      for (const { kind, detail } of scanText(line.slice(1), identity)) {
        results.push({ file, kind, detail });
      }
    }
  }
  const messages = run('git', ['log', '--all', '--format=%B'], root);
  for (const { kind, detail } of scanText(messages ?? '', identity)) {
    results.push({ file: '(commit message)', kind, detail });
  }
  return results;
}

/** Commit identities that are not GitHub noreply addresses. */
export function personalAuthorEmails(root) {
  const log = run('git', ['log', '--all', '--format=%ae%n%ce'], root) ?? '';
  const emails = log.split(/\r?\n/).filter((value) => value.includes('@'));
  return [...new Set(emails)].filter((value) => !genericIdentity(value));
}
