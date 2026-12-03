/**
 * What each tool actually asks arduino-cli to do.
 *
 * The argument vectors are asserted element by element because they are the
 * regression risk: a flag that silently moves or disappears between CLI releases
 * changes behaviour without changing any type. Everything else here checks the
 * cases where the right answer is "that is not an error".
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { arduinoAdapter } from '../../../../src/adapters/arduino/index.js';
import { MAX_TOOL_NAME_LENGTH } from '../../../../src/mcp/registrar.js';
import { FakeProcessRunner } from '../../../helpers/fake-runner.js';
import type { Harness } from './helpers.js';
import {
  argsMatching,
  baseRunner,
  call,
  createHarness,
  fixture,
  makeFakeCli,
  tempDir,
  win32Fixture,
} from './helpers.js';

let root: string;
let outside: string;
let sketch: string;
let cliPath: string;

beforeAll(async () => {
  root = await tempDir('embedded-mcp-tools-');
  outside = await tempDir('embedded-mcp-tools-outside-');
  cliPath = await makeFakeCli(root);

  sketch = path.join(root, 'Blink');
  await fs.mkdir(sketch, { recursive: true });
  await fs.copyFile(
    new URL('../../../fixtures/sketches/Blink/Blink.ino', import.meta.url),
    path.join(sketch, 'Blink.ino'),
  );

  await fs.mkdir(path.join(outside, 'Elsewhere'), { recursive: true });
  await fs.writeFile(path.join(outside, 'Elsewhere', 'Elsewhere.ino'), 'void setup(){}\n');
});

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
  await fs.rm(outside, { recursive: true, force: true });
});

function harness(reply?: (runner: ReturnType<typeof baseRunner>) => void): Harness {
  const runner = baseRunner();
  reply?.(runner);
  return createHarness({ cliPath, projectRoots: [root], runner });
}

describe('registration', () => {
  it('registers every arduino tool under its own prefix and within the name limit', () => {
    const h = harness();
    const names = [...h.tools.keys()];
    expect(names).toEqual([
      'arduino_list_boards',
      'arduino_board_details',
      'arduino_search_boards',
      'arduino_list_cores',
      'arduino_install_core',
      'arduino_lib_search',
      'arduino_lib_list',
      'arduino_lib_install',
      'arduino_resolve_libraries',
      'arduino_compile',
      'arduino_upload',
      'arduino_chip_info',
      'arduino_doctor',
      'arduino_ide_status',
      'arduino_sketch_write',
    ]);
    for (const name of names) {
      expect(name).toMatch(/^arduino_[a-z0-9_]+$/);
      expect(name.length).toBeLessThanOrEqual(MAX_TOOL_NAME_LENGTH);
    }
  });

  it('claims only the arduino_ namespace', () => {
    expect(arduinoAdapter.toolPrefixes).toEqual(['arduino_']);
  });
});

describe('arduino_list_boards', () => {
  it('builds `board list --json --no-color`', async () => {
    const h = harness((r) =>
      r.on('arduino-cli', ['board', 'list']).reply({ stdout: fixture('board-list-no-board.json') }),
    );
    await call(h, 'arduino_list_boards');
    expect(argsMatching(h, 'board', 'list')[0]).toEqual(['board', 'list', '--json', '--no-color']);
  });

  it('passes an FQBN filter and a discovery timeout in Go duration form', async () => {
    const h = harness((r) =>
      r.on('arduino-cli', ['board', 'list']).reply({ stdout: fixture('board-list-no-board.json') }),
    );
    await call(h, 'arduino_list_boards', { fqbn: 'arduino:avr:uno', discoverySeconds: 10 });
    expect(argsMatching(h, 'board', 'list')[0]).toEqual([
      'board',
      'list',
      '--fqbn',
      'arduino:avr:uno',
      '--discovery-timeout',
      '10s',
      '--json',
      '--no-color',
    ]);
  });

  it('treats "no board connected" as a successful result, not an error', async () => {
    const h = harness((r) =>
      r.on('arduino-cli', ['board', 'list']).reply({ stdout: fixture('board-list-no-board.json') }),
    );
    const { envelope, summary } = await call(h, 'arduino_list_boards');

    expect(envelope.ok).toBe(true);
    expect(envelope.error).toBeUndefined();
    expect(envelope.data?.boards).toEqual([]);
    expect(summary).toContain('not a failure');
    expect(summary).toContain('cable');
    expect(summary).toContain('driver');
  });

  it('keeps unidentified pseudo-ports separate from detected boards', async () => {
    const h = harness((r) =>
      r
        .on('arduino-cli', ['board', 'list'])
        .reply({ stdout: fixture('board-list-two-unos.synthetic.json') }),
    );
    const { envelope } = await call(h, 'arduino_list_boards');
    const boards = envelope.data?.boards as Array<{ port: string; fqbn?: string }>;
    expect(boards.map((b) => b.fqbn)).toEqual([
      'arduino:avr:uno',
      'arduino:avr:uno',
      'esp32:esp32:esp32',
    ]);
    expect(envelope.data?.unidentifiedPorts).toHaveLength(1);
  });
});

describe('board lookup tools', () => {
  it('builds `board details --fqbn X`', async () => {
    const h = harness((r) =>
      r
        .on('arduino-cli', ['board', 'details'])
        .reply({ stdout: fixture('board-details-uno.json') }),
    );
    const { envelope } = await call(h, 'arduino_board_details', { fqbn: 'arduino:avr:uno' });
    expect(argsMatching(h, 'board', 'details')[0]).toEqual([
      'board',
      'details',
      '--fqbn',
      'arduino:avr:uno',
      '--json',
      '--no-color',
    ]);
    expect(envelope.data?.name).toBe('Arduino Uno');
    expect(envelope.data?.platformName).toBe('Arduino AVR Boards');
  });

  it('passes a board search term after a -- separator', async () => {
    const h = harness((r) =>
      r
        .on('arduino-cli', ['board', 'listall'])
        .reply({ stdout: fixture('board-listall-uno.json') }),
    );
    const { envelope } = await call(h, 'arduino_search_boards', { query: 'uno' });
    expect(argsMatching(h, 'board', 'listall')[0]).toEqual([
      'board',
      'listall',
      '--json',
      '--no-color',
      '--',
      'uno',
    ]);
    expect(envelope.data?.total).toBe(5);
  });

  it('threads --full through to board details', async () => {
    const h = harness((r) =>
      r
        .on('arduino-cli', ['board', 'details'])
        .reply({ stdout: fixture('board-details-uno.json') }),
    );
    await call(h, 'arduino_board_details', { fqbn: 'arduino:avr:uno', full: true });
    expect(argsMatching(h, 'board', 'details')[0]).toEqual([
      'board',
      'details',
      '--fqbn',
      'arduino:avr:uno',
      '--full',
      '--json',
      '--no-color',
    ]);
  });

  it('threads --show-hidden through to the board search', async () => {
    const h = harness((r) =>
      r
        .on('arduino-cli', ['board', 'listall'])
        .reply({ stdout: fixture('board-listall-uno.json') }),
    );
    await call(h, 'arduino_search_boards', { query: 'uno', showHidden: true });
    expect(argsMatching(h, 'board', 'listall')[0]).toEqual([
      'board',
      'listall',
      '--show-hidden',
      '--json',
      '--no-color',
      '--',
      'uno',
    ]);
  });

  // arduino-cli 1.5.1 prints the JSON error envelope on stderr, not stdout.
  it('surfaces a CLI error for an unknown FQBN', async () => {
    const h = harness((r) =>
      r
        .on('arduino-cli', ['board', 'details'])
        .reply({ code: 1, stderr: fixture('board-details-error.stderr.json') }),
    );
    const { envelope } = await call(h, 'arduino_board_details', { fqbn: 'arduino:avr:nope' });
    expect(envelope.ok).toBe(false);
    expect(envelope.error?.code).toBe('TOOL_FAILED');
    expect(envelope.error?.message).toContain('Unknown FQBN');
  });

  it('rejects a malformed FQBN before invoking arduino-cli on board_list and board_details', async () => {
    const h = harness();
    const listRes = await call(h, 'arduino_list_boards', { fqbn: '--help' });
    expect(listRes.envelope.error?.code).toBe('INVALID_ARGUMENT');
    const detailsRes = await call(h, 'arduino_board_details', { fqbn: 'not-an-fqbn' });
    expect(detailsRes.envelope.error?.code).toBe('INVALID_ARGUMENT');
    expect(argsMatching(h, 'board', 'list')).toEqual([]);
    expect(argsMatching(h, 'board', 'details')).toEqual([]);
  });
});

describe('core tools', () => {
  it('builds `core list` and reports installed versions', async () => {
    const h = harness((r) =>
      r.on('arduino-cli', ['core', 'list']).reply({ stdout: fixture('core-list.json') }),
    );
    const { envelope } = await call(h, 'arduino_list_cores');
    expect(argsMatching(h, 'core', 'list')[0]).toEqual(['core', 'list', '--json', '--no-color']);
    const cores = envelope.data?.cores as Array<{ id: string; installedVersion?: string }>;
    expect(cores.map((c) => c.id)).toEqual(['arduino:avr', 'arduino:esp32', 'esp32:esp32']);
    expect(cores[0]?.installedVersion).toBe('1.8.6');
    expect(envelope.data?.updatable).toEqual(['arduino:esp32', 'esp32:esp32']);
  });

  it('refuses to install a core without confirmation', async () => {
    const h = harness();
    const { envelope } = await call(h, 'arduino_install_core', { core: 'esp32:esp32' });
    expect(envelope.error?.code).toBe('CONFIRMATION_REQUIRED');
    expect(argsMatching(h, 'core', 'install')).toHaveLength(0);
  });

  it('builds `core install` with post-install scripts skipped', async () => {
    const h = harness((r) => r.on('arduino-cli', ['core', 'install']).reply({ stdout: '' }));
    await call(h, 'arduino_install_core', { core: 'arduino:samd@1.8.14', confirm: true });
    expect(argsMatching(h, 'core', 'install')[0]).toEqual([
      'core',
      'install',
      '--skip-post-install',
      '--json',
      '--no-color',
      '--',
      'arduino:samd@1.8.14',
    ]);
  });

  it('touches no index for a core in the default one', async () => {
    const h = harness((r) => r.on('arduino-cli', ['core', 'install']).reply({ stdout: '' }));
    await call(h, 'arduino_install_core', { core: 'arduino:avr', confirm: true });
    expect(argsMatching(h, 'core', 'update-index')).toHaveLength(0);
  });

  it('finds a well-known core by itself, refreshing the index before installing', async () => {
    const h = harness((r) =>
      r
        .on('arduino-cli', ['core', 'update-index'])
        .reply({ stdout: '{"updated_indexes":[]}' })
        .on('arduino-cli', ['core', 'install'])
        .reply({ stdout: '' }),
    );
    const { envelope } = await call(h, 'arduino_install_core', {
      core: 'rp2040:rp2040',
      confirm: true,
    });

    const order = h.runner.calls
      .map((c) => c.args[1])
      .filter((a) => a !== 'dump' && a !== '--json');
    expect(order).toEqual(['update-index', 'install']);
    const url =
      'https://github.com/earlephilhower/arduino-pico/releases/download/global/package_rp2040_index.json';
    for (const argv of [
      argsMatching(h, 'core', 'update-index')[0],
      argsMatching(h, 'core', 'install')[0],
    ]) {
      expect(argv?.[(argv?.indexOf('--additional-urls') ?? 0) + 1]).toBe(url);
    }
    expect(envelope.data).toMatchObject({ indexUpdated: true, additionalUrls: [url] });
  });

  it('takes a caller URL, and keeps it for later calls in this server', async () => {
    const url = 'https://example.com/package_vendor_index.json';
    const h = harness((r) =>
      r
        .on('arduino-cli', ['core', 'update-index'])
        .reply({ stdout: '{}' })
        .on('arduino-cli', ['core', 'install'])
        .reply({ stdout: '' })
        .on('arduino-cli', ['core', 'list'])
        .reply({ stdout: fixture('core-list.json') }),
    );
    await call(h, 'arduino_install_core', {
      core: 'vendor:thing',
      additionalUrls: [url],
      confirm: true,
    });
    await call(h, 'arduino_list_cores', { all: true });
    const list = argsMatching(h, 'core', 'list')[0] ?? [];
    expect(list[list.indexOf('--additional-urls') + 1]).toBe(url);
  });

  it('refuses a plain-http URL before anything runs', async () => {
    const h = harness((r) => r);
    const { envelope } = await call(h, 'arduino_install_core', {
      core: 'vendor:thing',
      additionalUrls: ['http://example.com/package_vendor_index.json'],
      confirm: true,
    });
    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
    expect(argsMatching(h, 'core')).toHaveLength(0);
  });

  it('goes on to install when an index cannot be refreshed, and says so', async () => {
    const h = harness((r) =>
      r
        .on('arduino-cli', ['core', 'update-index'])
        .reply({ code: 1, stderr: win32Fixture('core-update-index-unreachable.stderr.json') })
        .on('arduino-cli', ['core', 'install'])
        .reply({ stdout: '' }),
    );
    const { envelope, summary } = await call(h, 'arduino_install_core', {
      core: 'esp32:esp32',
      confirm: true,
    });
    expect(envelope.data).toMatchObject({
      installed: true,
      indexUpdated: false,
      indexWarning: 'Some indexes could not be updated.',
    });
    expect(summary).toContain('could not be refreshed');
  });

  it('explains a core that is in no index, including why the refresh failed', async () => {
    const h = harness((r) =>
      r
        .on('arduino-cli', ['core', 'update-index'])
        .reply({ code: 1, stderr: win32Fixture('core-update-index-unreachable.stderr.json') })
        .on('arduino-cli', ['core', 'install'])
        .reply({ code: 7, stderr: win32Fixture('core-install-unknown-platform.stderr.json') }),
    );
    const { envelope } = await call(h, 'arduino_install_core', {
      core: 'esp32:esp32',
      confirm: true,
    });
    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
    expect(envelope.error?.message).toContain('Refreshing the indexes also failed');
    expect(envelope.error?.remediation?.join('\n')).toContain('package_esp32_index.json');
  });

  it('asks for a URL when the core is not one it knows', async () => {
    const h = harness((r) =>
      r
        .on('arduino-cli', ['core', 'install'])
        .reply({ code: 7, stderr: win32Fixture('core-install-unknown-platform.stderr.json') }),
    );
    const { envelope } = await call(h, 'arduino_install_core', {
      core: 'nosuch:thing',
      confirm: true,
    });
    expect(envelope.error?.remediation?.join('\n')).toContain('additionalUrls');
  });

  it('merges URLs from the arduino-cli config rather than hiding them', async () => {
    const url = 'https://example.com/package_mine_index.json';
    // Not `baseRunner`, whose empty config would answer first.
    const runner = new FakeProcessRunner()
      .on('arduino-cli', ['version'])
      .reply({ stdout: fixture('version.json') })
      .on('arduino-cli', ['config', 'dump'])
      .reply({ stdout: JSON.stringify({ config: { board_manager: { additional_urls: [url] } } }) })
      .on('arduino-cli', ['core', 'update-index'])
      .reply({ stdout: '{}' })
      .on('arduino-cli', ['core', 'install'])
      .reply({ stdout: '' });
    const h = createHarness({ cliPath, projectRoots: [root], runner });
    await call(h, 'arduino_install_core', { core: 'teensy:avr', confirm: true });
    const argv = argsMatching(h, 'core', 'install')[0] ?? [];
    expect(argv[argv.indexOf('--additional-urls') + 1]).toBe(
      `${url},https://www.pjrc.com/teensy/package_teensy_index.json`,
    );
  });

  it('passes --no-overwrite through to the CLI', async () => {
    const h = harness((r) => r.on('arduino-cli', ['core', 'install']).reply({ stdout: '' }));
    await call(h, 'arduino_install_core', {
      core: 'arduino:avr',
      noOverwrite: true,
      confirm: true,
    });
    expect(argsMatching(h, 'core', 'install')[0]).toEqual([
      'core',
      'install',
      '--no-overwrite',
      '--skip-post-install',
      '--json',
      '--no-color',
      '--',
      'arduino:avr',
    ]);
  });

  it('reports the CLI error envelope from stderr for an unknown core', async () => {
    const h = harness((r) =>
      r
        .on('arduino-cli', ['core', 'install'])
        .reply({ code: 1, stderr: fixture('core-install-error.stderr.json') }),
    );
    const { envelope } = await call(h, 'arduino_install_core', {
      core: 'nosuch:core',
      confirm: true,
    });
    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
    expect(envelope.error?.message).toContain('nosuch:core is not in any Board Manager index');
  });

  it('rejects something that is not a core identifier before running anything', async () => {
    const h = harness();
    const { envelope } = await call(h, 'arduino_install_core', {
      core: 'not a core',
      confirm: true,
    });
    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
    expect(argsMatching(h, 'core', 'install')).toHaveLength(0);
  });
});

describe('library tools', () => {
  it('builds `lib search` with compact output and the query after --', async () => {
    const h = harness((r) =>
      r.on('arduino-cli', ['lib', 'search']).reply({ stdout: fixture('lib-search-servo.json') }),
    );
    const { envelope } = await call(h, 'arduino_lib_search', { query: 'servo', limit: 3 });
    expect(argsMatching(h, 'lib', 'search')[0]).toEqual([
      'lib',
      'search',
      '--omit-releases-details',
      '--json',
      '--no-color',
      '--',
      'servo',
    ]);
    const libraries = envelope.data?.libraries as Array<{ name: string }>;
    expect(libraries).toHaveLength(3);
    expect(libraries[0]?.name).toBe('Servo');
    expect(envelope.data?.total).toBe(176);
  });

  it('reports an empty search as a normal result', async () => {
    const h = harness((r) =>
      r.on('arduino-cli', ['lib', 'search']).reply({ stdout: fixture('lib-search-empty.json') }),
    );
    const { envelope, summary } = await call(h, 'arduino_lib_search', { query: 'zzzznotalibrary' });
    expect(envelope.ok).toBe(true);
    expect(envelope.data?.libraries).toEqual([]);
    expect(summary).toContain('No library in the index matched');
  });

  it('builds `lib list` and reports the sketchbook from config dump', async () => {
    const h = harness((r) =>
      r.on('arduino-cli', ['lib', 'list']).reply({ stdout: fixture('lib-list-all.json') }),
    );
    const { envelope } = await call(h, 'arduino_lib_list', { all: true });
    expect(argsMatching(h, 'lib', 'list')[0]).toEqual([
      'lib',
      'list',
      '--all',
      '--json',
      '--no-color',
    ]);
    expect(envelope.data?.sketchbook).toBe('<HOME>/Documents/Arduino');
    expect(envelope.data?.libraries as unknown[]).toHaveLength(74);
  });

  it('rejects a malformed FQBN before invoking arduino-cli on lib_list', async () => {
    const h = harness();
    const { envelope } = await call(h, 'arduino_lib_list', { fqbn: '--all' });
    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
    expect(argsMatching(h, 'lib', 'list')).toEqual([]);
  });

  it('builds `lib install` only after confirmation', async () => {
    const h = harness((r) => r.on('arduino-cli', ['lib', 'install']).reply({ stdout: '' }));
    const refused = await call(h, 'arduino_lib_install', { library: 'Servo' });
    expect(refused.envelope.error?.code).toBe('CONFIRMATION_REQUIRED');

    await call(h, 'arduino_lib_install', { library: 'Servo@1.2.1', confirm: true, noDeps: true });
    expect(argsMatching(h, 'lib', 'install')[0]).toEqual([
      'lib',
      'install',
      '--no-deps',
      '--json',
      '--no-color',
      '--',
      'Servo@1.2.1',
    ]);
  });
});

describe('arduino_upload validation', () => {
  it('rejects a flag-like programmer id before invoking arduino-cli', async () => {
    const h = harness();
    const { envelope } = await call(h, 'arduino_upload', {
      sketch,
      fqbn: 'arduino:avr:uno',
      port: 'COM3',
      programmer: '--erase',
    });
    expect(envelope.error?.code).toBe('INVALID_ARGUMENT');
    expect(argsMatching(h, 'upload')).toEqual([]);
  });
});

describe('arduino_doctor', () => {
  it('reports the toolchain, cores and the missing-board case', async () => {
    const h = harness((r) =>
      r
        .on('arduino-cli', ['core', 'list'])
        .reply({ stdout: fixture('core-list.json') })
        .on('arduino-cli', ['board', 'list'])
        .reply({ stdout: fixture('board-list-no-board.json') }),
    );
    const { envelope, summary } = await call(h, 'arduino_doctor');

    expect(envelope.ok).toBe(true);
    expect(envelope.data?.scope).toBe('arduino');
    // No board connected is a warning, never a failure.
    expect(envelope.data?.status).toBe('degraded');
    expect(summary).toContain('arduino:avr 1.8.6');
    expect(summary).toContain('No board is connected');
  });

  it('fails the report when arduino-cli itself cannot be found', async () => {
    const h = createHarness({
      cliPath: path.join(root, 'no-such-arduino-cli'),
      projectRoots: [root],
      runner: baseRunner(),
    });
    const { envelope, summary } = await call(h, 'arduino_doctor');
    expect(envelope.data?.status).toBe('unusable');
    expect(summary).toContain('Not found');
    expect(summary).toContain('ARDUINO_CLI_PATH');
  });
});
