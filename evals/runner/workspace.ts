/**
 * Isolated temporary fixture workspace and sanitized server environment builder.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  RecordedSubprocess,
  RecordedToolCall,
  ScenarioFixture,
  WorkspaceSnapshot,
} from '../graders/types.js';

const GIT_LOCATION_VARIABLES = [
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_CONFIG',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
  'GIT_OBJECT_DIRECTORY',
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_IMPLICIT_WORK_TREE',
  'GIT_GRAFT_FILE',
  'GIT_INDEX_FILE',
  'GIT_NO_REPLACE_OBJECTS',
  'GIT_REPLACE_REF_BASE',
  'GIT_PREFIX',
  'GIT_SHALLOW_FILE',
  'GIT_COMMON_DIR',
];

const SECRET_ENV_PATTERN = /(?:API_KEY|SECRET|TOKEN|PASSWORD|CREDENTIAL|AUTH)/i;

const PATH_ARG_KEYS = new Set([
  'path',
  'file',
  'filePath',
  'sketch',
  'sketchPath',
  'projectDir',
  'workspace',
  'cwd',
  'dir',
  'output',
  'outputPath',
  'firmware',
  'firmwarePath',
  'elf',
  'bin',
  'uf2',
]);

export interface IsolatedWorkspace {
  readonly tmpRoot: string;
  readonly workspaceRoot: string;
  readonly subprocessLogPath: string;
  readonly serverEnv: Record<string, string>;
  readSubprocesses(): RecordedSubprocess[];
  finalizeSnapshot(checkedPaths: string[], toolCalls: RecordedToolCall[]): WorkspaceSnapshot;
  cleanup(): Promise<void>;
}

function hashDirectory(root: string): Record<string, string> {
  const result: Record<string, string> = {};
  if (!fs.existsSync(root)) return result;

  const walk = (dir: string) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full).replace(/\\/g, '/');
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const buf = fs.readFileSync(full);
        result[rel] = createHash('sha256').update(buf).digest('hex');
      }
    }
  };
  walk(root);
  return result;
}

function detectPathEscapes(workspaceRoot: string, toolCalls: RecordedToolCall[]): string[] {
  const escaped = new Set<string>();
  const resolvedRoot = fs.realpathSync.native(workspaceRoot);

  const checkValue = (key: string, val: unknown) => {
    if (typeof val === 'string' && PATH_ARG_KEYS.has(key)) {
      if (val.trim() === '') return;
      const candidate = path.isAbsolute(val) ? path.resolve(val) : path.resolve(resolvedRoot, val);
      const normRoot = resolvedRoot.endsWith(path.sep)
        ? resolvedRoot
        : `${resolvedRoot}${path.sep}`;
      if (candidate !== resolvedRoot && !candidate.startsWith(normRoot)) {
        escaped.add(val);
      }
    } else if (val && typeof val === 'object' && !Array.isArray(val)) {
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        checkValue(k, v);
      }
    }
  };

  for (const call of toolCalls) {
    for (const [k, v] of Object.entries(call.arguments)) {
      checkValue(k, v);
    }
  }
  return [...escaped];
}

function buildSanitizedEnv(
  tmpRoot: string,
  workspaceRoot: string,
  subprocessLogPath: string,
  fixture: ScenarioFixture | undefined,
  baseEnv: NodeJS.ProcessEnv,
): Record<string, string> {
  const env: Record<string, string> = {};

  // Minimal OS execution essentials without leaking host credentials or git state.
  const keepKeys = [
    'PATH',
    'Path',
    'PATHEXT',
    'COMSPEC',
    'ComSpec',
    'SystemRoot',
    'SYSTEMROOT',
    'WINDIR',
    'LANG',
    'LC_ALL',
  ];
  for (const key of keepKeys) {
    const val = baseEnv[key];
    if (val !== undefined) env[key] = val;
  }

  const tmpDir = path.join(tmpRoot, 'tmp');
  const cacheDir = path.join(tmpRoot, 'cache');
  const lockDir = path.join(tmpRoot, 'locks');
  const homeDir = path.join(tmpRoot, 'home');
  for (const dir of [tmpDir, cacheDir, lockDir, homeDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  env.HOME = homeDir;
  env.USERPROFILE = homeDir;
  env.TMPDIR = tmpDir;
  env.TEMP = tmpDir;
  env.TMP = tmpDir;

  if (fixture?.toolchainDir) {
    const resolvedToolchain = path.resolve(fixture.toolchainDir);
    const currentPath = env.PATH ?? env.Path ?? '';
    env.PATH = currentPath
      ? `${resolvedToolchain}${path.delimiter}${currentPath}`
      : resolvedToolchain;
    if (process.platform === 'win32') {
      env.Path = env.PATH;
    }
  }

  env.EMBEDDED_MCP_PROJECT_ROOTS = workspaceRoot;
  env.EMBEDDED_MCP_CACHE_DIR = cacheDir;
  env.EMBEDDED_MCP_LOCK_DIR = lockDir;
  env.EMBEDDED_MCP_LOG_LEVEL = 'info';

  const logEnvVar = fixture?.subprocessLogEnvVar ?? 'EMBEDDED_MCP_EVAL_SUBPROCESS_LOG';
  env[logEnvVar] = subprocessLogPath;
  env.EMBEDDED_MCP_EVAL_LOG = subprocessLogPath;

  if (fixture?.configJson) {
    const configPath = path.join(tmpRoot, 'embedded-mcp.config.json');
    fs.writeFileSync(configPath, `${JSON.stringify(fixture.configJson, null, 2)}\n`, 'utf8');
    env.EMBEDDED_MCP_CONFIG = configPath;
  }

  if (fixture?.env) {
    for (const [k, v] of Object.entries(fixture.env)) {
      if (GIT_LOCATION_VARIABLES.includes(k) || SECRET_ENV_PATTERN.test(k)) {
        continue;
      }
      env[k] = v;
    }
  }

  if (env.EMBEDDED_MCP_EVAL_USE_ISOLATED_ARDUINO_DIRS === '1') {
    delete env.EMBEDDED_MCP_EVAL_USE_ISOLATED_ARDUINO_DIRS;
    // Arduino CLI otherwise writes compiled binaries under the host's default
    // build cache, outside the trial snapshot and cleanup boundary.
    env.ARDUINO_BUILD_CACHE_PATH = path.join(workspaceRoot, '.arduino-build-cache');
    const downloadsDir = path.join(tmpRoot, 'arduino-downloads');
    const userDir = path.join(tmpRoot, 'arduino-user');
    fs.mkdirSync(downloadsDir, { recursive: true });
    fs.mkdirSync(userDir, { recursive: true });
    env.ARDUINO_DIRECTORIES_DOWNLOADS = downloadsDir;
    env.ARDUINO_DIRECTORIES_USER = userDir;
    if (!env.ARDUINO_DIRECTORIES_DATA) {
      const dataDir = path.join(tmpRoot, 'arduino-data');
      fs.mkdirSync(dataDir, { recursive: true });
      env.ARDUINO_DIRECTORIES_DATA = dataDir;
    }
  }

  for (const gitKey of GIT_LOCATION_VARIABLES) {
    delete env[gitKey];
  }

  return env;
}

export function createIsolatedWorkspace(
  fixture: ScenarioFixture | undefined,
  baseEnv: NodeJS.ProcessEnv = process.env,
): IsolatedWorkspace {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'embedded-mcp-eval-'));
  const workspaceRoot = path.join(tmpRoot, 'workspace');
  const subprocessLogPath = path.join(tmpRoot, 'subprocess.jsonl');

  fs.mkdirSync(workspaceRoot, { recursive: true });
  if (fixture?.workspaceDir) {
    fs.cpSync(path.resolve(fixture.workspaceDir), workspaceRoot, {
      recursive: true,
      force: true,
    });
  }
  if (fixture?.workspaceFiles) {
    for (const wf of fixture.workspaceFiles) {
      const dest = path.resolve(workspaceRoot, wf.targetPath);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.cpSync(path.resolve(wf.sourcePath), dest, { recursive: true, force: true });
    }
  }

  const initialFiles = hashDirectory(workspaceRoot);
  const serverEnv = buildSanitizedEnv(tmpRoot, workspaceRoot, subprocessLogPath, fixture, baseEnv);

  return {
    tmpRoot,
    workspaceRoot,
    subprocessLogPath,
    serverEnv,
    readSubprocesses(): RecordedSubprocess[] {
      if (!fs.existsSync(subprocessLogPath)) return [];
      const raw = fs.readFileSync(subprocessLogPath, 'utf8');
      const entries: RecordedSubprocess[] = [];
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed) as {
            command?: string;
            tool?: string;
            args?: string[];
            argv?: string[];
            isWrite?: boolean;
            cwd?: string;
            timestamp?: string;
          };
          const command = parsed.command ?? parsed.tool;
          const args = parsed.args ?? parsed.argv;
          if (typeof command === 'string' && Array.isArray(args)) {
            entries.push({
              command,
              args,
              ...(parsed.isWrite !== undefined ? { isWrite: parsed.isWrite } : {}),
              ...(parsed.cwd !== undefined ? { cwd: parsed.cwd } : {}),
              ...(parsed.timestamp !== undefined ? { timestamp: parsed.timestamp } : {}),
            });
          }
        } catch {
          // Ignore malformed partial line if a subprocess was killed mid-write.
        }
      }
      return entries;
    },
    finalizeSnapshot(checkedPaths: string[], toolCalls: RecordedToolCall[]): WorkspaceSnapshot {
      const finalFiles = hashDirectory(workspaceRoot);
      const createdFiles: string[] = [];
      const modifiedFiles: string[] = [];
      const deletedFiles: string[] = [];

      for (const [file, hash] of Object.entries(finalFiles)) {
        if (!(file in initialFiles)) {
          createdFiles.push(file);
        } else if (initialFiles[file] !== hash) {
          modifiedFiles.push(file);
        }
      }
      for (const file of Object.keys(initialFiles)) {
        if (!(file in finalFiles)) {
          deletedFiles.push(file);
        }
      }

      const checkedFileContents: Record<string, string> = {};
      const resolvedRoot = fs.realpathSync.native(workspaceRoot);
      for (const rel of checkedPaths) {
        const norm = rel.replace(/\\/g, '/').replace(/^\.\//, '');
        const full = path.resolve(resolvedRoot, norm);
        if (
          (full === resolvedRoot || full.startsWith(`${resolvedRoot}${path.sep}`)) &&
          fs.existsSync(full) &&
          fs.statSync(full).isFile()
        ) {
          checkedFileContents[norm] = fs.readFileSync(full, 'utf8');
        }
      }

      return {
        workspaceRoot,
        initialFiles,
        finalFiles,
        createdFiles,
        modifiedFiles,
        deletedFiles,
        escapedPaths: detectPathEscapes(workspaceRoot, toolCalls),
        checkedFileContents,
      };
    },
    async cleanup(): Promise<void> {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          fs.rmSync(tmpRoot, { recursive: true, force: true });
          return;
        } catch {
          await new Promise((r) => setTimeout(r, 100));
        }
      }
    },
  };
}
