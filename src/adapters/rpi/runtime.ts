/**
 * The Raspberry Pi adapter's shared state: located binaries and what they support.
 *
 * Also holds a small injected reader for spotting a local Pi. `detectHostBoard`
 * is being added under `src/core/` by other work, and this can merge into it.
 */

import fs from 'node:fs/promises';
import { EmbeddedError } from '../../core/errors.js';
import type { LocatedTool, ToolSpec } from '../../core/toolchain/locator.js';
import type { AdapterContext } from '../types.js';
import { scpSupportsSftp } from './argv.js';
import { installSteps, LOCAL_SHELL, SCP, SSH } from './specs.js';

const USAGE_TIMEOUT_MS = 5_000;
const DEVICE_TREE_MODEL = '/proc/device-tree/model';

/** Resolves to undefined rather than rejecting: a missing file is the common answer. */
export type TextReader = (file: string) => Promise<string | undefined>;

export const readTextFile: TextReader = async (file) => {
  try {
    return await fs.readFile(file, 'utf8');
  } catch {
    return undefined;
  }
};

export interface RpiOptions {
  readText?: TextReader;
  localShell?: ToolSpec;
}

export class RpiRuntime {
  readonly readText: TextReader;
  readonly localShell: ToolSpec;
  private readonly sftpByPath = new Map<string, boolean>();

  constructor(
    readonly ctx: AdapterContext,
    options: RpiOptions = {},
  ) {
    this.readText = options.readText ?? readTextFile;
    this.localShell = options.localShell ?? LOCAL_SHELL;
  }

  async requireSsh(): Promise<LocatedTool> {
    return this.require(SSH, 'ssh');
  }

  async requireScp(): Promise<LocatedTool> {
    return this.require(SCP, 'scp');
  }

  private async require(spec: ToolSpec, name: string): Promise<LocatedTool> {
    const tool = await this.ctx.locator.locate(spec);
    if (tool) return tool;
    throw new EmbeddedError('TOOLCHAIN_NOT_FOUND', `${name} was not found on this machine.`, {
      hint: 'rpi_ tools reach a remote Pi through OpenSSH.',
      remediation: installSteps(this.ctx.os),
    });
  }

  /** The device-tree model string, when this machine is itself a Pi. */
  async localModel(): Promise<string | undefined> {
    if (this.ctx.os.platform !== 'linux') return undefined;
    const raw = await this.readText(DEVICE_TREE_MODEL);
    // The kernel NUL-terminates device-tree strings.
    const model = raw?.replaceAll('\0', '').trim();
    return model?.startsWith('Raspberry Pi') ? model : undefined;
  }

  /** Asks the client itself, since a version number says little about a vendor build. */
  async scpHasSftp(scp: LocatedTool): Promise<boolean> {
    const known = this.sftpByPath.get(scp.path);
    if (known !== undefined) return known;
    const usage = await this.ctx.runner.run(scp.path, [], { timeoutMs: USAGE_TIMEOUT_MS });
    const sftp = scpSupportsSftp(`${usage.stderr}\n${usage.stdout}`);
    this.sftpByPath.set(scp.path, sftp);
    return sftp;
  }
}
