/**
 * Guards on the check that stands between this repository and the public.
 *
 * A preflight that quietly passes is worse than none, because people then trust
 * it. So each refusal is proved here on a throwaway copy of a releasable project,
 * and the scanner is proved on the disguises real paths actually wear.
 *
 * Sample secrets and home directories are assembled at run time. Written out
 * whole, they would be flagged by the very scan these tests exercise.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanGitEnv, runGit } from '../helpers/git-env.js';

interface Finding {
  line: number;
  kind: string;
  detail: string;
}
interface FileFinding {
  commit?: string;
  fullCommit?: string;
  file: string;
  kind: string;
  detail: string;
}
/** The fields of a spawnSync result that the scanner reads. */
interface SpawnResult {
  status: number | null;
  signal?: string | null;
  stdout?: string;
  stderr?: string;
  error?: Error;
}
type Spawn = (args: string[], cwd: string) => SpawnResult;
interface ScanModule {
  ScanError: new (message: string) => Error;
  scanText(text: string, identity?: RegExp, file?: string): Finding[];
  identityPattern(terms: string[]): RegExp | undefined;
  mask(value: string): string;
  isGitRepo(root: string, spawn?: Spawn): boolean;
  listFiles(root: string, spawn?: Spawn): string[];
  readText(file: string): string | undefined;
  scanFiles(
    root: string,
    files: string[],
    identity?: RegExp,
    read?: (file: string) => Buffer,
  ): FileFinding[];
  scanHistory(root: string, identity?: RegExp, spawn?: Spawn): FileFinding[];
  personalAuthorEmails(root: string, spawn?: Spawn): string[];
  collectIdentities(root: string, env?: NodeJS.ProcessEnv, spawn?: Spawn): string[];
}
interface PreflightModule {
  changelogSection(text: string, version: string): string | undefined;
}

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');
const script = path.join(repoRoot, 'scripts', 'preflight-release.mjs');

const load = async <T>(file: string) =>
  (await import(pathToFileURL(path.join(repoRoot, 'scripts', file)).href)) as T;

const {
  ScanError,
  scanText,
  identityPattern,
  mask,
  isGitRepo,
  listFiles,
  readText,
  scanFiles,
  scanHistory,
  personalAuthorEmails,
  collectIdentities,
} = await load<ScanModule>('lib/scan.mjs');
const { changelogSection } = await load<PreflightModule>('preflight-release.mjs');

const person = ['jo', 'rdan'].join('');

const pw = ['pass', 'word'].join('');
const gitlabToken = ['glp', 'at-', 'Zk3vQ9sTnB7xLm2Ry8Wd'].join('');
const routableGitlabToken = ['glp', 'at-', 'aB3dE5gH7jK9mN1pQ3sT5vX7zA9', '.01.', '171s2bq3w'].join(
  '',
);
const jwt = [
  ['eyJhbGciOiJIUzI1NiIs', 'InR5cCI6IkpXVCJ9'].join(''),
  ['eyJzdWIiOiIxMjM0NTY3', 'ODkwIiwiaWF0IjoxNTE2MjM5MDIyfQ'].join(''),
  ['SflKxwRJSMeKKF2QT4fw', 'pMeJf36POk6yJV_adQssw5c'].join(''),
].join('.');
const passwordValue = ['S3cure', '-Hunter', '-42!'].join('');
const bearerToken = ['mF_9.B5f-4.1JqM', 'tQ7zK2nP8vL'].join('');

function kinds(text: string): string[] {
  return scanText(text).map((finding) => finding.kind);
}

function git(cwd: string, ...args: string[]): string {
  const identity = ['user.name=tester', 'user.email=noreply@example.com', 'commit.gpgsign=false'];
  const flags = identity.flatMap((setting) => ['-c', setting]);
  const result = runGit(cwd, [...flags, ...args]);
  expect(result.status, result.stderr).toBe(0);
  return result.stdout.trim();
}

function initRepository(root: string): void {
  git(root, 'init', '-q');
}

function commitAll(root: string, message = 'A commit'): void {
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', message);
}

/** Corrupts a repository the way a bad disk or an interrupted copy does. */
function dropObject(root: string, revision: string): void {
  const id = git(root, 'rev-parse', revision);
  const object = path.join(root, '.git', 'objects', id.slice(0, 2), id.slice(2));
  fs.chmodSync(object, 0o644);
  fs.rmSync(object);
}

describe('finding personal home directories', () => {
  it.each([
    ['a Windows path', `C:\\Users\\${person}\\project`],
    ['a JSON-escaped Windows path', `"C:\\\\Users\\\\${person}\\\\project"`],
    ['forward slashes', `C:/Users/${person}/project`],
    ['a lower-case drive', `c:\\users\\${person}\\x`],
    ['a percent-encoded file URI', `file:///c%3A/Users/${person}/x`],
    ['a fully encoded path', `c%3A%5CUsers%5C${person}%5Cx`],
    ['a macOS path', `/Users/${person}/project`],
    ['a macOS file URI', `file:///Users/${person}/x`],
    ['a Linux path', `/home/${person}/project`],
    ['a Git Bash path', `/c/Users/${person}/project`],
    ['a WSL path', `/mnt/c/Users/${person}/project`],
    ['an 8.3 short name', `C:\\Users\\${person.toUpperCase()}~1\\AppData`],
  ])('catches %s', (_name, text) => {
    expect(kinds(text)).toContain('path');
  });

  it.each([
    ['a documented placeholder', 'C:\\Users\\user\\project and /home/dev/x and /Users/you/y'],
    ['the Raspberry Pi default user', '/home/pi/project'],
    ['the Homebrew prefix on Linux', '/home/linuxbrew/.linuxbrew/bin'],
    ['an angle-bracket template', 'C:\\Users\\<name> and /home/<name>'],
    ['a shell variable', '/home/$USER/x and C:\\Users\\%USERNAME%\\x'],
    ['a website path', 'https://example.com/home/page and https://api.github.com/users/octocat'],
  ])('leaves %s alone', (_name, text) => {
    expect(kinds(text)).toEqual([]);
  });

  it('exempts only the synthetic Unicode home path in its named test source', () => {
    const file = 'test/unit/adapters/arduino/recipe-paths.test.ts';
    const line = fs
      .readFileSync(path.join(repoRoot, file), 'utf8')
      .split('\n')
      .find((value) => value.includes('Jos\\u00e9') && value.includes('Users'));
    expect(line).toBeDefined();
    expect(scanText(line ?? '', undefined, file)).toEqual([]);
    expect(
      scanText(line ?? '', undefined, 'other-file.ts').map((finding) => finding.kind),
    ).toContain('path');
  });
});

