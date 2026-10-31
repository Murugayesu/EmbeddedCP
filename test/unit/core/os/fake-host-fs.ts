/**
 * A Linux filesystem described by a JSON fixture.
 *
 * Fixtures are JSON rather than real directories because a USB interface is named
 * `1-1:1.0`, which Windows will not allow as a file name. Directory listings are
 * derived from the paths, so a fixture only has to name the leaves.
 *
 * Every path read is recorded, including any under `/dev`. Those also throw, as
 * `realHostFs` does, but code that tolerates missing files would swallow the throw,
 * so a test proves nothing opened a device by asserting on `deviceReads`.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { HostFs, HostStat } from '../../../../src/core/os/host-fs.js';

export interface HostFixture {
  files?: Record<string, string>;
  links?: Record<string, string>;
  stats?: Record<string, HostStat>;
  denied?: string[];
}

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtureDir = path.resolve(here, '../../../fixtures/os/linux');

export async function loadHostFixture(...names: string[]): Promise<HostFixture> {
  const merged: Required<HostFixture> = { files: {}, links: {}, stats: {}, denied: [] };
  for (const name of names) {
    const raw = await fs.readFile(path.join(fixtureDir, name), 'utf8');
    const part = JSON.parse(raw) as HostFixture;
    Object.assign(merged.files, part.files);
    Object.assign(merged.links, part.links);
    Object.assign(merged.stats, part.stats);
    merged.denied.push(...(part.denied ?? []));
  }
  return merged;
}

const enoent = (p: string) =>
  Object.assign(new Error(`ENOENT: no such file or directory, '${p}'`), { code: 'ENOENT' });

export class FakeHostFs implements HostFs {
  readonly reads: string[] = [];
  private readonly files: Record<string, string>;
  private readonly links: Record<string, string>;
  private readonly stats: Record<string, HostStat>;
  private readonly denied: Set<string>;

  constructor(fixture: HostFixture = {}) {
    this.files = fixture.files ?? {};
    this.links = fixture.links ?? {};
    this.stats = fixture.stats ?? {};
    this.denied = new Set(fixture.denied ?? []);
  }

  get deviceReads(): string[] {
    return this.reads.filter((p) => p.startsWith('/dev/'));
  }

  async readFile(p: string): Promise<string> {
    this.reads.push(p);
    if (p.startsWith('/dev/')) throw new Error(`Test opened a device node: ${p}`);
    const content = this.files[p];
    if (content === undefined) throw enoent(p);
    return content;
  }

  async readdir(p: string): Promise<string[]> {
    const prefix = `${p}/`;
    const names = new Set<string>();
    for (const known of [...Object.keys(this.files), ...Object.keys(this.links)]) {
      if (known.startsWith(prefix)) names.add(known.slice(prefix.length).split('/')[0] ?? '');
    }
    if (names.size === 0) throw enoent(p);
    return [...names];
  }

  async readlink(p: string): Promise<string> {
    const target = this.links[p];
    if (target === undefined) throw enoent(p);
    return target;
  }

  async realpath(p: string): Promise<string> {
    const target = this.links[p];
    if (target !== undefined) return target;
    if (this.files[p] !== undefined || this.stats[p] !== undefined) return p;
    throw enoent(p);
  }

  async stat(p: string): Promise<HostStat> {
    const stat = this.stats[p];
    if (!stat) throw enoent(p);
    return stat;
  }

  async accessReadWrite(p: string): Promise<void> {
    if (this.denied.has(p)) {
      throw Object.assign(new Error(`EACCES: permission denied, '${p}'`), { code: 'EACCES' });
    }
  }
}

export async function hostFs(...names: string[]): Promise<FakeHostFs> {
  return new FakeHostFs(await loadHostFixture(...names));
}
