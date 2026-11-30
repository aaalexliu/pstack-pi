import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const root = new URL('../../', import.meta.url);

// A merge once left <<<<<<< and >>>>>>> lines in ADAPTATIONS.md for ten days.
test('no tracked file holds a merge-conflict marker', () => {
  const files = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);
  /** @type {string[]} */
  const hits = [];
  for (const file of files) {
    const text = readFileSync(new URL(file, root), 'utf8');
    if (text.includes('\0')) continue;
    text.split('\n').forEach((line, index) => {
      if (/^(<{7}|>{7})( |$)/u.test(line)) hits.push(`${file}:${index + 1}`);
    });
  }
  assert.deepEqual(hits, []);
});