describe('finding secrets', () => {
  it.each([
    ['AWS', `AKIA${'A'.repeat(16)}`],
    ['GitHub', `ghp_${'a'.repeat(36)}`],
    ['GitHub fine-grained', `github_pat_${'a'.repeat(40)}`],
    ['npm', `npm_${'a'.repeat(36)}`],
    ['npm auth line', `//registry.npmjs.org/:_authToken=${'a'.repeat(20)}`],
    ['Anthropic', `sk-ant-${'a'.repeat(30)}`],
    ['private key', `-----BEGIN ${'RSA PRIVATE'} KEY-----`],
  ])('catches a %s credential', (_name, text) => {
    expect(kinds(text)).toContain('secret');
  });

  it.each([
    ['GitLab', gitlabToken],
    ['routable GitLab', `export TOKEN=${routableGitlabToken}`],
    ['JSON Web Token', `token: ${jwt}`],
    ['bare password', `${pw}=${passwordValue}`],
    ['bare password with a digit and no symbol', `${pw}=hunter22`],
    ['shouted environment password', `DB_${pw.toUpperCase()}=${passwordValue}`],
    ['spaced and quoted password', `${pw} = "${passwordValue}"`],
    ['quoted word as a password', `${pw}='correcthorsebattery'`],
    ['WiFi password in a sketch', `const char* ${pw} = "MyHomeWifi2024";`],
    ['password in a URL', `https://example.com/login?user=a&${pw}=${passwordValue}&next=b`],
    ['password escaped inside JSON', `"args": "--${pw}=\\"${passwordValue}\\""`],
    ['percent-encoded password', `${pw}=p%40ssw0rd99`],
    ['passwd spelling', `${pw.slice(0, 4)}wd=${passwordValue}`],
    ['base64 password with padding', `${pw}=dGVzdDEyMw==`],
    ['Bearer token', `Authorization: Bearer ${bearerToken}`],
    ['lower-case bearer in a curl line', `curl -H "authorization: bearer ${bearerToken}"`],
  ])('catches a realistic %s', (_name, text) => {
    expect(kinds(text)).toContain('secret');
  });

  it.each([
    ['a GitLab template', 'glpat-<token> and glpat-$TOKEN and glpat-...'],
    ['GitLab masking', 'glpat-xxxxxxxxxxxxxxxxxxxx'],
    ['a GitLab example', 'glpat-your-token-goes-here-now'],
    ['a short GitLab value', 'glpat-abc123'],
    ['GitLab in prose', 'Personal access tokens start with glpat- and are secret.'],
    ['an elided JWT', 'eyJhbGciOi... and eyJhbGciOi.eyJzdWIi.sig'],
    ['a masked JWT', 'eyJxxxxxxxxxxxxxxxxxxxx.xxxxxxxxxxxxxxxxxxxx.xxxxxxxxxxxxxxxxxxxx'],
    ['a two-part base64 value', 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0'],
    ['a dotted version', 'version 1.22.333 of a.b.c'],
    ['an angle-bracket password', 'password=<token> and password=<your password>'],
    ['a shell variable', 'password=$VAR and password="$DB_PASSWORD"'],
    ['a braced variable', ['password=$', '{VAR} and password="$', '{VAR}"'].join('')],
    [
      'a workflow secret',
      ['password=$', '{{ secrets.X }} and password: $', '{{ secrets.X }}'].join(''),
    ],
    ['a Windows variable', 'password=%PASSWORD% and password=%s'],
    ['a template', 'password={{ db_password }} and password="{{ db_password }}"'],
    ['masked passwords', 'password=******** and password=xxxxxxxx and password="xxxxxxxx"'],
    ['example passwords', 'password=changeme123 and password=your-password and password=example1'],
    ['capitalised examples', 'PASSWORD="YOUR_PASSWORD" and password=Example-Value-1'],
    ['a counting password', 'password=12345678 and password = "123456789"'],
    ['a short password', 'password=abc1 and password="short"'],
    ['a variable', 'connect(user=user, password=password) and password=hashed_value'],
    ['a variable before a comma', 'connect(password=hashed_value, retries=3)'],
    ['a variable before a bracket', 'connect(password=hashed_value)'],
    ['a variable in a string', '"password=hashed_value"'],
    ['a field access', 'password=args.password and password=form_data1.password'],
    ['a call', 'password=getpass() and password=os.environ.get("DB1")'],
    ['a ternary', 'password=isAdmin?adminPw1:userPw2'],
    ['a comparison', 'if (password == "whatever1" || password === "whatever2") {}'],
    ['an arrow function', 'password => password.trim()'],
    ['concatenation', 'url = "?password="+encodeURIComponent(value)+"&next=1"'],
    ['a path to a secrets file', 'password=/run/secrets/db1 and password-file=/run/secrets/db1'],
    ['password in prose', 'Set password= in the config. The password = field is optional.'],
    ['a sentence in quotes', 'password="the password you chose earlier"'],
    ['Bearer in prose', 'Bearer tokens go in the Authorization header. Use the Bearer scheme.'],
    ['a long phrase after Bearer', 'bearer authentication-and-authorization-flows'],
    ['a Bearer template', 'Bearer <token> and Bearer $TOKEN and Bearer ...'],
    ['a braced Bearer', ['Bearer $', '{TOKEN} and Bearer $', '{{ secrets.API_TOKEN }}'].join('')],
    ['a masked Bearer', 'Bearer xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx'],
    ['a Bearer example', 'Bearer YOUR_ACCESS_TOKEN_1234567890'],
    ['Bearer built in code', "headers.authorization = 'Bearer ' + token"],
    ['a challenge header', 'WWW-Authenticate: Bearer realm="example", error="invalid_token"'],
  ])('leaves %s alone', (_name, text) => {
    expect(kinds(text)).toEqual([]);
  });

  it.each([
    ['a GitLab token', gitlabToken, gitlabToken],
    ['a JSON Web Token', `token: ${jwt}`, jwt],
    ['a password', `${pw}=${passwordValue}`, passwordValue],
    ['a Bearer token', `Bearer ${bearerToken}`, bearerToken],
  ])('reports %s by kind alone, without any of its value', (_name, text, secret) => {
    const [finding] = scanText(text);
    expect(finding?.detail).toBeDefined();
    expect(JSON.stringify(scanText(text))).not.toContain(secret);
    expect(JSON.stringify(scanText(text))).not.toContain(secret.slice(-8));
  });

  it('does not treat an environment reference as a leaked token', () => {
    const line = ['//registry.npmjs.org/:_auth', 'Token=', '$', '{NODE_AUTH_TOKEN}'].join('');
    expect(kinds(line)).toEqual([]);
  });

  it('never repeats a secret in what it reports, because CI logs are public', () => {
    const secret = `ghp_${'b'.repeat(36)}`;
    const reported = JSON.stringify(scanText(`token: ${secret}`));
    expect(reported).not.toContain(secret);
  });
});

describe('finding names', () => {
  it('matches a whole name in any case, but not inside a longer word', () => {
    const identity = identityPattern([person]);
    expect(scanText(`Written by ${person.toUpperCase()}.`, identity)).toHaveLength(1);
    expect(scanText(`the ${person}ian rule`, identity)).toHaveLength(0);
  });

  it('masks a name when reporting it', () => {
    expect(mask(person)).toBe(`${person[0]}***`);
  });

  it('keeps no real name in the scanner: identities are collected at run time', () => {
    const source = fs.readFileSync(path.join(repoRoot, 'scripts', 'lib', 'scan.mjs'), 'utf8');
    expect(source).toContain("['config', 'user.name']");
    expect(source).toContain('EMBEDDED_MCP_PREFLIGHT_DENY');
  });
});

describe('failing closed when a scan cannot run', () => {
  let repo: string;

  const failure = (code: string) => Object.assign(new Error(`spawnSync git ${code}`), { code });
  const realGit: Spawn = (args, cwd) => runGit(cwd, args);
  /** Real git and real spawnSync, under a limit that any output overflows. */
  const overflowing: Spawn = (args, cwd) =>
    spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 8, env: cleanGitEnv() });
  /** Fails the one command that names `subject`, and leaves the rest real. */
  const failing =
    (subject: string, result: SpawnResult): Spawn =>
    (args, cwd) =>
      args.join(' ').includes(subject) ? result : realGit(args, cwd);
  const gitMissing: Spawn = () => ({ status: null, signal: null, error: failure('ENOENT') });

  const failures: [string, SpawnResult][] = [
    ['exits with an error', { status: 128, stdout: '', stderr: 'fatal: something broke\n' }],
    ['is killed', { status: null, signal: 'SIGKILL', stdout: '', stderr: '' }],
    // Each is what spawnSync really returns, depending on whether the child had
    // already finished when the limit was crossed. The second looks like success.
    [
      'overflows maxBuffer and is killed',
      {
        status: null,
        signal: 'SIGTERM',
        stdout: 'part of the output',
        stderr: '',
        error: failure('ENOBUFS'),
      },
    ],
    [
      'overflows maxBuffer yet exits 0',
      {
        status: 0,
        signal: null,
        stdout: 'part of the output',
        stderr: '',
        error: failure('ENOBUFS'),
      },
    ],
  ];
  const callers: [string, string, (spawn: Spawn) => unknown, string][] = [
    ['isGitRepo', 'rev-parse', (spawn) => isGitRepo(repo, spawn), 'the git repository'],
    ['listFiles', 'ls-files', (spawn) => listFiles(repo, spawn), 'the list of files'],
    [
      'collectIdentities for a name',
      'user.name',
      (spawn) => collectIdentities(repo, {}, spawn),
      'for personal names',
    ],
    [
      'collectIdentities for an email',
      'user.email',
      (spawn) => collectIdentities(repo, {}, spawn),
      'for personal names',
    ],
    [
      'scanHistory reading diffs',
      '--unified=0',
      (spawn) => scanHistory(repo, undefined, spawn),
      'the git history',
    ],
    [
      'scanHistory reading messages',
      '%B',
      (spawn) => scanHistory(repo, undefined, spawn),
      'the commit messages',
    ],
    [
      'personalAuthorEmails',
      '%ae',
      (spawn) => personalAuthorEmails(repo, spawn),
      'the commit identities',
    ],
  ];
  const everyFailureOfEveryCaller = callers.flatMap(([name, subject, call, what]) =>
    failures.map(([how, result]) => [name, how, subject, call, what, result] as const),
  );

  beforeEach(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'embedded-mcp-scan-'));
    initRepository(repo);
    fs.writeFileSync(path.join(repo, 'a.txt'), 'first\n');
    commitAll(repo);
    fs.writeFileSync(path.join(repo, 'a.txt'), 'second\n');
    commitAll(repo);
  });

  afterEach(() => {
    // Windows ARM CI has reported EBUSY here despite 10 s of retries.
    // Keep cleanup strict, but allow a bounded 30 s window for the lock to clear.
    fs.rmSync(repo, { recursive: true, force: true, maxRetries: 120, retryDelay: 250 });
  });

  it.each(everyFailureOfEveryCaller)(
    '%s refuses, naming what went unscanned, when git %s',
    (_name, _how, subject, call, what, result) => {
      const attempt = () => call(failing(subject, result));
      expect(attempt).toThrow(ScanError);
      expect(attempt).toThrow(`could not scan ${what}`);
    },
  );

  it('says why, so a refusal can be acted on', () => {
    const attempt = (result: SpawnResult) => () => isGitRepo(repo, failing('rev-parse', result));
    expect(attempt({ status: 128, stderr: 'fatal: something broke' })).toThrow(
      'exited with 128: fatal: something broke',
    );
    expect(attempt({ status: null, signal: 'SIGKILL' })).toThrow('killed by SIGKILL');
    expect(attempt({ status: null, error: failure('ENOBUFS') })).toThrow('maxBuffer');
    expect(attempt({ status: null, error: failure('EACCES') })).toThrow('could not start (EACCES)');
  });

  it('names the commit that added a line, and the one whose message holds it', () => {
    const secret = ['glpat', 'a1b2c3d4e5f6g7h8i9j0k1l2'].join('-');
    fs.writeFileSync(path.join(repo, 'leak.txt'), `${secret}\n`);
    commitAll(repo, 'Adds a file');
    const added = git(repo, 'rev-parse', '--short', 'HEAD');
    fs.writeFileSync(path.join(repo, 'other.txt'), 'other\n');
    commitAll(repo, `Mentions ${secret}`);
    const mentioned = git(repo, 'rev-parse', '--short', 'HEAD');

    const found = scanHistory(repo);
    expect(found.find((finding) => finding.file === 'leak.txt')?.commit).toBe(added);
    expect(found.find((finding) => finding.file === '(commit message)')?.commit).toBe(mentioned);
  });

  it('reads the repository it was pointed at, whatever GIT_DIR says', () => {
    // A hook or `git rebase --exec` exports it, and git obeys it over the directory.
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'embedded-mcp-other-'));
    initRepository(other);
    fs.writeFileSync(
      path.join(other, 'a.txt'),
      `${['glpat', 'a1b2c3d4e5f6g7h8i9j0k1l2'].join('-')}\n`,
    );
    commitAll(other);
    vi.stubEnv('GIT_DIR', path.join(other, '.git'));
    try {
      expect(scanHistory(repo)).toEqual([]);
      expect(listFiles(repo)).toContain('a.txt');
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(other, { recursive: true, force: true, maxRetries: 40, retryDelay: 250 });
    }
  });

  it('refuses a folder inside another repository, rather than skipping its history', () => {
    const inner = path.join(repo, 'nested');
    fs.mkdirSync(inner);
    expect(() => isGitRepo(inner)).toThrow(ScanError);
    expect(() => isGitRepo(inner)).toThrow('part of another repository');
  });

  it('reads a line that only a merge commit added', () => {
    // git prints no diff for a merge by default, so this one is easy to miss, and
    // a conflict resolved by hand is exactly where such a line appears.
    const secret = ['glpat', 'a1b2c3d4e5f6g7h8i9j0k1l2'].join('-');
    git(repo, 'switch', '-q', '-c', 'side');
    fs.writeFileSync(path.join(repo, 'side.txt'), 'side\n');
    commitAll(repo, 'Side');
    git(repo, 'switch', '-q', '-');
    fs.writeFileSync(path.join(repo, 'main.txt'), 'main\n');
    commitAll(repo, 'Main');
    git(repo, 'merge', '-q', '--no-commit', '--no-ff', 'side');
    fs.writeFileSync(path.join(repo, 'merged.txt'), `${secret}\n`);
    commitAll(repo, 'Merge');

    const found = scanHistory(repo);
    expect(found.map((finding) => finding.file)).toContain('merged.txt');
  });

  it('refuses a real history that overflows maxBuffer, rather than scanning the part it got', () => {
    expect(() => scanHistory(repo, undefined, overflowing)).toThrow(ScanError);
    expect(() => scanHistory(repo, undefined, overflowing)).toThrow('maxBuffer');
    expect(() => personalAuthorEmails(repo, overflowing)).toThrow('maxBuffer');
    expect(() => listFiles(repo, overflowing)).toThrow('maxBuffer');
  });

  it('repeats no home directory from git in a refusal, because CI logs are public', () => {
    const stderr = `fatal: cannot open /Users/${person}/project/.git`;
    expect(() => scanHistory(repo, undefined, () => ({ status: 128, stderr }))).toThrow(
      'exited with 128',
    );
    expect(() => scanHistory(repo, undefined, () => ({ status: 128, stderr }))).not.toThrow(person);
  });

  it('repeats no secret from git in a refusal', () => {
    const stderr = `fatal: bad remote https://x:${gitlabToken}@example.com`;
    expect(() => scanHistory(repo, undefined, () => ({ status: 128, stderr }))).not.toThrow(
      gitlabToken,
    );
  });

  it('shortens the project path to a dot, so that git is not withheld for the usual case', () => {
    const stderr = `fatal: cannot read ${repo}/.git/index`;
    expect(() => scanHistory(repo, undefined, () => ({ status: 128, stderr }))).toThrow(
      'cannot read ./.git/index',
    );
  });

  describe('on a repository that is really damaged', () => {
    it('refuses a missing blob in the history', () => {
      dropObject(repo, 'HEAD:a.txt');
      expect(() => scanHistory(repo)).toThrow('could not scan the git history');
    });

    it('refuses a missing commit in the middle of the history', () => {
      dropObject(repo, 'HEAD~1');
      expect(() => scanHistory(repo)).toThrow('could not scan the git history');
      expect(() => personalAuthorEmails(repo)).toThrow('could not scan the commit identities');
    });

    it('refuses a branch that points at nothing, instead of reading the others', () => {
      fs.writeFileSync(path.join(repo, '.git/refs/heads/broken'), `${'0123456789'.repeat(4)}\n`);
      expect(() => scanHistory(repo)).toThrow('could not scan the git history');
    });

    // Git reports each of these as "not a git repository", the same words it uses
    // for a directory that has none, so a parser of its message would wave them on.
    it.each<[string, () => void]>([
      ['has lost its HEAD', () => fs.rmSync(path.join(repo, '.git/HEAD'))],
      [
        'has an empty .git',
        () => {
          fs.rmSync(path.join(repo, '.git'), { recursive: true });
          fs.mkdirSync(path.join(repo, '.git'));
        },
      ],
      [
        'points at a gitdir that is gone',
        () => {
          fs.rmSync(path.join(repo, '.git'), { recursive: true });
          fs.writeFileSync(path.join(repo, '.git'), 'gitdir: ./no-such-directory\n');
        },
      ],
    ])('refuses a repository that %s', (_name, damage) => {
      damage();
      expect(() => isGitRepo(repo)).toThrow(ScanError);
      expect(() => listFiles(repo)).toThrow('could not scan the git repository');
    });

    it('refuses a .git that git ignored in favour of a repository above it', () => {
      const nested = path.join(repo, 'nested');
      fs.mkdirSync(path.join(nested, '.git'), { recursive: true });
      expect(() => isGitRepo(nested)).toThrow('took its .git for part of another repository');
    });

    it('refuses a git config that cannot be parsed, because names then go unlooked for', () => {
      fs.appendFileSync(path.join(repo, '.git/config'), '[broken\n');
      expect(() => collectIdentities(repo, {})).toThrow('could not scan for personal names');
    });
  });

  describe('where nothing failed', () => {
    it('finds a secret a later commit removed, so the refusals above guard a working scan', () => {
      fs.writeFileSync(path.join(repo, 'a.txt'), `${gitlabToken}\n`);
      commitAll(repo);
      fs.writeFileSync(path.join(repo, 'a.txt'), 'clean\n');
      commitAll(repo);
      expect(scanHistory(repo).map((finding) => finding.detail)).toEqual(['GitLab token']);
    });

    it('reads a repository with no commits yet as clean, because that is not a failure', () => {
      const empty = path.join(repo, 'empty');
      fs.mkdirSync(empty);
      initRepository(empty);
      expect(isGitRepo(empty)).toBe(true);
      expect(scanHistory(empty)).toEqual([]);
      expect(personalAuthorEmails(empty)).toEqual([]);
    });

    it('accepts git config having no name or email, as on every CI runner', () => {
      const config = path.join(repo, 'empty.gitconfig');
      fs.writeFileSync(config, '');
      const env = { ...process.env, GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1' };
      const nothingSet: Spawn = (args, cwd) => runGit(cwd, args, env);

      expect(nothingSet(['config', 'user.name'], repo).status).toBe(1);
      expect(() => collectIdentities(repo, {}, nothingSet)).not.toThrow();
    });

    it('still collects identities when git is not installed, since none is configured', () => {
      const identities = collectIdentities(repo, { USER: person }, gitMissing);
      expect(identities).toContain(person);
    });

    it('accepts a root reached through a symlink, whose history would otherwise be skipped', async () => {
      const link = `${repo}-link`;
      for (let attempt = 0; ; attempt++) {
        try {
          fs.symlinkSync(repo, link, 'junction');
          break;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EBUSY' || attempt === 4) throw error;
          await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
        }
      }
      try {
        expect(isGitRepo(link)).toBe(true);
      } finally {
        fs.rmSync(link, { force: true });
      }
    });
  });

  describe('where there is no repository', () => {
    let plain: string;

    beforeEach(() => {
      plain = fs.mkdtempSync(path.join(os.tmpdir(), 'embedded-mcp-plain-'));
      fs.mkdirSync(path.join(plain, 'docs'));
      fs.writeFileSync(path.join(plain, 'docs/notes.md'), 'Notes.\n');
    });

    afterEach(() => {
      fs.rmSync(plain, { recursive: true, force: true, maxRetries: 40, retryDelay: 250 });
    });

    it('walks the directory, as it always has', () => {
      expect(isGitRepo(plain)).toBe(false);
      expect(listFiles(plain)).toEqual(['docs/notes.md']);
    });

    it('is not a failure when git is not installed either, as nothing needs it', () => {
      expect(isGitRepo(plain, gitMissing)).toBe(false);
      expect(listFiles(plain, gitMissing)).toEqual(['docs/notes.md']);
    });

    it('does refuse when a repository is here and git is not installed', () => {
      expect(() => isGitRepo(repo, gitMissing)).toThrow('could not start (ENOENT)');
    });
  });

  describe('reading files', () => {
    const denied = (file: string): Buffer => {
      if (file.endsWith('secret-store.txt')) {
        throw Object.assign(new Error('denied'), { code: 'EACCES' });
      }
      return fs.readFileSync(file);
    };

    it('reports a file it could not read, and goes on to scan the rest', () => {
      fs.writeFileSync(path.join(repo, 'secret-store.txt'), '');
      fs.writeFileSync(path.join(repo, 'leaky.txt'), `${gitlabToken}\n`);
      const results = scanFiles(repo, ['secret-store.txt', 'leaky.txt'], undefined, denied);
      expect(results).toEqual([
        { file: 'secret-store.txt', kind: 'unscanned', detail: 'could not be read (EACCES)' },
        { file: 'leaky.txt', line: 1, kind: 'secret', detail: 'GitLab token' },
      ]);
    });

    it('says nothing about a tracked file since deleted, which holds nothing to read', () => {
      expect(scanFiles(repo, ['deleted.txt'])).toEqual([]);
    });

    it('says nothing about a directory, as a submodule appears in git ls-files', () => {
      fs.mkdirSync(path.join(repo, 'submodule'));
      expect(scanFiles(repo, ['submodule'])).toEqual([]);
    });

    it('says nothing about a binary file', () => {
      fs.writeFileSync(path.join(repo, 'firmware.bin'), Buffer.from([0, 1, 2]));
      expect(scanFiles(repo, ['firmware.bin'])).toEqual([]);
    });

    it('scans UTF-16LE text with and without a BOM', () => {
      const encoded = Buffer.from(`${gitlabToken}\n`, 'utf16le');
      fs.writeFileSync(path.join(repo, 'plain.txt'), encoded);
      fs.writeFileSync(
        path.join(repo, 'bom.txt'),
        Buffer.concat([Buffer.from([0xff, 0xfe]), encoded]),
      );
      expect(scanFiles(repo, ['plain.txt', 'bom.txt']).map((finding) => finding.file)).toEqual([
        'plain.txt',
        'bom.txt',
      ]);
    });

    it('scans UTF-16BE text with a BOM', () => {
      const encoded = Buffer.from(`${gitlabToken}\n`, 'utf16le').swap16();
      fs.writeFileSync(
        path.join(repo, 'big-endian.txt'),
        Buffer.concat([Buffer.from([0xfe, 0xff]), encoded]),
      );
      expect(scanFiles(repo, ['big-endian.txt']).map((finding) => finding.kind)).toEqual([
        'secret',
      ]);
    });

    it('keeps readText quiet for the optional files it serves', () => {
      expect(readText(path.join(repo, 'no-such-file'))).toBeUndefined();
    });
  });
});

