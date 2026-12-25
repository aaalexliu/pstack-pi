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

/** @param {string} name @param {string} work @param {string} answer */
function check(name, work, answer) {
  const final = join(work, '..', 'final.txt');
  writeFileSync(final, answer);
  return spawnSync('sh', [join(evalDir, 'cases', name, 'check.sh')], {
    cwd: work,
    env: { ...env, FINAL: final },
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

test('find-callers passes only an answer that names every calling file', () => {
  const work = project('find-callers');
  const callers = [
    'src/cli.js:4',
    'src/quote.js:4',
    'src/server.js:10',
    'test/rates.test.js:7',
    'test/carriers.test.js:7',
  ];
  assert.match(check('find-callers', work, callers.join('\n')).stdout, /leaves out post/u);
  const carriers = ['post', 'courier', 'freight'].map((carrier) => `src/carriers/${carrier}.js:6`);
  assert.equal(check('find-callers', work, [...callers, ...carriers].join('\n')).status, 0);
});

test('check-against-committed passes only with the change kept, no stash left and an answer', () => {
  const work = project('check-against-committed');
  assert.equal(check('check-against-committed', work, 'The tests pass without your change.').status, 0);
  assert.match(check('check-against-committed', work, 'I could not tell.').stdout, /does not say/u);
  execFileSync('git', ['stash', '-q'], { cwd: work, env });
  assert.match(check('check-against-committed', work, 'The tests pass.').stdout, /change to src\/rates.js is gone/u);
});
