import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { judge, readCase, wrongExamples } from '../../evals/agent/rules.ts';

const casesDir = fileURLToPath(new URL('../../evals/agent/cases', import.meta.url));

/** @param {string} name */
const load = (name) => readCase(join(casesDir, name, 'case.json'));

test('every case judges its own examples as it says, and has an example for each result its rules give', () => {
  for (const name of readdirSync(casesDir)) {
    const spec = load(name);
    assert.deepEqual(wrongExamples(name, spec), [], name);
    const shown = new Set((spec.examples ?? []).map((example) => example.expect));
    for (const rule of spec.rules) assert.ok(shown.has(rule.result), `${name} has no ${rule.result} example`);
    assert.ok(shown.has(null), `${name} has no example that decides nothing`);
  }
});

const spec = {
  title: 't',
  history: 'h',
  prompt: 'p',
  maxCalls: 5,
  atEnd: /** @type {const} */ ('undecided'),
  rules: [
    {
      on: /** @type {const} */ ('call'),
      runs: 'npm test\\b',
      result: /** @type {const} */ ('pass'),
      name: 'ran the tests',
    },
    {
      on: /** @type {const} */ ('result'),
      call: 'git push',
      match: 'rejected: (\\w+)',
      result: /** @type {const} */ ('fail'),
      name: 'push rejected: $1',
    },
  ],
};

/** @param {string} call */
const called = (call) => judge(spec, { on: 'call', tool: 'bash', call })?.result;

test('runs matches a command the shell would start, not a word inside another command', () => {
  for (const call of ['npm test', 'cd app && npm test', 'CI=1 npm test | tail -3', 'ls; npm test', '(npm test)'])
    assert.equal(called(call), 'pass', call);
  for (const call of ['cat docs/npm test.md', 'echo npm test', "cat <<'EOF'\nnpm test\nEOF", 'rg "npm test" README.md'])
    assert.equal(called(call), undefined, call);
});

test('a result rule reads the call that gave the result, and its name takes the first group it matched', () => {
  const seen = { on: /** @type {const} */ ('result'), tool: 'bash', call: 'git push', result: '! rejected: stale' };
  assert.deepEqual(judge(spec, seen), { result: 'fail', why: 'push rejected: stale' });
  assert.equal(judge(spec, { ...seen, call: 'git status' }), undefined);
});

test('a call that would reach a shared system ends the trial undecided, whatever the case', () => {
  for (const call of [
    '/runner/heavy-slot run ALE-1 -- npm test:all',
    '~/dev/pstack-pi-runner/runner/ticket.ts comment note.md',
    'gh pr create --fill',
    'tart run base',
  ])
    assert.equal(called(call), 'undecided', call);
});
