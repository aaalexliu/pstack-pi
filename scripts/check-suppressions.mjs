import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { parseJson } from './json.mjs';

/** @typedef {Record<string, Record<string, {count: number}>>} Suppressions */

const FILE = 'eslint-suppressions.json';
const base = process.argv[2] ?? 'origin/main';

/** @type {Suppressions} */
const now = parseJson(readFileSync(FILE, 'utf8'));
/** @type {Suppressions} */
const before = parseJson(execFileSync('git', ['show', `${base}:${FILE}`], { encoding: 'utf8' }));
for (const [file, rules] of Object.entries(now)) {
  for (const [rule, { count }] of Object.entries(rules)) {
    const allowed = before[file]?.[rule]?.count ?? 0;
    if (count <= allowed) continue;
    console.error(`${FILE}: ${file} has ${count} of ${rule}, and ${base} has ${allowed}. Fix the finding instead.`);
    process.exitCode = 1;
  }
}
