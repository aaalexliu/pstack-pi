import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { parseJson } from './json.mjs';

/** @typedef {Record<string, Record<string, {count: number}>>} Suppressions */

const FILE = 'eslint-suppressions.json';
const base = process.argv[2] ?? 'origin/main';

/** @param {string[]} args */
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' });

/** @type {Suppressions} */
const now = parseJson(readFileSync(FILE, 'utf8'));
const isFirstList = git('ls-tree', '--name-only', base, '--', FILE) === '';
/** @type {Suppressions} */
const before = isFirstList ? now : parseJson(git('show', `${base}:${FILE}`));
for (const [file, rules] of Object.entries(now)) {
  for (const [rule, { count }] of Object.entries(rules)) {
    const allowed = before[file]?.[rule]?.count ?? 0;
    if (count <= allowed) continue;
    console.error(`${FILE}: ${file} has ${count} of ${rule}, and ${base} has ${allowed}. Fix the finding instead.`);
    process.exitCode = 1;
  }
}
