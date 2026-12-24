import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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

/** @param {string[] | undefined} committed @param {string[]} inCheckout @param {string} pinnedInCheckout */
function check(committed, inCheckout, pinnedInCheckout = '0.3.0') {
  const repository = mkdtempSync(join(tmpdir(), 'check-suppressions-'));
  repositories.push(repository);
  const pin = (/** @type {string} */ version) =>
    writeFileSync(join(repository, 'scripts/deslop.sh'), `#!/bin/sh\nset -eu\n\nversion=${version}\n`);
  git(repository, 'init', '--quiet');
  mkdirSync(join(repository, 'scripts'));
  pin('0.3.0');
  writeFileSync(join(repository, 'eslint-suppressions.json'), '{}');
  if (committed) writeFileSync(join(repository, LIST), committed.join('\n') + '\n');
  git(repository, 'add', '.');
  git(repository, 'commit', '--quiet', '--message', 'main');
  writeFileSync(join(repository, LIST), ['# a header', ...inCheckout].join('\n') + '\n');
  pin(pinnedInCheckout);
  const done = spawnSync(process.execPath, [script, 'HEAD'], { cwd: repository, encoding: 'utf8' });
  return { status: done.status, stderr: done.stderr, stdout: done.stdout };
}

it('passes a list that names what main names', () => {
  assert.deepEqual(check(onMain, onMain), { status: 0, stderr: '', stdout: '' });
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

it('passes new findings in code that sync writes from upstream', () => {
  const upstream = [
    'shallow-module @aaalexliu/pstack-pi/vendor/cursor-pstack/skills/statechart/scripts/passes',
    'shallow-module @aaalexliu/pstack-pi/skills/statechart/scripts/passes',
    'time-in-test @aaalexliu/pstack-pi/agents/example.test/wait',
  ];
  assert.equal(check(onMain, [...onMain, ...upstream]).status, 0);
});

it('refuses a new finding in the subagents subtree, which we edit by hand', () => {
  const { status, stderr } = check(onMain, [
    ...onMain,
    'time-in-test extensions/interactive-subagents/test/pstack.test.ts',
  ]);
  assert.equal(status, 1);
  assert.match(stderr, /time-in-test in our code: 2, and HEAD has 1/);
});

it('counts a file with a comma in its name as one finding', () => {
  const renamed = onMain.map((line) => line.replace('vm-slot.test/until', 'vm,slot.test/until'));
  assert.equal(check(onMain, renamed).status, 0);
});

it('passes a longer list when the pinned deslop-please version changed, and says the list starts over', () => {
  const found = [...onMain, 'time-in-test @aaalexliu/pstack-pi/runner/review.test/wait'];
  assert.equal(check(onMain, found).status, 1);
  const { status, stdout } = check(onMain, found, '0.4.0');
  assert.equal(status, 0);
  assert.match(
    stdout,
    /HEAD pins deslop-please 0\.3\.0 and this checkout pins 0\.4\.0, so the list starts over\. Review every line of it\./,
  );
});

it('fails when it cannot read the pinned version, and does not take that for a change of version', () => {
  const found = [...onMain, 'time-in-test @aaalexliu/pstack-pi/runner/review.test/wait'];
  for (const unreadable of ['0.3.0 ', '"0.3.0"', '0.3.0\r', '0.2.0\nversion=0.3.0', '0.3.0\n  version=0.3.0']) {
    const { status, stderr } = check(onMain, found, unreadable);
    assert.equal(status, 1);
    assert.match(
      stderr,
      /scripts\/deslop\.sh in this checkout must set version once, on a line such as version=0\.3\.0\./,
    );
  }
});

it('passes the first list, when main has none', () => {
  assert.equal(check(undefined, onMain).status, 0);
});
