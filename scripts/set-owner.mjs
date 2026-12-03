#!/usr/bin/env node

/**
 * Puts the project under its GitHub owner, in one step.
 *
 * The owner appears in three manifests and several documents, and a wrong or
 * half-filled value ships in the package and fails provenance later, well away
 * from the typing mistake that caused it. So every change is worked out and
 * checked before any file is written: either all of them land or none do.
 *
 * Only placeholders are replaced, and a value that already names someone else
 * is refused rather than overwritten, because moving a project between owners
 * is a decision and not a side effect. Nothing is committed, so the result can
 * be read first.
 *
 *   node scripts/set-owner.mjs <owner> [--repo <name>]
 *   npm run set-owner -- <owner> [--repo <name>]
 *
 * `--repo` names the GitHub repository when it is not called `embedded-mcp`. It
 * changes the addresses only: the npm package and the MCP Registry name stay
 * `embedded-mcp`, because users install and look the server up by that name.
 *
 * The exit code is preflight's, so a clean exit means nothing is still refused.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanGitEnv } from './lib/git-env.mjs';
import { GITHUB_LOGIN, OWNER_PLACEHOLDER } from './preflight-release.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

/** The npm package and the MCP Registry name, whatever the repository is called. */
const PROJECT = 'embedded-mcp';
/** GitHub's own rule for a repository name. `.` and `..` are refused separately. */
const REPO_NAME = /^[A-Za-z0-9._-]{1,100}$/;
const OWNER_NAME = new RegExp(`^${GITHUB_LOGIN}$`);
/** The changelog records what happened, so a mention of the placeholder there stays. */
const HISTORICAL_DOCS = new Set(['CHANGELOG.md']);

const log = (text = '') => process.stdout.write(`${text}\n`);

/** Why this owner cannot be used, or undefined when it can. */
export function ownerProblem(owner) {
  if (typeof owner !== 'string' || !OWNER_NAME.test(owner)) {
    return (
      'A GitHub owner has 1 to 39 letters, digits or single hyphens, and cannot start or end ' +
      'with a hyphen.'
    );
  }
  // Preflight matches this word case-sensitively, so such a name would look like
  // an unfilled placeholder for ever. GitHub ignores case, so a respelling works.
  if (owner.includes(OWNER_PLACEHOLDER)) {
    return `"${owner}" contains ${OWNER_PLACEHOLDER}, which preflight reads as an unfilled placeholder. Spell it in lower case.`;
  }
  return undefined;
}

/** Why this repository name cannot be used, or undefined when it can. */
export function repoProblem(repo) {
  if (typeof repo !== 'string' || !REPO_NAME.test(repo) || repo === '.' || repo === '..') {
    return 'A GitHub repository name has 1 to 100 letters, digits, dots, hyphens or underscores.';
  }
  // npm provenance compares the URL with the repository that ran the workflow, so a
  // stray suffix fails the first publish rather than here.
  if (repo.toLowerCase().endsWith('.git')) return 'Give the repository name without ".git".';
  return undefined;
}

/** Each field a manifest needs, in the order it is written. */
export function ownerFields(owner, repo = PROJECT) {
  const site = `https://github.com/${owner}/${repo}`;
  const registryName = `io.github.${owner}/${PROJECT}`;
  return [
    {
      file: 'package.json',
      after: 'license',
      fields: {
        repository: { type: 'git', url: `git+${site}.git` },
        homepage: `${site}#readme`,
        bugs: { url: `${site}/issues` },
        mcpName: registryName,
      },
    },
    {
      file: 'server.json',
      after: 'version',
      fields: {
        name: registryName,
        repository: { url: site, source: 'github' },
      },
    },
    {
      file: 'packaging/mcpb/manifest.json',
      after: 'license',
      fields: {
        repository: { type: 'git', url: `${site}.git` },
        support: `${site}/issues`,
      },
    },
  ];
}

/**
 * The two shapes the placeholder takes, in a manifest or a document. The repository
 * segment of a GitHub address is renamed first; the registry name keeps PROJECT.
 */
function fillAddresses(text, owner, repo = PROJECT) {
  return text
    .replaceAll(`github.com/${OWNER_PLACEHOLDER}/${PROJECT}`, `github.com/${owner}/${repo}`)
    .replaceAll(`github.com/${OWNER_PLACEHOLDER}`, `github.com/${owner}`)
    .replaceAll(`io.github.${OWNER_PLACEHOLDER}`, `io.github.${owner}`);
}

/**
 * Written as text rather than through JSON.stringify, which would reflow every
 * array in the file and bury these lines in an unrelated diff.
 */
function insertAfter(text, file, anchor, key, value) {
  const line = new RegExp(`^  "${anchor}": .*,$`, 'm');
  const match = line.exec(text);
  if (!match) throw new Error(`${file} has no top-level "${anchor}" line to add "${key}" after.`);
  const rendered = JSON.stringify(value, null, 2).replaceAll('\n', '\n  ');
  const at = match.index + match[0].length;
  return `${text.slice(0, at)}\n  "${key}": ${rendered},${text.slice(at)}`;
}

