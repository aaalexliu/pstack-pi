import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { copiesOff } from './checkout.ts';
import { ALEX, git, issue, later, type Lead, lines, readStateOf, setup } from '../tests/fake-runner.ts';

test('an existing worktree is reused, never removed', async () => {
  const t = setup([issue(1)]);
  const dir = t.dirOf(1);
  git(t.repo, 'worktree', 'add', '-q', '-b', 'job/ale-1-job-number-1', dir, 'origin/main');
  writeFileSync(path.join(dir, 'uncommitted.txt'), 'keep me');
  await t.run('--once');
  assert.equal(readFileSync(path.join(dir, 'uncommitted.txt'), 'utf8'), 'keep me');
  assert.equal(t.leads().length, 1);
});

function fakeTools(root: string) {
  const bin = path.join(root, 'bin');
  mkdirSync(bin, { recursive: true });
  const log = path.join(root, 'tools.log');
  writeFileSync(
    path.join(bin, 'npm'),
    `#!/bin/sh\necho "npm $* in $PWD" >> ${JSON.stringify(log)}\nif [ -f npm.fail ]; then echo "npm error code E404" >&2; exit 1; fi\nmkdir -p node_modules && git rev-parse HEAD > node_modules/installed\n`,
    { mode: 0o755 },
  );
  writeFileSync(
    path.join(bin, 'cp'),
    `#!/bin/sh\nif [ -f ${JSON.stringify(path.join(root, 'cp.fail'))} ]; then echo "cp: clonefile failed: Operation not supported" >&2; exit 1; fi\nexec /bin/cp "$@"\n`,
    { mode: 0o755 },
  );
  const before = process.env.PATH;
  process.env.PATH = `${bin}:${before}`;
  return {
    npm: () => lines(log).filter((l) => l.startsWith('npm ')),
    restore: () => {
      process.env.PATH = before;
    },
  };
}

test("each ticket gets a copy-on-write copy of the seed: its own .git, stash and branch, from origin/main with the seed's dependencies", async (c) => {
  const t = setup([issue(1), issue(2)]);
  const tools = fakeTools(t.root);
  c.after(tools.restore);
  writeFileSync(path.join(t.repo, 'package-lock.json'), '{"v":1}\n');
  writeFileSync(path.join(t.repo, '.gitignore'), 'node_modules/\n');
  git(t.repo, 'add', '-A');
  git(t.repo, '-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-q', '-m', 'lockfile');
  git(t.repo, 'push', '-q', 'origin', 'main');
  const main = git(t.repo, 'rev-parse', 'HEAD');
  await t.run('--once');
  const [one, two] = [t.dirOf(1), t.dirOf(2)];
  for (const [n, dir] of [
    [1, one],
    [2, two],
  ] as const) {
    assert.equal(
      git(dir, 'rev-parse', '--git-common-dir'),
      '.git',
      `ALE-${n} has its own .git, not a pointer to the repo's`,
    );
    assert.equal(git(dir, 'branch', '--show-current'), `job/ale-${n}-job-number-${n}`);
    assert.equal(git(dir, 'rev-parse', 'HEAD'), main);
    assert.equal(git(dir, 'remote', 'get-url', 'origin'), git(t.repo, 'remote', 'get-url', 'origin'));
    assert.equal(
      readFileSync(path.join(dir, 'node_modules', 'installed'), 'utf8').trim(),
      main,
      "the seed's installed dependencies came along",
    );
    assert.equal(git(dir, 'status', '--porcelain'), '', '.runner/ stays out of git status');
  }
  assert.equal(git(t.repo, 'worktree', 'list').split('\n').length, 1, 'the repo gained no linked worktree');
  assert.deepEqual(
    tools.npm().map((l) => l.replace(/ in .*\/(\S+)$/, ' in $1')),
    ['npm ci --no-audit --no-fund in pstack-pi'],
    'npm ci ran once, in the seed',
  );

  writeFileSync(path.join(one, 'work.txt'), 'ALE-1 change\n');
  git(one, 'stash', '-q');
  assert.equal(git(two, 'stash', 'list'), '', "ALE-2 cannot see ALE-1's stash");
  git(one, 'stash', 'pop', '-q');

  writeFileSync(path.join(t.repo, 'package-lock.json'), '{"v":2}\n');
  git(t.repo, '-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-q', '-am', 'lockfile 2');
  git(t.repo, 'push', '-q', 'origin', 'main');
  t.addIssue(issue(3));
  await t.run('--once');
  assert.equal(tools.npm().length, 2, 'a new lockfile on main reinstalls in the seed once');
  assert.equal(
    readFileSync(path.join(t.dirOf(3), 'node_modules', 'installed'), 'utf8').trim(),
    git(t.repo, 'rev-parse', 'HEAD'),
  );
  assert.equal(
    readFileSync(path.join(one, 'work.txt'), 'utf8'),
    'ALE-1 change\n',
    'a restart reuses the copy and keeps its edits',
  );
});

