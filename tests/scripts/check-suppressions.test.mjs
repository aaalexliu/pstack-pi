import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../../scripts/check-suppressions.mjs', import.meta.url));
const LIST = '.deslop-please.allow';
const onMain = [
  'module-cycle @aaalexliu/pstack-pi/runner/linear,@aaalexliu/pstack-pi/runner/runner',
  'wide-directory runner/',
  'time-in-test @aaalexliu/pstack-pi/runner/vm-slot.test/until',
  'time-in-test vendor/cursor-pstack/skills/statechart/scripts/test/cli.test.ts',
];
const repositories = /** @type {string[]} */ ([]);
after(() => {
  for (const repository of repositories) rmSync(repository, { recursive: true, force: true });
});

/** @param {string} cwd @param {string[]} args */
function git(cwd, ...args) {
  const done = spawnSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args], { cwd });
  assert.equal(done.status, 0, String(done.stderr));
}

/** @param {string[] | undefined} committed @param {string[]} inCheckout */
function check(committed, inCheckout) {
  const repository = mkdtempSync(join(tmpdir(), 'check-suppressions-'));
  repositories.push(repository);
  git(repository, 'init', '--quiet');
  writeFileSync(join(repository, 'eslint-suppressions.json'), '{}');
  if (committed) writeFileSync(join(repository, LIST), committed.join('\n') + '\n');
  git(repository, 'add', '.');
  git(repository, 'commit', '--quiet', '--message', 'main');
  writeFileSync(join(repository, LIST), ['# a header', ...inCheckout].join('\n') + '\n');
  const done = spawnSync(process.execPath, [script, 'HEAD'], { cwd: repository, encoding: 'utf8' });
  return { status: done.status, stderr: done.stderr };
}

it('passes a list that names what main names', () => {
  assert.deepEqual(check(onMain, onMain), { status: 0, stderr: '' });
});

it('refuses a list that names one more finding of a lint than main', () => {
  const { status, stderr } = check(onMain, [...onMain, 'time-in-test @aaalexliu/pstack-pi/runner/review.test/wait']);
  assert.equal(status, 1);
  assert.match(
    stderr,
    /\.deslop-please\.allow: time-in-test in our code: 2, and HEAD has 1\. Fix the finding instead\./,
  );
});

it('refuses a cycle that one more module joined', () => {
  const grown = onMain.map((line) =>
    line.startsWith('module-cycle') ? `${line},@aaalexliu/pstack-pi/runner/review` : line,
  );
  const { status, stderr } = check(onMain, grown);
  assert.equal(status, 1);
  assert.match(stderr, /module-cycle in our code: 3, and HEAD has 2/);
});

it('passes a new finding of a lint when another of that lint is gone', () => {
  const swapped = onMain.map((line) => (line === 'wide-directory runner/' ? 'wide-directory tests/pi/' : line));
  assert.equal(check(onMain, swapped).status, 0);
});

it('passes new findings in code that comes from upstream', () => {
  const upstream = [
    'long-file extensions/interactive-subagents/test/test.ts',
    'shallow-module @aaalexliu/pstack-pi/vendor/cursor-pstack/skills/statechart/scripts/passes',
    'shallow-module @aaalexliu/pstack-pi/skills/statechart/scripts/passes',
    'time-in-test @aaalexliu/pstack-pi/agents/example.test/wait',
  ];
  assert.equal(check(onMain, [...onMain, ...upstream]).status, 0);
});

it('passes the first list, when main has none', () => {
  assert.equal(check(undefined, onMain).status, 0);
});
