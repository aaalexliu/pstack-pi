import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { parseJson } from './json.mjs';

/** @typedef {Record<string, Record<string, {count: number}>>} Suppressions */

const ESLINT = 'eslint-suppressions.json';
const DESLOP = '.deslop-please.allow';
const DESLOP_PINNED_IN = 'scripts/deslop.sh';
const NOT_OURS = /^(?:@aaalexliu\/pstack-pi\/)?(?:vendor|skills|agents)\//;
const NAMES_A_GROUP = new Set(['module-cycle', 'tangle']);
const base = process.argv[2] ?? 'origin/main';

/** @param {string[]} args */
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' });

/** @param {string} finding @param {number} count @param {number} allowed */
function refuseGrowth(finding, count, allowed) {
  if (count <= allowed) return;
  console.error(`${finding}: ${count}, and ${base} has ${allowed}. Fix the finding instead.`);
  process.exitCode = 1;
}

/** @param {string} list */
function oursByLint(list) {
  /** @type {Map<string, number>} */
  const named = new Map();
  for (const line of list.split('\n')) {
    if (line === '' || line.startsWith('#')) continue;
    const space = line.indexOf(' ');
    const lint = line.slice(0, space);
    const key = line.slice(space + 1);
    const ours = (NAMES_A_GROUP.has(lint) ? key.split(',') : [key]).filter((member) => !NOT_OURS.test(member));
    named.set(lint, (named.get(lint) ?? 0) + ours.length);
  }
  return named;
}

/** @param {string} script @param {string} where */
function pinnedDeslop(script, where) {
  const sets = script.split('\n').filter((line) => /^\s*version=/.test(line));
  const version = sets.length === 1 ? /^version=(\d+\.\d+\.\d+)$/.exec(sets[0] ?? '')?.[1] : undefined;
  if (version === undefined) {
    console.error(`${DESLOP_PINNED_IN} ${where} must set version once, on a line such as version=0.3.0.`);
    process.exit(1);
  }
  return version;
}

/** @type {Suppressions} */
const now = parseJson(readFileSync(ESLINT, 'utf8'));
/** @type {Suppressions} */
const before = parseJson(git('show', `${base}:${ESLINT}`));
for (const [file, rules] of Object.entries(now)) {
  for (const [rule, { count }] of Object.entries(rules)) {
    refuseGrowth(`${ESLINT}: ${rule} in ${file}`, count, before[file]?.[rule]?.count ?? 0);
  }
}

if (git('ls-tree', '--name-only', base, '--', DESLOP) !== '') {
  const was = pinnedDeslop(git('show', `${base}:${DESLOP_PINNED_IN}`), `at ${base}`);
  const is = pinnedDeslop(readFileSync(DESLOP_PINNED_IN, 'utf8'), 'in this checkout');
  if (was === is) {
    const allowed = oursByLint(git('show', `${base}:${DESLOP}`));
    for (const [lint, count] of oursByLint(readFileSync(DESLOP, 'utf8'))) {
      refuseGrowth(`${DESLOP}: ${lint} in our code`, count, allowed.get(lint) ?? 0);
    }
  } else {
    console.log(
      `${DESLOP}: ${base} pins deslop-please ${was} and this checkout pins ${is}, so the list starts over. Review every line of it.`,
    );
  }
}