test('a pushed ticket branch is checked out again when its copy is gone, and npm ci reruns only if the branch changed a lockfile', async (c) => {
  const t = setup([issue(1)]);
  const tools = fakeTools(t.root);
  c.after(tools.restore);
  writeFileSync(path.join(t.repo, 'package-lock.json'), '{"v":1}\n');
  writeFileSync(path.join(t.repo, '.gitignore'), 'node_modules/\n');
  git(t.repo, 'add', '-A');
  git(t.repo, '-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-q', '-m', 'lockfile');
  git(t.repo, 'push', '-q', 'origin', 'main');
  git(t.repo, 'checkout', '-q', '-b', 'job/ale-1-job-number-1');
  writeFileSync(path.join(t.repo, 'package-lock.json'), '{"v":"branch"}\n');
  git(t.repo, '-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-q', '-am', 'branch lockfile');
  git(t.repo, 'push', '-q', 'origin', 'job/ale-1-job-number-1');
  const pushed = git(t.repo, 'rev-parse', 'HEAD');
  git(t.repo, 'checkout', '-q', 'main');
  git(t.repo, 'branch', '-q', '-D', 'job/ale-1-job-number-1');
  await t.run('--once');
  assert.equal(git(t.dirOf(1), 'rev-parse', 'HEAD'), pushed);
  assert.deepEqual(
    tools.npm().map((l) => path.basename(l)),
    ['pstack-pi', 'job-ale-1-job-number-1'],
    "the seed installs main's lockfile, the copy its branch's",
  );
});

function pushLocks(repo: string, locks: Record<string, string>) {
  writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n');
  for (const [folder, text] of Object.entries(locks)) {
    mkdirSync(path.join(repo, folder), { recursive: true });
    writeFileSync(path.join(repo, folder, 'package-lock.json'), text);
  }
  git(repo, 'add', '-A');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-q', '-m', 'lockfiles');
  git(repo, 'push', '-q', 'origin', 'main');
  return git(repo, 'rev-parse', 'HEAD');
}

test('a repo whose only lockfile is one folder down gets that folder installed in the seed, and its copies look installed', async (c) => {
  const t = setup([issue(1), issue(2)]);
  const tools = fakeTools(t.root);
  c.after(tools.restore);
  const main = pushLocks(t.repo, { 'wp-poc': '{"v":1}\n' });
  await t.run('--once');
  for (const n of [1, 2]) {
    const app = path.join(t.dirOf(n), 'wp-poc');
    const installed = path.join(app, 'node_modules', 'installed');
    assert.equal(readFileSync(installed, 'utf8').trim(), main, `ALE-${n} has the seed's dependencies`);
    assert.ok(
      statSync(path.join(app, 'package-lock.json')).mtimeMs <= statSync(installed).mtimeMs,
      `ALE-${n}'s lockfile is no newer than its install, or tools that compare the two install again`,
    );
    assert.ok(!existsSync(path.join(t.dirOf(n), 'node_modules')), 'nothing is installed at the root');
  }
  assert.deepEqual(
    tools.npm().map((l) => l.replace(/.* in .*\/(\S+\/\S+)$/, '$1')),
    ['pstack-pi/wp-poc'],
    'npm ci ran once, in the seed',
  );
});

test('with several lockfiles, a start reinstalls the changed ones only, and a failed install leaves none of them stale', async (c) => {
  const t = setup([issue(1)]);
  const tools = fakeTools(t.root);
  c.after(tools.restore);
  const installedIn = (n: number) =>
    ['a', 'b', 'c'].map((folder) =>
      readFileSync(path.join(t.dirOf(n), folder, 'node_modules', 'installed'), 'utf8').trim(),
    );
  const first = pushLocks(t.repo, { a: '1', b: '1', c: '1' });
  await t.run('--once');
  assert.deepEqual(installedIn(1), [first, first, first]);

  writeFileSync(path.join(t.repo, 'a', 'npm.fail'), '');
  pushLocks(t.repo, { a: '2', b: '2' });
  t.addIssue(issue(2));
  await t.run('--once');
  assert.match(t.leads().at(-1)!.input, /npm error code E404/, 'the lead hears why it got a linked worktree');

  rmSync(path.join(t.repo, 'a', 'npm.fail'));
  const fixed = pushLocks(t.repo, {});
  t.addIssue(issue(3));
  await t.run('--once');
  assert.deepEqual(installedIn(3), [fixed, fixed, first], 'c kept its install, as its lockfile never changed');
});

