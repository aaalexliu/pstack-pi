import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const skipped = new Set(['.git', 'node_modules']);

/** @param {string} dir @returns {string[]} */
function files(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (skipped.has(entry.name)) return [];
    const path = join(dir, entry.name);
    return entry.isDirectory() ? files(path) : entry.isFile() ? [path] : [];
  });
}

test('no file in the package tree holds a merge-conflict marker, as ADAPTATIONS.md once did for ten days', () => {
  /** @type {string[]} */
  const hits = [];
  for (const file of files(root)) {
    const text = readFileSync(file, 'utf8');
    if (text.includes('\0')) continue;
    text.split('\n').forEach((line, index) => {
      if (/^(<{7}|>{7})( |$)/u.test(line)) hits.push(`${file.slice(root.length)}:${index + 1}`);
    });
  }
  assert.deepEqual(hits, []);
});
