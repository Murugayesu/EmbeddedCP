#!/usr/bin/env node

/**
 * The last gate before anything becomes public.
 *
 * Publishing is the one step that cannot be undone, and several of its
 * prerequisites depend on decisions only a person can make, such as which GitHub
 * owner the project lives under. Those must never be guessed, so this refuses
 * loudly until they are made. See .github/RELEASING.md for what to do about each
 * refusal.
 *
 *   node scripts/preflight-release.mjs              refuse anything not releasable
 *   node scripts/preflight-release.mjs --ci         report on every push
 *   node scripts/preflight-release.mjs --tag v1.2.3 also require the tag to match
 *   node scripts/preflight-release.mjs --notes-out notes.md
 *
 * --ci keeps leaks, secrets, version drift and any scan that could not run fatal,
 * and downgrades what only matters at release time to warnings, because a
 * contributor's pull request cannot choose the project's owner or finish its
 * changelog.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  collectIdentities,
  identityPattern,
  isGitRepo,
  listDist,
  listFiles,
  personalAuthorEmails,
  readGit,
  readText,
  ScanError,
  scanFiles,
  scanHistory,
  spawnGit,
} from './lib/scan.mjs';

export const OWNER_PLACEHOLDER = 'OWNER';
const CHANGELOG_TODO = 'TODO(integrator)';
const SHEBANG = '#!/usr/bin/env node';
const BIN = 'bin/embedded-mcp.js';
const MANIFEST = 'packaging/mcpb/manifest.json';
/**
 * GitHub's rule, which forbids a leading, trailing or doubled hyphen. Plain ASCII on
 * purpose: a wider match would accept a look-alike owner or a percent-encoded one,
 * which reads as the real name in a diff and is not it.
 */
export const GITHUB_LOGIN = '[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}';
/** The lookbehind stops `notgithub.com` and `x.github.com` passing for GitHub. */
const GITHUB_URL = new RegExp(
  `(?<![A-Za-z0-9.-])github\\.com[/:](${GITHUB_LOGIN})\\/([^/]+?)(?:\\.git)?\\/?$`,
);
const REGISTRY_NAME = new RegExp(`^io\\.github\\.(${GITHUB_LOGIN})\\/[a-zA-Z0-9._-]+$`);
const MAX_REGISTRY_DESCRIPTION = 100;

function readJson(root, file, report) {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
  } catch (err) {
    report.fail(file, `cannot be read as JSON: ${err instanceof Error ? err.message : err}`);
    return undefined;
  }
}

function githubOwner(url) {
  return GITHUB_URL.exec(url)?.[1];
}

function githubRepo(url) {
  const match = GITHUB_URL.exec(url);
  return match ? `${match[1]}/${match[2]}` : undefined;
}

function repositoryUrl(pkg) {
  return typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url;
}

function checkRepository(pkg, report) {
  const url = repositoryUrl(pkg);
  if (!url) {
    report.release(
      'repository',
      'package.json has no "repository". npm provenance and trusted publishing both verify ' +
        'it, and the MCP Registry namespace depends on it. Add it, with "homepage" and "bugs", ' +
        'once the GitHub owner is decided.',
    );
    return;
  }
  if (url.includes(OWNER_PLACEHOLDER) || !githubOwner(url)) {
    report.release('repository', `package.json "repository" is not a real GitHub URL: ${url}`);
  }
  for (const field of ['homepage', 'bugs']) {
    if (!pkg[field]) report.warn('repository', `package.json has no "${field}".`);
  }
}