test("a sub-lead's copy leaves out the files git ignores in the lead's checkout, such as its database setting, and keeps the installed dependencies", async (c) => {
  const t = setup([issue(1)]);
  const tools = fakeTools(t.root);
  c.after(tools.restore);
  pushLocks(t.repo, { '.': '1', 'wp-poc': '1' });
  writeFileSync(path.join(t.repo, '.gitignore'), 'node_modules\n.env*\n.proof-app/\n.next\n.toolchain/\n');
  git(t.repo, '-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-q', '-am', 'ignore');
  git(t.repo, 'push', '-q', 'origin', 'main');
  await t.run('--once');
  const lead = t.dirOf(1);
  const ofTheLead = [
    'wp-poc/.env.development.local',
    'wp-poc/.proof-app/next.log',
    'wp-poc/.next/node_modules/pg/index.js',
    '.env.local',
    '.toolchain/clone/file',
  ];
  for (const file of ofTheLead) {
    mkdirSync(path.dirname(path.join(lead, file)), { recursive: true });
    writeFileSync(path.join(lead, file), 'DATABASE_URL=postgres://127.0.0.1:5432/lead\n');
  }
  git(path.join(lead, '.toolchain', 'clone'), 'init', '-q');
  t.addIssue(issue(50, { parent: 'id-1', delegate: null, labels: [] }));
  assert.match(await t.ticket(lead, 'checkout', 'ALE-50'), /a copy-on-write copy with its own \.git\.$/);
  const sub = `${lead}-ALE-50`;
  assert.deepEqual(
    git(sub, 'status', '--porcelain', '--ignored').split('\n').sort(),
    ['!! node_modules/', '!! wp-poc/node_modules/'],
    'of the files git ignores, only the dependencies came along',
  );
  for (const folder of ['.', 'wp-poc'])
    assert.ok(existsSync(path.join(sub, folder, 'node_modules', 'installed')), `${folder} looks installed`);
  assert.equal(tools.npm().length, 2, 'npm ci ran in the seed only');
  for (const file of ofTheLead) assert.ok(existsSync(path.join(lead, file)), `the lead keeps ${file}`);
});

test('two repos with the same folder name get their own seeds, and a seed whose origin changed is made again', async () => {
  const t = setup([issue(1), issue(2, { labels: ['other'] })]);
  const other = path.join(t.root, 'other');
  mkdirSync(other);
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', path.join(other, 'origin.git')]);
  execFileSync('git', ['clone', '-q', path.join(other, 'origin.git'), path.join(other, 'repo')], { stdio: 'ignore' });
  writeFileSync(path.join(other, 'repo', 'work.txt'), 'other\n');
  git(path.join(other, 'repo'), 'add', '-A');
  git(path.join(other, 'repo'), '-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-q', '-m', 'other');
  git(path.join(other, 'repo'), 'push', '-q', 'origin', 'main');
  t.config.repos.other = { path: path.join(other, 'repo'), base: 'main' };
  await t.run('--once');
  for (const [n, repo] of [
    [1, t.repo],
    [2, path.join(other, 'repo')],
  ] as const) {
    assert.equal(
      git(t.dirOf(n), 'remote', 'get-url', 'origin'),
      git(repo, 'remote', 'get-url', 'origin'),
      `ALE-${n} pushes to its own repo`,
    );
    assert.equal(
      readFileSync(path.join(t.dirOf(n), 'work.txt'), 'utf8'),
      readFileSync(path.join(repo, 'work.txt'), 'utf8'),
    );
  }
  t.config.repos['pstack-pi'] = { path: path.join(other, 'repo'), base: 'main' };
  t.addIssue(issue(3));
  await t.run('--once');
  assert.equal(readFileSync(path.join(t.dirOf(3), 'work.txt'), 'utf8'), 'other\n');
});