describe('reading the changelog', () => {
  const text = [
    '## [Unreleased]',
    '',
    '## [1.2.0] - 2026-01-02',
    '',
    '- Added a thing.',
    '',
    '## [1.1.0] - 2026-01-01',
    '',
    '- Older.',
    '',
    '[1.2.0]: https://example.com/compare',
  ].join('\n');

  it('returns only the section for that version', () => {
    expect(changelogSection(text, '1.2.0')).toBe('- Added a thing.');
  });

  it('stops at the link references at the end of the file', () => {
    expect(changelogSection(text, '1.1.0')).toBe('- Older.');
  });

  it('does not confuse a version with one that merely contains it', () => {
    expect(changelogSection(text, '1.2')).toBeUndefined();
  });

  it('treats a heading with no notes as no entry', () => {
    expect(changelogSection(text, 'Unreleased')).toBe('');
  });
});

describe('refusing to release', () => {
  let root: string;

  const owner = 'example-org';
  const releasable = {
    name: 'embedded-mcp',
    version: '1.2.3',
    license: 'MIT',
    repository: { type: 'git', url: `git+https://github.com/${owner}/embedded-mcp.git` },
    homepage: `https://github.com/${owner}/embedded-mcp#readme`,
    bugs: { url: `https://github.com/${owner}/embedded-mcp/issues` },
    mcpName: `io.github.${owner}/embedded-mcp`,
  };
  const manifestFile = 'packaging/mcpb/manifest.json';
  const manifest = {
    version: '1.2.3',
    author: { name: 'embedded-mcp contributors' },
    repository: { type: 'git', url: `https://github.com/${owner}/embedded-mcp.git` },
    support: `https://github.com/${owner}/embedded-mcp/issues`,
  };
  // One entry per field preflight reads, spelled as the MCPB schema has it.
  const leftOverOwner: [string, Record<string, unknown>][] = [
    ['repository', { repository: { url: 'https://github.com/OWNER/embedded-mcp.git' } }],
    ['repository', { repository: 'https://github.com/OWNER/embedded-mcp.git' }],
    ['homepage', { homepage: 'https://github.com/OWNER/embedded-mcp#readme' }],
    ['documentation', { documentation: 'https://OWNER.github.io/embedded-mcp' }],
    ['support', { support: 'https://github.com/OWNER/embedded-mcp/issues' }],
    ['author.name', { author: { name: 'OWNER' } }],
    ['author.email', { author: { name: 'x', email: 'OWNER@users.noreply.github.com' } }],
    ['author.url', { author: { name: 'x', url: 'https://github.com/OWNER' } }],
    ['privacy_policies[1]', { privacy_policies: ['https://a.example', 'https://OWNER.example'] }],
  ];
  const withoutRepository = { version: manifest.version, support: manifest.support };

  function write(file: string, content: unknown): void {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(
      target,
      typeof content === 'string' ? content : JSON.stringify(content, null, 2),
    );
  }

  function preflight(...args: string[]): { status: number | null; output: string } {
    const result = spawnSync(process.execPath, [script, '--root', root, ...args], {
      encoding: 'utf8',
      env: cleanGitEnv({ ...process.env, EMBEDDED_MCP_PREFLIGHT_DENY: '' }),
    });
    return { status: result.status, output: `${result.stdout}${result.stderr}` };
  }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'embedded-mcp-preflight-'));
    write('package.json', releasable);
    write('server.json', {
      name: releasable.mcpName,
      description: 'A short description.',
      version: '1.2.3',
      packages: [{ identifier: 'embedded-mcp', version: '1.2.3' }],
    });
    write(manifestFile, manifest);
    write('CHANGELOG.md', '## [1.2.3] - 2026-01-01\n\n- A change.\n');
    write('bin/embedded-mcp.js', "#!/usr/bin/env node\nimport '../dist/index.js';\n");
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 40, retryDelay: 250 });
  });

  it('passes a project with everything in place', () => {
    const { status, output } = preflight();
    expect(output).toContain('Preflight passed');
    expect(status).toBe(0);
  });

  it('refuses, not skips, when git cannot say what mode the launcher has', () => {
    // A damaged index still looks like a repository, so nothing stops earlier.
    write('bin/embedded-mcp.js', '#!/usr/bin/env node\n');
    initRepository(root);
    commitAll(root);
    fs.writeFileSync(path.join(root, '.git', 'index'), 'not an index');

    const { status, output } = preflight();
    expect(status).toBe(1);
    expect(output).toContain('cannot check bin/embedded-mcp.js in git');
  });

  it('refuses when package.json has no repository, and says so loudly', () => {
    const { repository: _dropped, ...rest } = releasable;
    write('package.json', rest);
    const { status, output } = preflight();
    expect(status).toBe(1);
    expect(output).toContain('REFUSED [repository]');
  });

  it('refuses a server.json that still has the owner placeholder', () => {
    write('server.json', {
      name: 'io.github.OWNER/embedded-mcp',
      version: '1.2.3',
      packages: [],
    });
    const { status, output } = preflight();
    expect(status).toBe(1);
    expect(output).toContain('placeholder');
  });

  it.each(leftOverOwner)(
    'refuses a manifest whose %s still has the owner placeholder',
    (field, change) => {
      write(manifestFile, { ...manifest, ...change });
      const { status, output } = preflight();
      expect(status).toBe(1);
      expect(output).toContain(
        `REFUSED [repository] ${manifestFile} "${field}" still has the OWNER placeholder`,
      );
    },
  );

  it.each([
    ['no repository at all', withoutRepository],
    ['a repository with no url', { ...withoutRepository, repository: { type: 'git' } }],
  ])('refuses a manifest with %s', (_name, content) => {
    write(manifestFile, content);
    const { status, output } = preflight();
    expect(status).toBe(1);
    expect(output).toContain(`REFUSED [repository] ${manifestFile} has no "repository"`);
  });

  it.each([
    ['a Cyrillic look-alike owner', 'https://github.com/\u0430cme/embedded-mcp.git'],
    ['a percent-encoded owner', 'https://github.com/%61cme/embedded-mcp.git'],
    ['a host that only ends in github.com', 'https://notgithub.com/acme/embedded-mcp.git'],
    ['a subdomain of github.com', 'https://evil.github.com/acme/embedded-mcp.git'],
    ['an owner with a trailing hyphen', 'https://github.com/acme-/embedded-mcp.git'],
    ['an owner with a doubled hyphen', 'https://github.com/ac--me/embedded-mcp.git'],
  ])('refuses %s, in package.json and the manifest alike', (_name, url) => {
    write(manifestFile, { ...manifest, repository: { type: 'git', url } });
    expect(preflight().output).toContain(`${manifestFile} "repository" is not a real GitHub URL`);

    write(manifestFile, manifest);
    write('package.json', { ...releasable, repository: { type: 'git', url } });
    const { status, output } = preflight();
    expect(status).toBe(1);
    expect(output).toContain('package.json "repository" is not a real GitHub URL');
  });

  it('accepts the spellings of a real address that a repository field uses', () => {
    for (const url of [
      'git+https://github.com/acme-tools/embedded-mcp.git',
      'https://github.com/acme-tools/embedded-mcp',
      'git@github.com:acme-tools/embedded-mcp.git',
    ]) {
      write(manifestFile, { ...manifest, repository: { type: 'git', url } });
      expect(preflight().output).not.toContain('is not a real GitHub URL');
    }
  });

  it.each([
    ['repository.url', { repository: { url: 'https://github.com/OWNER/embedded-mcp' } }],
    ['websiteUrl', { websiteUrl: 'https://OWNER.example' }],
  ])('refuses a server.json whose %s still has the owner placeholder', (field, extra) => {
    write('server.json', { name: releasable.mcpName, version: '1.2.3', packages: [], ...extra });
    const { status, output } = preflight();
    expect(status).toBe(1);
    expect(output).toContain(`REFUSED [registry] server.json "${field}" still has the OWNER`);
  });

  it('refuses a manifest repository that is not a GitHub URL, as it does for package.json', () => {
    write(manifestFile, { ...manifest, repository: { type: 'git', url: 'https://example.com/x' } });
    const { status, output } = preflight();
    expect(status).toBe(1);
    expect(output).toContain('is not a real GitHub URL: https://example.com/x');
  });

  it('passes a filled-in manifest without a word about it', () => {
    const { status, output } = preflight();
    expect(status).toBe(0);
    expect(output).not.toContain(manifestFile);
  });

  it('matches the manifest placeholder in capitals only, exactly as it does in server.json', () => {
    const repository = { type: 'git', url: 'https://github.com/owner-tools/embedded-mcp.git' };
    const mcpName = 'io.github.owner-tools/embedded-mcp';
    write('package.json', { ...releasable, repository, mcpName });
    write('server.json', {
      name: mcpName,
      description: 'A short description.',
      version: '1.2.3',
      packages: [{ identifier: 'embedded-mcp', version: '1.2.3' }],
    });
    write(manifestFile, { ...manifest, repository });
    expect(preflight().status).toBe(0);
  });

  it('leaves prose alone: only the fields that can name the owner are read', () => {
    write(manifestFile, { ...manifest, long_description: 'Set OWNER in your environment.' });
    expect(preflight().status).toBe(0);
  });

  it('refuses when mcpName is missing', () => {
    const { mcpName: _dropped, ...rest } = releasable;
    write('package.json', rest);
    expect(preflight().status).toBe(1);
  });

  it('refuses a registry namespace that belongs to a different owner', () => {
    const mcpName = 'io.github.someone-else/embedded-mcp';
    write('package.json', { ...releasable, mcpName });
    write('server.json', { name: mcpName, version: '1.2.3', packages: [] });
    expect(preflight().output).toContain('does not match the repository owner');
  });

  it.each([
    ['server.json', { name: releasable.mcpName, version: '1.2.4', packages: [] }],
    ['packaging/mcpb/manifest.json', { version: '1.2.4' }],
  ])('refuses when %s disagrees on the version', (file, content) => {
    write(file, content);
    const { status, output } = preflight();
    expect(status).toBe(1);
    expect(output).toContain('REFUSED [version]');
  });

  it('refuses when a server.json package entry disagrees on the version', () => {
    write('server.json', {
      name: releasable.mcpName,
      version: '1.2.3',
      packages: [{ identifier: 'embedded-mcp', version: '1.2.2' }],
    });
    expect(preflight().status).toBe(1);
  });

  it('refuses when server.json repository.url or package identifier disagrees with package.json', () => {
    write('server.json', {
      name: releasable.mcpName,
      version: '1.2.3',
      repository: { url: `https://github.com/${owner}/other-repo`, source: 'github' },
      packages: [{ identifier: 'embedded-mcp', version: '1.2.3' }],
    });
    expect(preflight().output).toContain('does not match package.json');

    write('server.json', {
      name: releasable.mcpName,
      version: '1.2.3',
      packages: [{ identifier: 'other-pkg', version: '1.2.3' }],
    });
    expect(preflight().output).toContain('does not match package.json name');
  });

  it('refuses when packaging/mcpb/manifest.json disagrees with package.json metadata', () => {
    write(manifestFile, { ...manifest, name: 'other-pkg' });
    expect(preflight().output).toContain('REFUSED [manifest]');

    write(manifestFile, { ...manifest, license: 'Apache-2.0' });
    expect(preflight().output).toContain('REFUSED [manifest]');

    write(manifestFile, {
      ...manifest,
      repository: { type: 'git', url: `https://github.com/${owner}/other-repo.git` },
    });
    expect(preflight().output).toContain('does not match package.json');
  });

  it('refuses when bin/embedded-mcp.js is untracked in a git repository', () => {
    runGit(root, ['init', '-q']);
    runGit(root, ['config', 'user.name', 'Test']);
    runGit(root, ['config', 'user.email', 'test@users.noreply.github.com']);
    runGit(root, ['add', 'package.json']);
    runGit(root, ['commit', '-q', '--no-gpg-sign', '-m', 'init']);
    const { status, output } = preflight();
    expect(status).toBe(1);
    expect(output).toContain('not executable in git');
  });

  it('refuses a tag that does not match the version', () => {
    expect(preflight('--tag', 'v9.9.9').status).toBe(1);
    expect(preflight('--tag', 'v1.2.3').status).toBe(0);
  });

  it('refuses a changelog with no entry for this version', () => {
    write('CHANGELOG.md', '## [1.2.2] - 2026-01-01\n\n- Old.\n');
    expect(preflight().output).toContain('no entry');
  });

  it('refuses a changelog that still has the integrator marker', () => {
    write('CHANGELOG.md', '<!-- TODO(integrator) -->\n## [1.2.3]\n\n- A change.\n');
    expect(preflight().status).toBe(1);
  });

  it('refuses a personal home directory in any file', () => {
    write('docs/notes.md', `See C:\\Users\\${person}\\project.`);
    const { status, output } = preflight();
    expect(status).toBe(1);
    expect(output).toContain('docs/notes.md:1');
    expect(output).not.toContain(person);
  });

  describe('the configured owner', () => {
    const preflightDenying = (list: string) =>
      spawnSync(process.execPath, [script, '--root', root], {
        encoding: 'utf8',
        env: cleanGitEnv({ ...process.env, EMBEDDED_MCP_PREFLIGHT_DENY: list }),
      });

    it('is not a personal name, even when an email on the deny list starts with it', () => {
      // The email adds its local part, which is often the login in every project URL.
      const result = preflightDenying(`${owner}@mail.example`);
      expect(result.stdout).not.toContain('[leak]');
      expect(result.status).toBe(0);
    });

    it('does not excuse the whole address, or anyone else', () => {
      write('docs/notes.md', `Mail ${owner}@mail.example or ${person}.`);
      const result = preflightDenying(`${owner}@mail.example,${person}`);
      expect(result.status).toBe(1);
      expect(result.stdout.match(/REFUSED \[leak\]/g)).toHaveLength(2);
      expect(result.stdout).toContain('docs/notes.md');
    });

    it('accepts the owner noreply address GitHub gives them', () => {
      write('docs/notes.md', `By 12345+${owner}@users.noreply.github.com.`);
      expect(preflightDenying(`${owner}@mail.example`).status).toBe(0);
    });
  });

  it('names every commit a history rewrite has to cover, past the cap on findings', () => {
    initRepository(root);
    commitAll(root);
    for (const index of [1, 2]) {
      write(`docs/leak-${index}.md`, `Maintained by ${person}.`);
      commitAll(root, `Commit ${index}`);
    }
    write('docs/leak-1.md', 'Gone.');
    write('docs/leak-2.md', 'Gone.');
    commitAll(root, 'Clean the tree');
    const hashes = git(root, 'log', '--format=%h', '--skip=1', '-2').split('\n');
    const full = git(root, 'log', '--format=%H', '--skip=1', '-2').split('\n');

    const result = spawnSync(process.execPath, [script, '--root', root], {
      encoding: 'utf8',
      env: cleanGitEnv({ ...process.env, EMBEDDED_MCP_PREFLIGHT_DENY: person }),
    });
    expect(result.stdout).toContain(`docs/leak-1.md (commit ${hashes[1]})`);
    expect(result.stdout).toContain('2 commit(s) to rewrite');
    expect(result.stdout).toContain(`rewrite: ${full.join(' ')}`);
    expect(result.stdout).not.toContain(person);
  });

  it('refuses a name passed in the deny list, without printing it', () => {
    write('docs/notes.md', `Maintained by ${person}.`);
    const result = spawnSync(process.execPath, [script, '--root', root], {
      encoding: 'utf8',
      env: cleanGitEnv({ ...process.env, EMBEDDED_MCP_PREFLIGHT_DENY: person }),
    });
    expect(result.status).toBe(1);
    expect(result.stdout).not.toContain(person);
  });

  it('refuses a secret in any file', () => {
    write('src/config.ts', `const token = 'ghp_${'c'.repeat(36)}';`);
    expect(preflight().output).toContain('GitHub token');
  });

  it.each([
    ['GitLab token', `const token = '${gitlabToken}';`],
    ['JSON Web Token', `const token = '${jwt}';`],
    ['password assignment', `const ${pw} = "${passwordValue}";`],
    ['Bearer token', `const header = 'Bearer ${bearerToken}';`],
  ])('refuses a %s in any file, without printing it', (label, text) => {
    write('src/config.ts', text);
    const { status, output } = preflight('--ci');
    expect(status).toBe(1);
    expect(output).toContain(`REFUSED [leak] src/config.ts:1: ${label}`);
    expect(output).not.toContain(text);
  });

  it('scans a directory inside dist, because npm ships that too', () => {
    write('dist/chunks/server.js', `const token = '${gitlabToken}';`);
    expect(preflight().output).toContain('dist/chunks/server.js:1: GitLab token');
  });

  describe('when a scan cannot run', () => {
    const cannotDenyRead = process.platform === 'win32' || process.getuid?.() === 0;
    const bothRuns: [string, string[]][] = [
      ['a full run', []],
      ['--ci', ['--ci']],
    ];

    function tracked(): void {
      initRepository(root);
      git(root, 'add', '-A');
      git(root, 'add', '--chmod=+x', 'bin/embedded-mcp.js');
      git(root, 'commit', '-q', '-m', 'A commit');
    }

    it('passes a healthy repository, so a refusal below can only come from the damage', () => {
      tracked();
      const { status, output } = preflight();
      expect(output).toContain('Preflight passed');
      expect(status).toBe(0);
    });

    it('still treats a directory with no repository as clean', () => {
      const { status, output } = preflight();
      expect(status).toBe(0);
      expect(output).not.toContain('[scan]');
    });

    it('refuses a history it could not read, and says that is what it could not read', () => {
      write('docs/notes.md', 'Notes.\n');
      tracked();
      dropObject(root, 'HEAD:docs/notes.md');
      const { status, output } = preflight();
      expect(status).toBe(1);
      expect(output).toContain('REFUSED [scan] could not scan the git history');
    });

    it('leaves damaged history to the full run, because --ci never reads history', () => {
      write('docs/notes.md', 'Notes.\n');
      tracked();
      dropObject(root, 'HEAD:docs/notes.md');
      const { status, output } = preflight('--ci');
      expect(output).not.toContain('[scan]');
      expect(status).toBe(0);
    });

    it('still reports what the other scans found', () => {
      write('docs/notes.md', 'Notes.\n');
      tracked();
      dropObject(root, 'HEAD:docs/notes.md');
      write('src/config.ts', `const token = '${gitlabToken}';`);
      const { output } = preflight();
      expect(output).toContain('REFUSED [scan] could not scan the git history');
      expect(output).toContain('REFUSED [leak] src/config.ts:1: GitLab token');
    });

    it.each(bothRuns)('refuses a repository git cannot open, on %s', (_run, flags) => {
      tracked();
      fs.rmSync(path.join(root, '.git/HEAD'));
      const { status, output } = preflight(...flags);
      expect(status).toBe(1);
      expect(output).toContain('REFUSED [scan] could not scan the git repository');
    });

    it('reports one broken repository once, though several steps trip on it', () => {
      tracked();
      fs.rmSync(path.join(root, '.git/HEAD'));
      const lines = preflight().output.split('\n');
      expect(lines.filter((line) => line.startsWith('REFUSED [scan]'))).toHaveLength(1);
    });

    it('downgrades only the bin check on --ci, and not the scan that failed with it', () => {
      tracked();
      fs.rmSync(path.join(root, '.git/HEAD'));
      const { output } = preflight('--ci');
      expect(output).toContain('warning [bin] cannot check bin/embedded-mcp.js in git');
      expect(output).toContain('REFUSED [scan]');
    });

    it.each(bothRuns)('refuses a dist it cannot list, on %s', (_run, flags) => {
      write('dist', 'a file where a directory belongs');
      const { status, output } = preflight(...flags);
      expect(status).toBe(1);
      expect(output).toContain('REFUSED [scan] could not scan dist: ENOTDIR');
    });

    // The refusal itself is proved on every host by injecting a failing read.
    // This adds the printed line, and needs permissions that Windows and root lack.
    it.skipIf(cannotDenyRead).each(bothRuns)(
      'refuses a file it cannot read, by name, on %s',
      (_run, flags) => {
        write('docs/private.md', 'Hidden.\n');
        fs.chmodSync(path.join(root, 'docs/private.md'), 0);
        const { status, output } = preflight(...flags);
        expect(status).toBe(1);
        expect(output).toContain('REFUSED [scan] docs/private.md: could not be read (EACCES)');
      },
    );
  });

  it('refuses a launcher with a CRLF shebang, which breaks on POSIX', () => {
    write('bin/embedded-mcp.js', "#!/usr/bin/env node\r\nimport '../dist/index.js';\r\n");
    expect(preflight().output).toContain('REFUSED [bin]');
  });

  it('writes the release notes from the changelog once everything passes', () => {
    const notes = path.join(root, 'notes.md');
    expect(preflight('--notes-out', notes).status).toBe(0);
    expect(fs.readFileSync(notes, 'utf8').trim()).toBe('- A change.');
  });

  describe('with --ci', () => {
    it('warns about decisions a contributor cannot make, rather than failing', () => {
      const { repository: _a, mcpName: _b, ...rest } = releasable;
      write('package.json', rest);
      write('CHANGELOG.md', '## [Unreleased]\n');
      const { status, output } = preflight('--ci');
      expect(status).toBe(0);
      expect(output).toContain('warning [repository]');
    });

    it.each(leftOverOwner)(
      'warns about a manifest %s placeholder, because the owner is undecided',
      (field, change) => {
        write(manifestFile, { ...manifest, ...change });
        const { status, output } = preflight('--ci');
        expect(status).toBe(0);
        expect(output).toContain(
          `warning [repository] ${manifestFile} "${field}" still has the OWNER placeholder`,
        );
      },
    );

    it('warns about a manifest with no repository, rather than failing', () => {
      write(manifestFile, withoutRepository);
      const { status, output } = preflight('--ci');
      expect(status).toBe(0);
      expect(output).toContain(`warning [repository] ${manifestFile} has no "repository"`);
    });

    it('still fails on a leak, a secret or version drift', () => {
      write('docs/notes.md', `/home/${person}/x`);
      expect(preflight('--ci').status).toBe(1);
      fs.rmSync(path.join(root, 'docs/notes.md'));
      write('packaging/mcpb/manifest.json', { version: '0.0.1' });
      expect(preflight('--ci').status).toBe(1);
    });
  });
});