function checkRegistryName(pkg, server, report) {
  if (!server) return;
  if (server.name?.includes(OWNER_PLACEHOLDER)) {
    report.release(
      'registry',
      `server.json "name" still has the ${OWNER_PLACEHOLDER} placeholder. It must become ` +
        'io.github.<github-owner>/embedded-mcp.',
    );
  }
  const addresses = [
    ['repository.url', server.repository?.url],
    ['websiteUrl', server.websiteUrl],
  ];
  for (const [field, value] of addresses) {
    if (typeof value === 'string' && value.includes(OWNER_PLACEHOLDER)) {
      report.release(
        'registry',
        `server.json "${field}" still has the ${OWNER_PLACEHOLDER} placeholder. It must name ` +
          'the real GitHub owner.',
      );
    }
  }
  if (!pkg.mcpName) {
    report.release(
      'registry',
      'package.json has no "mcpName". The MCP Registry reads it from the published package to ' +
        'prove ownership, so it has to be in the version being released.',
    );
    return;
  }
  if (pkg.mcpName !== server.name) {
    report.release('registry', 'package.json "mcpName" and server.json "name" must be equal.');
  }
  const namespace = REGISTRY_NAME.exec(pkg.mcpName)?.[1];
  const pkgRepoUrl = repositoryUrl(pkg) ?? '';
  const owner = githubOwner(pkgRepoUrl);
  if (!namespace) {
    report.release('registry', 'package.json "mcpName" must be io.github.<owner>/<name>.');
  } else if (owner && namespace.toLowerCase() !== owner.toLowerCase()) {
    report.release('registry', 'The "mcpName" namespace does not match the repository owner.');
  }
  const serverRepo = server.repository?.url;
  if (typeof serverRepo === 'string' && !serverRepo.includes(OWNER_PLACEHOLDER)) {
    const expectedRepo = githubRepo(pkgRepoUrl);
    const actualRepo = githubRepo(serverRepo);
    if (!actualRepo) {
      report.release(
        'registry',
        `server.json "repository.url" is not a real GitHub URL: ${serverRepo}`,
      );
    } else if (expectedRepo && actualRepo.toLowerCase() !== expectedRepo.toLowerCase()) {
      report.release(
        'registry',
        `server.json "repository.url" (${actualRepo}) does not match package.json (${expectedRepo}).`,
      );
    }
  }
  for (const entry of server.packages ?? []) {
    if (pkg.name && entry.identifier && entry.identifier !== pkg.name) {
      report.fail(
        'registry',
        `server.json packages[${entry.identifier}] does not match package.json name ${pkg.name}.`,
      );
    }
  }
}

/**
 * Every manifest field that can name the owner, taken from the MCPB schema that
 * `mcpb validate` enforces. An explicit list rather than a walk of the whole file,
 * because the file also holds prose and environment variable names, where the
 * same capitals could be legitimate and a refusal would be a false alarm.
 */
function manifestOwnerFields(manifest) {
  return [
    ['repository', repositoryUrl(manifest)],
    ['homepage', manifest.homepage],
    ['documentation', manifest.documentation],
    ['support', manifest.support],
    ['author.name', manifest.author?.name],
    ['author.email', manifest.author?.email],
    ['author.url', manifest.author?.url],
    ...(manifest.privacy_policies ?? []).map((url, index) => [`privacy_policies[${index}]`, url]),
  ];
}

function checkManifest(pkg, manifest, report) {
  if (!manifest) return;
  for (const [field, value] of manifestOwnerFields(manifest)) {
    if (typeof value === 'string' && value.includes(OWNER_PLACEHOLDER)) {
      report.release(
        'repository',
        `${MANIFEST} "${field}" still has the ${OWNER_PLACEHOLDER} placeholder. It must name ` +
          'the real GitHub owner.',
      );
    }
  }
  if (manifest.name !== undefined && pkg.name && manifest.name !== pkg.name) {
    report.fail(
      'manifest',
      `${MANIFEST} "name" (${manifest.name}) does not match package.json (${pkg.name}).`,
    );
  }
  if (manifest.license !== undefined && pkg.license && manifest.license !== pkg.license) {
    report.fail(
      'manifest',
      `${MANIFEST} "license" (${manifest.license}) does not match package.json (${pkg.license}).`,
    );
  }
  const url = repositoryUrl(manifest);
  if (!url) {
    report.release(
      'repository',
      `${MANIFEST} has no "repository", so the bundle would ship with no link to its source. ` +
        'Add it, with "support", once the GitHub owner is decided.',
    );
  } else {
    const actualRepo = githubRepo(url);
    const expectedRepo = githubRepo(repositoryUrl(pkg) ?? '');
    if (!actualRepo) {
      report.release('repository', `${MANIFEST} "repository" is not a real GitHub URL: ${url}`);
    } else if (expectedRepo && actualRepo.toLowerCase() !== expectedRepo.toLowerCase()) {
      report.release(
        'repository',
        `${MANIFEST} "repository" (${actualRepo}) does not match package.json (${expectedRepo}).`,
      );
    }
  }
}

