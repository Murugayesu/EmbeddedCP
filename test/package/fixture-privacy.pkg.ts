/**
 * Keeps e-mail addresses out of the recorded fixtures.
 *
 * Real tool output carries them: arduino-cli prints the maintainers of every core and
 * library it knows. They are people's addresses and no test needs them, and a capture
 * made later would bring them straight back, so this looks at every fixture.
 *
 * Bytes are read as latin1, because some fixtures are binary and a capture must not
 * be able to hide an address behind a decoding error. NULs go too, because PowerShell's
 * `>` writes UTF-16, which would put one between every letter of a Windows capture.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const fixturesDir = fileURLToPath(new URL('../fixtures/', import.meta.url));

const ADDRESS = /[A-Za-z0-9._%+-]+@((?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,})/g;
/** GitHub's own placeholder, which belongs to nobody. */
const ALLOWED = /@users\.noreply\.github\.com$/i;
/**
 * `arduino:esp32@2.0.18-20240930.arduino3` is a version pinned to a platform. Two
 * numeric labels tell it from an address, and one would not: 163.com is a real domain.
 */
const VERSION = /^\d+\.\d+/;

function addressesIn(text: string): string[] {
  return [...text.replaceAll('\0', '').matchAll(ADDRESS)]
    .filter((match) => !VERSION.test(match[1] ?? '') && !ALLOWED.test(match[0]))
    .map((match) => match[0]);
}

async function everyFile(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true, recursive: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name));
}

describe('the fixture address check', () => {
  it.each([
    ['a plain address', 'someone@example.com'],
    [
      'a JSON-escaped one, which is how arduino-cli prints them',
      'Name \\u003csomeone@example.com\\u003e',
    ],
    ['one on a numeric domain', 'someone@163.com'],
    ['one with a long domain', 'a.b+c@mail.example.co.uk'],
    ['one in UTF-16', Buffer.from('someone@example.com', 'utf16le').toString('latin1')],
    ['one posing as the placeholder', 'someone@users.noreply.github.com.example.com'],
  ])('finds %s', (_, text) => {
    expect(addressesIn(text)).toHaveLength(1);
  });

  it.each([
    ['a GitHub placeholder', '12345+someone@users.noreply.github.com'],
    ['a version pinned to a platform', 'arduino:esp32@2.0.18-20240930.arduino3'],
    ['a library pin', 'Servo@1.3.0'],
    ['a scoped package', '@modelcontextprotocol/server'],
  ])('passes %s', (_, text) => {
    expect(addressesIn(text)).toEqual([]);
  });
});

describe('the recorded fixtures', () => {
  it('hold no e-mail address', async () => {
    const files = await everyFile(fixturesDir);
    expect(files.length).toBeGreaterThan(500);

    const found: string[] = [];
    for (const file of files) {
      const addresses = addressesIn(await fs.readFile(file, 'latin1'));
      if (addresses.length > 0) {
        found.push(`${path.relative(fixturesDir, file)}: ${[...new Set(addresses)].join(', ')}`);
      }
    }
    expect(found).toEqual([]);
  });
});