test('when the copy fails, the ticket gets a linked worktree and the lead hears why and how to turn copies off', async (c) => {
  const t = setup([issue(1)]);
  const tools = fakeTools(t.root);
  c.after(tools.restore);
  writeFileSync(path.join(t.root, 'cp.fail'), '');
  await t.run('--once');
  const dir = t.dirOf(1);
  assert.notEqual(git(dir, 'rev-parse', '--git-common-dir'), '.git', 'a linked worktree of the repo');
  assert.equal(git(dir, 'branch', '--show-current'), 'job/ale-1-job-number-1');
  const [lead] = t.leads() as [Lead];
  assert.match(lead.input, /could not make your checkout a copy-on-write copy, so it is a linked worktree/);
  assert.match(lead.input, /clonefile failed: Operation not supported/);
  assert.ok(lead.input.includes(`write its link into ${path.join(t.config.worktreeRoot, 'copy-on-write-off')}`));
});

test("a seed copy is not raced by git maintenance that the seed's fetch started, whose lock file `cp -c` lists and then cannot find (ALE-901)", async (c) => {
  const t = setup([issue(1)]);
  const tools = fakeTools(t.root);
  c.after(tools.restore);
  writeFileSync(
    path.join(t.root, 'bin', 'cp'),
    `#!/bin/sh\nsrc="$3"; lock=$(find "$src/.git" -name '*.lock' 2>/dev/null | head -1)\nif [ -n "$lock" ]; then echo "cp: $lock: No such file or directory" >&2; exit 1; fi\nexec /bin/cp "$@"\n`,
    { mode: 0o755 },
  );
  const hooksThatHoldMaintenanceLock = path.join(t.root, 'hooks');
  mkdirSync(hooksThatHoldMaintenanceLock);
  writeFileSync(path.join(hooksThatHoldMaintenanceLock, 'pre-auto-gc'), '#!/bin/sh\nsleep 2\nexit 1\n', {
    mode: 0o755,
  });
  const gcOnceTwoPacks = {
    GIT_CONFIG_COUNT: '3',
    GIT_CONFIG_KEY_0: 'core.hooksPath',
    GIT_CONFIG_VALUE_0: hooksThatHoldMaintenanceLock,
    GIT_CONFIG_KEY_1: 'gc.autoPackLimit',
    GIT_CONFIG_VALUE_1: '1',
    GIT_CONFIG_KEY_2: 'fetch.unpackLimit',
    GIT_CONFIG_VALUE_2: '1',
  };
  Object.assign(process.env, gcOnceTwoPacks);
  c.after(() => {
    for (const key of Object.keys(gcOnceTwoPacks)) delete process.env[key];
  });
  git(t.repo, 'repack', '-q', '-a', '-d');
  const ahead = path.join(t.root, 'ahead');
  execFileSync('git', ['clone', '-q', path.join(t.root, 'origin.git'), ahead], { stdio: 'ignore' });
  writeFileSync(path.join(ahead, 'ahead.txt'), 'ahead\n');
  git(ahead, 'add', '-A');
  git(ahead, '-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-q', '-m', 'ahead');
  git(ahead, 'push', '-q', 'origin', 'main');
  await t.run('--once');
  const dir = t.dirOf(1);
  assert.equal(git(dir, 'rev-parse', '--git-common-dir'), '.git', 'a copy with its own .git, not a linked worktree');
  assert.equal(git(dir, 'rev-parse', 'HEAD'), git(ahead, 'rev-parse', 'HEAD'));
  assert.ok(!t.leads()[0]!.input.includes('copy-on-write'), 'the lead hears of no fallback');
});

test('copy-on-write-off keeps copies off until every ticket it names is Done or Canceled, then the next start deletes it and makes a copy', async (c) => {
  const [why8, why9] = [
    issue(8, { state: 'Done', delegate: null }),
    issue(9, { state: 'In Progress', delegate: null }),
  ];
  const t = setup([issue(1), why8, why9], { maxLeads: 3 });
  const tools = fakeTools(t.root);
  c.after(tools.restore);
  writeFileSync(path.join(t.repo, 'package-lock.json'), '{"v":1}\n');
  writeFileSync(path.join(t.repo, '.gitignore'), 'node_modules/\n');
  git(t.repo, 'add', '-A');
  git(t.repo, '-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-q', '-m', 'lockfile');
  git(t.repo, 'push', '-q', 'origin', 'main');
  const off = path.join(t.config.worktreeRoot, 'copy-on-write-off');
  mkdirSync(t.config.worktreeRoot, { recursive: true });
  writeFileSync(off, 'ALE-8 https://linear.app/x/issue/ALE-8\nhttps://linear.app/x/issue/ALE-9/copies-break\n');
  const isCopy = (n: number) => git(t.dirOf(n), 'rev-parse', '--git-common-dir') === '.git';
  await t.run('--once');
  assert.ok(!isCopy(1), 'ALE-9 is open, so ALE-1 gets a linked worktree');
  assert.ok(existsSync(off));
  assert.ok(!existsSync(path.join(t.config.worktreeRoot, '.seeds')), 'and no seed');
  assert.ok(!t.leads()[0]!.input.includes('copy-on-write'), 'the lead hears of no fallback');
  why9.state = 'Canceled';
  t.addIssue(issue(2));
  await t.run('--once');
  assert.ok(!existsSync(off), 'both tickets are closed, so the start deleted the file');
  assert.ok(isCopy(2), 'and ALE-2 is a copy with its own .git');
  assert.ok(existsSync(path.join(t.dirOf(2), 'node_modules', 'installed')), "with the seed's dependencies");
  writeFileSync(off, 'copies break on this Mac\n');
  t.addIssue(issue(3));
  await t.run('--once');
  assert.ok(!isCopy(3), 'a file that names no ticket keeps copies off, as nothing says when its reason is gone');
  assert.ok(existsSync(off));
});