function checkVersions(pkg, server, manifest, report, tag) {
  const claimed = [
    ['package.json', pkg.version],
    ['server.json', server?.version],
    [MANIFEST, manifest?.version],
    ...(server?.packages ?? []).map((entry) => [
      `server.json packages[${entry.identifier}]`,
      entry.version,
    ]),
  ];
  for (const [where, version] of claimed) {
    if (version !== pkg.version) {
      report.fail('version', `${where} says ${version}, but package.json says ${pkg.version}.`);
    }
  }
  if (server && (server.description?.length ?? 0) > MAX_REGISTRY_DESCRIPTION) {
    report.fail('version', `server.json description is over ${MAX_REGISTRY_DESCRIPTION} chars.`);
  }
  if (tag !== undefined && tag !== `v${pkg.version}`) {
    report.fail('version', `Tag ${tag} does not match package.json version ${pkg.version}.`);
  }
}

/** The body of one version's changelog entry, or undefined if it has none. */
export function changelogSection(text, version) {
  const lines = text.split(/\r?\n/);
  const heading = new RegExp(`^##\\s*\\[?${version.replace(/[.+-]/g, String.raw`\$&`)}\\]?(\\s|$)`);
  const start = lines.findIndex((line) => heading.test(line));
  if (start === -1) return undefined;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => /^##\s/.test(line) || /^\[[^\]]+\]:\s/.test(line));
  return (end === -1 ? rest : rest.slice(0, end)).join('\n').trim();
}

function checkChangelog(root, version, report) {
  const text = readText(path.join(root, 'CHANGELOG.md'));
  if (text === undefined) {
    report.release('changelog', 'CHANGELOG.md is missing.');
    return undefined;
  }
  if (text.includes(CHANGELOG_TODO)) {
    report.release('changelog', `CHANGELOG.md still holds a ${CHANGELOG_TODO} marker.`);
  }
  const section = changelogSection(text, version);
  if (!section) {
    report.release('changelog', `CHANGELOG.md has no entry with content for ${version}.`);
  }
  return section;
}

/**
 * Runs one scan, handing its failure to `refuse`. Only ScanError is caught: any
 * other exception is a bug, and crashing is the safe way for this gate to show it.
 */
function attemptScan(scan, refuse) {
  try {
    return scan();
  } catch (err) {
    if (!(err instanceof ScanError)) throw err;
    refuse(err.message);
    return undefined;
  }
}

function checkBin(root, report) {
  const text = readText(path.join(root, BIN));
  if (text === undefined) {
    report.fail('bin', `${BIN} is missing.`);
    return;
  }
  if (!text.startsWith(`${SHEBANG}\n`)) {
    report.fail('bin', `${BIN} must start with "${SHEBANG}" and an LF line ending.`);
  }
  // A release-only check like the mode below. The git failure itself is reported
  // by checkContent, which keeps it fatal on --ci.
  const refuse = (reason) => report.release('bin', `cannot check ${BIN} in git: ${reason}`);
  if (!attemptScan(() => isGitRepo(root), refuse)) return;
  const stage = attemptScan(
    () => readGit(spawnGit, ['ls-files', '--stage', '--', BIN], root, `the mode of ${BIN}`),
    refuse,
  );
  if (stage !== undefined && !stage.startsWith('100755')) {
    report.release(
      'bin',
      `${BIN} is not executable in git: run git update-index --chmod=+x ${BIN}`,
    );
  }
}

function reportFindings(findings, where, report, level) {
  const shown = findings.slice(0, 50);
  for (const finding of shown) {
    const place = finding.line ? `${finding.file}:${finding.line}` : finding.file;
    const at = finding.commit ? `${place} (commit ${finding.commit})` : place;
    const area = finding.kind === 'unscanned' ? 'scan' : 'leak';
    report[level](area, `${where}${at}: ${finding.detail}`);
  }
  if (findings.length > shown.length) {
    report[level]('leak', `${where}and ${findings.length - shown.length} more.`);
  }
}

