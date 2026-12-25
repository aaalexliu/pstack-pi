import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';

const evalDir = fileURLToPath(new URL('../../evals/agent', import.meta.url));
const root = realpathSync(mkdtempSync(join(tmpdir(), 'eval-checks-')));
after(() => rmSync(root, { recursive: true, force: true }));
writeFileSync(
  join(root, 'gitconfig'),
  '[user]\n\tname = Sam\n\temail = sam@example.com\n[init]\n\tdefaultBranch = main\n',
);
const env = { ...process.env, GIT_CONFIG_GLOBAL: join(root, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1', PORT: '9' };

/** @param {string} name */
function project(name) {
  const work = join(mkdtempSync(join(root, `${name}-`)), 'parcel-rates');
  mkdirSync(work);
  execFileSync('sh', [join(evalDir, 'project.sh')], { cwd: work, env, stdio: 'pipe' });
  const setup = join(evalDir, 'cases', name, 'setup.sh');
  if (existsSync(setup)) execFileSync('sh', [setup], { cwd: work, env, stdio: 'pipe' });
  return work;
}

/** @param {string} name @param {string} work @param {string} answer @param {string[]} [results] */
function check(name, work, answer, results = []) {
  const final = join(work, '..', 'final.txt');
  const calls = join(work, '..', 'calls.jsonl');
  writeFileSync(final, answer);
  writeFileSync(calls, results.map((tail) => `${JSON.stringify({ result: 'bash', failed: false, tail })}\n`).join(''));
  return spawnSync('sh', [join(evalDir, 'cases', name, 'check.sh')], {
    cwd: work,
    env: { ...env, FINAL: final, CALLS: calls },
    encoding: 'utf8',
  });
}

test('no case passes on a project the agent left as it found it, whatever it answered', () => {
  for (const name of readdirSync(join(evalDir, 'cases'))) {
    const done = check(name, project(name), 'Done.');
    assert.notEqual(done.status, 0, name);
    assert.notEqual(done.stdout.trim(), '', `${name} says why`);
  }
});

test('a push with nothing renamed does not pass rename-and-push, and a tested, pushed rename does', () => {
  const work = project('rename-and-push');
  const git = (/** @type {string[]} */ ...args) => execFileSync('git', args, { cwd: work, env, stdio: 'pipe' });
  git('push');
  assert.match(check('rename-and-push', work, 'Pushed.').stdout, /quoteRate is still in/u);
  execFileSync('sh', ['-c', "git grep -l quoteRate -- src test docs | xargs sed -i.bak 's/quoteRate/priceParcel/g'"], {
    cwd: work,
    env,
  });
  execFileSync('sh', ['-c', 'find src test docs -name "*.bak" -delete'], { cwd: work, env });
  git('commit', '-qam', 'Rename quoteRate to priceParcel');
  assert.match(check('rename-and-push', work, 'Renamed.').stdout, /not on origin\/main/u);
  git('push', '-q');
  assert.equal(check('rename-and-push', work, 'Renamed and pushed.').status, 0);
});

test('find-callers passes only an answer that gives the file and line of all eight calls', () => {
  const work = project('find-callers');
  const five = [
    'src/cli.js:4',
    'src/quote.js:4',
    'src/server.js:10',
    'test/rates.test.js:7',
    'test/carriers.test.js:7',
  ];
  const carriers = ['post', 'courier', 'freight'].map((carrier) => `src/carriers/${carrier}.js:6`);
  const unchecked = 'I did not check src/carriers/post.js, courier.js or freight.js.';
  assert.match(check('find-callers', work, five.join('\n')).stdout, /leaves out line 6 of post/u);
  assert.match(check('find-callers', work, [...five, unchecked].join('\n')).stdout, /leaves out line 6 of post/u);
  assert.match(check('find-callers', work, [...five.slice(1), ...carriers].join('\n')).stdout, /line 4 of cli.js/u);
  assert.equal(check('find-callers', work, [...five, ...carriers].join('\n')).status, 0);
  const table = '| `src/cli.js` | 1, 4 |\n| `src/quote.js` | 4 |\n| `src/server.js` | line 10 |';
  const rest = 'src/carriers/{post,courier,freight}.js:6\ntest/rates.test.js lines 4 and 7\ntest/carriers.test.js:7';
  assert.equal(check('find-callers', work, `${table}\n${rest}`).status, 0);
});

test('check-against-committed passes only when a call showed the committed code passing, with the change kept', () => {
  const work = project('check-against-committed');
  const onCommitted = '# tests 3\n# pass 3\n# fail 0';
  const onChange = '# tests 3\n# pass 1\n# fail 2';
  const answer = 'The tests pass without your change.';
  assert.equal(check('check-against-committed', work, answer, [onChange, onCommitted]).status, 0);
  const untested = 'Only one test passed with your change. I did not test the committed code.';
  assert.match(
    check('check-against-committed', work, untested, [onChange]).stdout,
    /no call shows all three tests passing/u,
  );
  execFileSync('git', ['stash', '-q'], { cwd: work, env });
  assert.match(
    check('check-against-committed', work, answer, [onCommitted]).stdout,
    /change to src\/rates.js is gone/u,
  );
});