test('copiesOff keeps a reason a lead writes while Linear answers about the old one', async () => {
  const worktreeRoot = mkdtempSync(path.join(os.tmpdir(), 'copies-off-'));
  const off = path.join(worktreeRoot, 'copy-on-write-off');
  writeFileSync(off, 'https://linear.app/x/issue/ALE-8\n');
  const closed = (key: string) => {
    if (key === 'ALE-8') writeFileSync(off, 'https://linear.app/x/issue/ALE-9\n');
    return Promise.resolve(key === 'ALE-8');
  };
  assert.equal(await copiesOff({ worktreeRoot }, closed), true, 'copies stay off');
  assert.equal(readFileSync(off, 'utf8'), 'https://linear.app/x/issue/ALE-9\n', 'the new reason stays');
  assert.deepEqual(readdirSync(worktreeRoot), ['copy-on-write-off'], 'and nothing else is left behind');
});

test('a repo with its own worktreeRoot gets its ticket worktrees there and finds them again after a rename; state, running.json and other repos stay under the top-level root', async () => {
  const mine = issue(1);
  const theirs = issue(2, { labels: ['work'] });
  const t = setup([mine, theirs], { maxLeads: 3 });
  const own = path.join(t.root, 'work-repos');
  t.config.repos.work = { path: t.repo, base: 'main', worktreeRoot: own };
  await t.run('--once');
  const dir = path.join(own, 'job-ale-2-job-number-2');
  const cwd = (n: string) =>
    t
      .leads()
      .filter((l) => l.input.startsWith(`Issue ${n}:`))
      .map((l) => l.cwd);
  assert.deepEqual(cwd('ALE-2'), [realpathSync(dir)]);
  assert.equal(git(dir, 'branch', '--show-current'), 'job/ale-2-job-number-2');
  assert.ok(!existsSync(t.dirOf(2)), 'nothing for ALE-2 under the top-level root');
  assert.deepEqual(
    cwd('ALE-1'),
    [realpathSync(t.dirOf(1))],
    'a repo with no worktreeRoot of its own keeps the top-level one',
  );
  assert.equal(
    readStateOf(t.config, 2).dir,
    dir,
    "the state file stays under the top-level root and names the repo's folder",
  );
  assert.deepEqual(
    readdirSync(own),
    ['.seeds', 'job-ale-2-job-number-2'],
    'the seed it copies from sits beside it, on the same disk',
  );
  theirs.title = 'Renamed';
  theirs.comments.push({ id: 'h1', body: 'Go on.', createdAt: later(), user: { name: ALEX } });
  t.setLive('ALE-2');
  t.tag('ALE-2');
  writeFileSync(path.join(t.root, 'paths.json'), JSON.stringify({ 'ALE-2': dir }));
  await t.run('--once');
  const running = JSON.parse(readFileSync(path.join(t.config.worktreeRoot, 'running.json'), 'utf8')) as {
    key: string;
    worktree: string;
  }[];
  assert.deepEqual(
    running.map((r) => [r.key, r.worktree]),
    [['ALE-2', dir]],
    'running.json stays under the top-level root and lists the live lead in its own folder',
  );
  t.setLive();
  await t.run('--once');
  assert.deepEqual(cwd('ALE-2'), [realpathSync(dir), realpathSync(dir)]);
  assert.deepEqual(readdirSync(own), ['.seeds', 'job-ale-2-job-number-2']);
});