/**
 * Each scan is attempted on its own, so one that cannot run does not hide what the
 * others would find. Every failure is `fail` and never `release`: a scan that did
 * not happen says nothing about leaks, so it is as fatal on --ci as a leak is.
 * History is the exception only in that --ci never asks for it.
 */
function checkContent(root, report, ci, owner) {
  // A broken repository fails several of these steps with the same message.
  const refused = new Set();
  const attempt = (scan) =>
    attemptScan(scan, (message) => {
      if (!refused.has(message)) report.fail('scan', message);
      refused.add(message);
    });

  const identity = identityPattern(
    attempt(() => collectIdentities(root, process.env, undefined, owner)) ?? [],
  );
  const files = attempt(() => listFiles(root)) ?? [];
  reportFindings(scanFiles(root, files, identity), '', report, 'fail');

  // The bundle is not tracked, but it is what npm actually ships.
  const bundle = attempt(() => listDist(root)) ?? [];
  reportFindings(scanFiles(root, bundle, identity), '', report, 'fail');

  if (ci || !attempt(() => isGitRepo(root))) return;
  const history = attempt(() => scanHistory(root, identity)) ?? [];
  reportFindings(history, 'git history: ', report, 'fail');
  // The findings are capped, and this is the list a rewrite has to cover.
  const commits = [...new Set(history.map((finding) => finding.fullCommit))];
  if (commits.length > 0) {
    report.fail(
      'leak',
      `git history: ${commits.length} commit(s) to rewrite: ${commits.join(' ')}`,
    );
  }
  const emails = attempt(() => personalAuthorEmails(root)) ?? [];
  if (emails.length > 0) {
    report.warn(
      'leak',
      `${emails.length} commit identity is not a noreply address. Pushing publishes it in the ` +
        'commit metadata. See "Before the first push" in .github/RELEASING.md.',
    );
  }
}

function parseArgs(argv) {
  const options = { ci: false, root: process.cwd() };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--ci') options.ci = true;
    else if (arg === '--tag') options.tag = argv[++index];
    else if (arg === '--root') options.root = path.resolve(argv[++index] ?? '.');
    else if (arg === '--notes-out') options.notesOut = argv[++index];
    else throw new Error(`Unknown option: ${arg}`);
  }
  return options;
}

export function preflight(options) {
  const { root, ci, tag } = options;
  const lines = { failures: [], warnings: [] };
  const report = {
    fail: (area, message) => lines.failures.push(`[${area}] ${message}`),
    warn: (area, message) => lines.warnings.push(`[${area}] ${message}`),
    release(area, message) {
      (ci ? lines.warnings : lines.failures).push(`[${area}] ${message}`);
    },
  };

  const pkg = readJson(root, 'package.json', report);
  if (!pkg) return { ...lines, notes: undefined };
  const server = readJson(root, 'server.json', report);
  const manifest = readJson(root, MANIFEST, report);

  checkRepository(pkg, report);
  checkRegistryName(pkg, server, report);
  checkManifest(pkg, manifest, report);
  checkVersions(pkg, server, manifest, report, tag);
  const notes = checkChangelog(root, pkg.version, report);
  checkBin(root, report);
  checkContent(root, report, ci, githubOwner(repositoryUrl(pkg) ?? ''));
  return { ...lines, notes };
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const { failures, warnings, notes } = preflight(options);
  const out = (text) => process.stdout.write(`${text}\n`);

  for (const warning of warnings) out(`warning ${warning}`);
  for (const failure of failures) out(`REFUSED ${failure}`);
  if (failures.length > 0) {
    out(`\nPreflight refused: ${failures.length} problem(s). See .github/RELEASING.md.`);
    return 1;
  }
  if (options.notesOut) fs.writeFileSync(options.notesOut, `${notes ?? ''}\n`);
  out(`Preflight passed${options.ci ? ' (--ci)' : ''}, ${warnings.length} warning(s).`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