/** The new text of one manifest. Throws when it already names someone else. */
export function fillManifest(text, { file, after, fields }, owner, repo = PROJECT) {
  let next = fillAddresses(text, owner, repo);
  // Added last first, so each lands straight after the anchor and the order holds.
  for (const [key, value] of Object.entries(fields).reverse()) {
    const current = JSON.parse(next)[key];
    if (current === undefined) {
      next = insertAfter(next, file, after, key, value);
    } else if (JSON.stringify(current) !== JSON.stringify(value)) {
      throw new Error(
        `${file} "${key}" already says ${JSON.stringify(current)}, not ` +
          `${JSON.stringify(value)}. Nothing was changed: correct it by hand if the owner moved.`,
      );
    }
  }
  JSON.parse(next);
  return next;
}

/** In a document `<owner>` is always this project's owner; bare capitals may be prose. */
export function fillDocument(text, owner, repo = PROJECT) {
  // `gh` commands name the repository as <owner>/embedded-mcp; a registry name
  // written io.github.<owner>/embedded-mcp keeps the package's name.
  const repoRefs = new RegExp(String.raw`(?<!io\.github\.)<owner>/${PROJECT}`, 'g');
  return fillAddresses(text, owner, repo)
    .replace(repoRefs, `${owner}/${repo}`)
    .replaceAll('<owner>', owner);
}

function git(args) {
  return spawnSync('git', args, { cwd: root, encoding: 'utf8', env: cleanGitEnv() });
}

function trackedDocuments() {
  const listed = git(['ls-files', '--', '*.md']);
  if (listed.status !== 0) {
    throw new Error(`git ls-files failed: ${listed.stderr || listed.error || listed.status}`);
  }
  return listed.stdout
    .split(/\r?\n/)
    .filter((file) => file && !HISTORICAL_DOCS.has(file) && !file.startsWith('test/'));
}

/** Every file that would change, as `{ file, text }`, with nothing yet written. */
function planChanges(owner, repo) {
  const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
  const manifests = ownerFields(owner, repo).map((target) => {
    const before = read(target.file);
    return { file: target.file, before, text: fillManifest(before, target, owner, repo) };
  });
  const documents = trackedDocuments().map((file) => {
    const before = read(file);
    return { file, before, text: fillDocument(before, owner, repo) };
  });
  return [...manifests, ...documents].filter((change) => change.text !== change.before);
}

function leftoverLines(changes) {
  const written = new Map(changes.map((change) => [change.file, change.text]));
  const found = [];
  for (const file of trackedDocuments()) {
    const text = written.get(file) ?? fs.readFileSync(path.join(root, file), 'utf8');
    text.split(/\r?\n/).forEach((line, index) => {
      if (line.includes(OWNER_PLACEHOLDER)) found.push(`${file}:${index + 1}: ${line.trim()}`);
    });
  }
  return found;
}

function refuse(message) {
  process.stderr.write(`Refused: ${message}\n`);
  return 1;
}

function runPreflight() {
  const script = path.join(here, 'preflight-release.mjs');
  const run = spawnSync(process.execPath, [script, '--root', root], { encoding: 'utf8' });
  log();
  log('Preflight:');
  process.stdout.write(`${run.stdout ?? ''}${run.stderr ?? ''}`);
  return run.status ?? 1;
}

function main() {
  const args = process.argv.slice(2);
  const usage = 'Usage: node scripts/set-owner.mjs <owner> [--repo <name>]';
  const flag = args.indexOf('--repo');
  const repo = flag === -1 ? PROJECT : args[flag + 1];
  if (flag !== -1) args.splice(flag, 2);
  if (args.length !== 1) return refuse(usage);
  const [owner] = args;
  const problem = ownerProblem(owner) ?? repoProblem(repo);
  if (problem) return refuse(problem);

  // A clean tree is what makes the summary below mean exactly what this did, and
  // what makes it undoable with one `git restore`.
  // Without the flag, status can rewrite the index of a repository it only looks at.
  const status = git(['--no-optional-locks', 'status', '--porcelain']);
  if (status.status !== 0) return refuse('This is not a git repository.');
  if (status.stdout.trim() !== '') {
    return refuse('The working tree has uncommitted changes. Commit or set them aside first.');
  }

  let changes;
  try {
    changes = planChanges(owner, repo);
  } catch (err) {
    return refuse(err instanceof Error ? err.message : String(err));
  }

  for (const change of changes) fs.writeFileSync(path.join(root, change.file), change.text);

  if (changes.length === 0) {
    log(`Nothing to change: the project already belongs to ${owner}.`);
  } else {
    log(`Set the owner to ${owner}${repo === PROJECT ? '' : `, repository ${repo}`}:`);
    process.stdout.write(git(['--no-pager', 'diff', '--stat']).stdout);
    log('Nothing is committed. Read it with `git diff`, or undo it with `git restore .`.');
  }

  const leftovers = leftoverLines(changes);
  if (leftovers.length > 0) {
    log();
    log(`Left alone, because ${OWNER_PLACEHOLDER} is not part of an address on these lines:`);
    for (const line of leftovers) log(`  ${line}`);
  }

  const code = runPreflight();
  log();
  log(code === 0 ? 'Nothing is still refused.' : 'Those refusals still need dealing with.');
  return code;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
