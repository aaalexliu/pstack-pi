import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { until } from '../tests/until.mjs';
import { clock, git, issue, setup } from '../tests/fake-runner.ts';

const hasLsof = spawnSync('sh', ['-c', 'command -v lsof']).status === 0;
const orphan = (pids: number[], cwd: string, command: string) =>
  new Promise<number>((resolve) => {
    const child = spawn('sh', ['-c', `${command} >/dev/null 2>&1 </dev/null & echo $!`], {
      cwd,
      detached: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let out = '';
    child.stdout.on('data', (chunk) => {
      out += chunk;
    });
    child.on('close', () => {
      pids.push(Number(out));
      resolve(Number(out));
    });
  });
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const kill = (pid: number) => {
  try {
    return process.kill(pid, 'SIGKILL');
  } catch {
    return false;
  }
};

test('the runner kills only a session it tagged whose ticket Linear confirms is closed, never a taken-over one', async () => {
  const many = Array.from({ length: 101 }, (_, k) => issue(k + 1, { state: 'In Progress' }));
  const t = setup([...many, issue(102, { state: 'In Progress', delegate: 'Someone else' })], { maxLeads: 0 });
  for (const [k, state] of [
    [0, 'Done'],
    [1, 'Done'],
    [3, 'Canceled'],
    [4, 'Done'],
    [5, 'Done'],
    [6, 'Done'],
    [7, 'Done'],
  ] as const)
    many[k]!.state = state;
  many[2]!.delegate = null;
  mkdirSync(path.join(t.dirOf(8), '.runner'), { recursive: true });
  writeFileSync(path.join(t.dirOf(8), '.runner', 'held'), '');
  mkdirSync(path.join(t.dirOf(9), '.runner'), { recursive: true });
  writeFileSync(path.join(t.dirOf(9), '.runner', 'takeover'), '');
  many[8]!.state = 'Done';
  t.faults.push('IssueByKey');
  t.setLive(
    'ALE-1',
    'ALE-2',
    'ALE-3',
    'ALE-4',
    'ALE-5',
    'ALE-6',
    'ALE-7',
    'ALE-8',
    'ALE-9',
    'ALE-101',
    'ALE-102',
    'ALE-200',
    'other',
  );
  t.tag('ALE-1', 'ALE-2', 'ALE-3', 'ALE-4', 'ALE-6', 'ALE-8', 'ALE-9', 'ALE-101', 'ALE-200');
  mkdirSync(t.dirOf(101), { recursive: true });
  t.printed.expectErrors = true;
  const live = () => (JSON.parse(readFileSync(path.join(t.root, 'live.json'), 'utf8')) as string[]).sort();
  await t.run('--once');
  assert.deepEqual(t.errorLines(), [
    'ALE-1: could not confirm the ticket is closed, so its session stays Error: injected IssueByKey failure',
    'ALE-6: could not confirm the ticket is closed, so its session stays Error: Linear has no ticket ALE-6',
    'ALE-200: could not confirm the ticket is closed, so its session stays Error: Linear 200: [{"message":"Entity not found"}]',
  ]);
  assert.deepEqual(
    live(),
    ['ALE-1', 'ALE-101', 'ALE-102', 'ALE-200', 'ALE-5', 'ALE-6', 'ALE-7', 'ALE-8', 'ALE-9', 'other'],
    'Done ALE-2, undelegated ALE-3 and Canceled ALE-4 die; ALE-1 hit a Linear error; Done ALE-5 and ALE-7 are untagged; Linear has no ALE-6; a person holds ALE-8 and is taking over ALE-9; open, foreign and unknown sessions stay',
  );
  await t.run('--once');
  assert.ok(!live().includes('ALE-1'));
});

test(
  'a pass stops what leads left running in the checkouts of tickets Linear confirms closed, and nothing else',
  { skip: !hasLsof && 'needs lsof' },
  async (ctx) => {
    const t = setup([
      issue(1),
      issue(9, { state: 'Done' }),
      issue(8, { state: 'Done' }),
      issue(5, { state: 'Backlog' }),
    ]);
    const done = path.join(t.config.worktreeRoot, 'job-ale-9-done'),
      sub = `${done}-ALE-10`,
      held = path.join(t.config.worktreeRoot, 'job-ale-8-held');
    const backlog = path.join(t.config.worktreeRoot, 'job-ale-5-backlog'),
      unknown = path.join(t.config.worktreeRoot, 'job-ale-7-unknown');
    for (const dir of [done, sub, path.join(held, '.runner'), backlog, unknown, t.dirOf(1)])
      mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(held, '.runner', 'takeover'), '');
    writeFileSync(path.join(done, 'server.log'), '');
    const pids: number[] = [];
    ctx.after(() => {
      for (const pid of pids) kill(pid);
    });
    const stopped = [
      await orphan(pids, done, 'sleep 300'),
      await orphan(pids, sub, 'sleep 301'),
      await orphan(pids, os.tmpdir(), `tail -f ${realpathSync(done)}/server.log`),
    ];
    const kept = [
      await orphan(pids, t.dirOf(1), 'sleep 303'),
      await orphan(pids, held, 'sleep 304'),
      await orphan(pids, done, `bash -c 'exec -a tmux sleep 305'`),
      await orphan(pids, os.tmpdir(), 'sleep 306'),
      await orphan(pids, backlog, 'sleep 308'),
      await orphan(pids, unknown, 'sleep 309'),
    ];
    if (process.platform === 'darwin') {
      await orphan(
        pids,
        os.tmpdir(),
        `DIR_KEPT_OUT_OF_ARGV=${done} script -q /dev/null sh -c 'cd "$DIR_KEPT_OUT_OF_ARGV" && sleep 307'`,
      );
      await until(() => spawnSync('pgrep', ['-x', '-f', 'sleep 307']).stdout.length > 0);
      const personsShell = Number(spawnSync('pgrep', ['-x', '-f', 'sleep 307'], { encoding: 'utf8' }).stdout.trim());
      pids.push(personsShell);
      kept.push(personsShell);
    }
    assert.deepEqual(
      [...stopped, ...kept].filter((pid) => !alive(pid)),
      [],
      'every process started',
    );
    t.printed.expectErrors = true;
    await t.run('--once');
    await until(() => !stopped.some(alive));
    assert.deepEqual(
      stopped.filter(alive),
      [],
      'Done ALE-9 and its sub-lead checkout lose theirs, found by cwd or by command line',
    );
    assert.deepEqual(
      kept.filter(alive),
      kept,
      'open ALE-1, Done ALE-8 under takeover, tmux, a process outside every checkout, one with a terminal, Backlog ALE-5 and ALE-7 that Linear cannot find stay',
    );
    assert.deepEqual(t.errorLines(), ['ALE-7: Linear lists no ticket by that key, so what its lead left stays']);
    assert.ok(
      t.printed.logs.some((l) =>
        l.startsWith(`Stopped ${stopped[0]}, left in ${realpathSync(done)} after its ticket closed: sleep 300`),
      ),
      'each stop is logged',
    );
  },
);

test(
  'a pass stops what leads left in /tmp folders named for a closed ticket, and spares an open ticket, a live lead and an open sub-issue',
  { skip: !hasLsof && 'needs lsof' },
  async (ctx) => {
    const t = setup([
      issue(1, { state: 'In Progress' }),
      issue(9, { state: 'Done' }),
      issue(11, { state: 'Canceled' }),
      issue(8, { state: 'Done' }),
      issue(12, { parent: 'id-1', delegate: null, state: 'In Progress' }),
      issue(13, { parent: 'id-1', delegate: null, state: 'Done' }),
    ]);
    const tmp = process.env.JOB_RUNNER_SCRATCH!,
      at = (name: string) => path.join(tmp, name);
    for (const name of [
      'ale-9-rr2',
      'ale11-review',
      'ale-1-dev',
      'ale-8-proof',
      'ale-12-proof',
      'ale-13',
      'ale-90',
      'other-9',
    ])
      mkdirSync(at(name), { recursive: true });
    writeFileSync(at('ale11-review/server.log'), '');
    mkdirSync(path.join(t.dirOf(8), '.runner'), { recursive: true });
    writeFileSync(path.join(t.dirOf(8), '.runner', 'takeover'), '');
    t.setLive('ALE-1', 'ALE-8');
    t.tag('ALE-1', 'ALE-8');
    const pids: number[] = [];
    ctx.after(() => {
      for (const pid of pids) kill(pid);
    });
    const stopped = [
      await orphan(pids, at('ale-9-rr2'), 'sleep 310'),
      await orphan(pids, os.homedir(), `tail -f ${at('ale11-review')}/server.log`),
      await orphan(pids, at('ale-13'), 'sleep 311'),
    ];
    const kept = [
      await orphan(pids, at('ale-1-dev'), 'sleep 312'),
      await orphan(pids, at('ale-8-proof'), 'sleep 313'),
      await orphan(pids, at('ale-12-proof'), 'sleep 314'),
      await orphan(pids, at('ale-90'), 'sleep 315'),
      await orphan(pids, at('other-9'), 'sleep 316'),
      await orphan(pids, at('ale-9-rr2'), `bash -c 'exec -a tmux sleep 317'`),
    ];
    assert.deepEqual(
      [...stopped, ...kept].filter((pid) => !alive(pid)),
      [],
      'every process started',
    );
    t.printed.expectErrors = true;
    await t.run('--once');
    await until(() => !stopped.some(alive));
    assert.deepEqual(
      stopped.filter(alive),
      [],
      'Done ALE-9 by cwd, Canceled ALE-11 by a command line naming the folder, and Done sub-issue ALE-13 lose theirs',
    );
    assert.deepEqual(
      kept.filter(alive),
      kept,
      'open ALE-1, ALE-8 with a live lead, open sub-issue ALE-12 of open ALE-1, ALE-90 that Linear cannot find, a folder named for no ticket, and tmux stay',
    );
    assert.deepEqual(t.errorLines(), ['ALE-90: Linear lists no ticket by that key, so what its lead left stays']);
    assert.ok(
      t.printed.logs.some((l) =>
        l.startsWith(
          `Stopped ${stopped[0]}, left in ${realpathSync(at('ale-9-rr2'))} after its ticket closed: sleep 310`,
        ),
      ),
      'each stop is logged',
    );
  },
);

test(
  'a pass stops what leads left in a checkout or /tmp folder someone already deleted, once its ticket is closed',
  { skip: !hasLsof && 'needs lsof' },
  async (ctx) => {
    const t = setup([issue(1, { state: 'In Progress' }), issue(9, { state: 'Done' })]);
    const tmp = process.env.JOB_RUNNER_SCRATCH!,
      at = (name: string) => path.join(tmp, name);
    const checkout = path.join(t.config.worktreeRoot, 'job-ale-9-done'),
      dirs = [checkout, at('ale9-wt'), at('ale-1-dev')];
    for (const dir of dirs) mkdirSync(dir, { recursive: true });
    const pids: number[] = [];
    ctx.after(() => {
      for (const pid of pids) kill(pid);
    });
    const stopped = [await orphan(pids, checkout, 'sleep 320'), await orphan(pids, at('ale9-wt'), 'sleep 321')],
      kept = [await orphan(pids, at('ale-1-dev'), 'sleep 322')];
    for (const dir of dirs) rmSync(dir, { recursive: true });
    assert.deepEqual(
      [...stopped, ...kept].filter((pid) => !alive(pid)),
      [],
      'every process started',
    );
    await t.run('--once');
    await until(() => !stopped.some(alive));
    assert.deepEqual(
      stopped.filter(alive),
      [],
      'Done ALE-9 loses what runs in its deleted checkout and its deleted /tmp folder',
    );
    assert.deepEqual(kept.filter(alive), kept, 'open ALE-1 keeps what runs in its deleted /tmp folder');
    assert.ok(
      t.printed.logs.some((l) =>
        l.startsWith(
          `Stopped ${stopped[1]}, left in ${path.join(realpathSync(tmp), 'ale9-wt')} after its ticket closed: sleep 321`,
        ),
      ),
      'each stop is logged',
    );
  },
);

test(
  'a pass deletes the checkouts and /tmp folders of tickets Linear confirms closed, unless they hold work or a process uses them',
  { skip: !hasLsof && 'needs lsof' },
  async (ctx) => {
    const t = setup([
      issue(1, { state: 'In Progress' }),
      ...[8, 9, 11, 12, 13, 14, 15, 16, 17, 18, 19].map((n) => issue(n, { state: n === 16 ? 'Canceled' : 'Done' })),
      issue(20, { state: 'In Progress', delegate: null }),
      issue(21, { state: 'Done', archived: true }),
      issue(22, { state: 'Canceled' }),
      issue(23, { parent: 'id-22', delegate: null, state: 'In Progress' }),
    ]);
    const tmp = process.env.JOB_RUNNER_SCRATCH!,
      wt = (name: string) => path.join(t.config.worktreeRoot, name),
      at = (name: string) => path.join(tmp, name);
    const commit = (dir: string, file: string) => {
      writeFileSync(path.join(dir, file), 'x\n');
      git(dir, 'add', '-A');
      git(dir, '-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-q', '-m', file);
    };
    const clone = (dir: string) => {
      execFileSync('git', ['clone', '-q', path.join(t.root, 'origin.git'), dir], { stdio: 'ignore' });
      return dir;
    };
    const deleted = [
      clone(wt('job-ale-9-clean')),
      wt('job-ale-9-clean-ALE-10'),
      at('ale-9-rr2'),
      at('ale16-proof'),
      clone(wt('job-ale-9-cut-short.deleting')),
      at('ale-21-archived'),
      at('ale-23-open-child'),
    ];
    rmSync(path.join(deleted[4]!, 'work.txt'));
    git(t.repo, 'worktree', 'add', '-q', '--detach', deleted[1]!, 'origin/main');
    git(deleted[0]!, 'worktree', 'add', '-q', '--detach', deleted[2]!, 'origin/main');
    for (const dir of [deleted[3]!, deleted[5]!, deleted[6]!]) mkdirSync(dir);
    writeFileSync(path.join(deleted[3]!, 'proof.log'), 'ok\n');
    const kept: Record<string, string> = {
      [clone(wt('job-ale-11-dirty'))]: 'uncommitted changes in',
      [clone(wt('job-ale-12-unpushed'))]: 'commits no remote has in',
      [clone(wt('job-ale-13-stash'))]: 'a stash in',
      [wt('job-ale-14-nested')]: 'commits no remote has in',
      [clone(wt('job-ale-15-busy'))]: 'process',
      [at('ale-17-broken')]: 'could not check or delete it: fatal: ',
      [at('ale-19-locked')]: 'could not check or delete it: ',
      [at('ale-18-rr')]: 'commits no remote has in',
      [clone(wt('job-ale-18-shared'))]: `the linked worktree ${realpathSync(tmp)}/ale-18-rr needs`,
    };
    git(wt('job-ale-18-shared'), 'worktree', 'add', '-q', '--detach', at('ale-18-rr'), 'origin/main');
    commit(at('ale-18-rr'), 'review.txt');
    mkdirSync(at('ale-19-locked'));
    chmodSync(at('ale-19-locked'), 0);
    ctx.after(() => chmodSync(at('ale-19-locked'), 0o755));
    mkdirSync(at('ale-17-broken'));
    writeFileSync(path.join(at('ale-17-broken'), '.git'), `gitdir: ${wt('job-ale-17-deleted')}/.git/worktrees/rr\n`);
    writeFileSync(path.join(wt('job-ale-11-dirty'), 'work.txt'), 'edited\n');
    commit(wt('job-ale-12-unpushed'), 'local.txt');
    writeFileSync(path.join(wt('job-ale-13-stash'), 'work.txt'), 'stashed\n');
    git(wt('job-ale-13-stash'), '-c', 'user.name=t', '-c', 'user.email=t@e', 'stash', '-q');
    commit(clone(path.join(wt('job-ale-14-nested'), 'deps', 'tart')), 'local.txt');
    const untouched = [
      clone(wt('job-ale-1-open')),
      clone(wt('job-ale-8-held')),
      clone(at('ale-90-unknown')),
      clone(at('ale-20-mine')),
    ];
    mkdirSync(path.join(untouched[1]!, '.runner'));
    writeFileSync(path.join(untouched[1]!, '.runner', 'takeover'), '');
    const pids: number[] = [];
    ctx.after(() => {
      for (const pid of pids) kill(pid);
    });
    const stopped = await orphan(pids, deleted[0]!, 'sleep 330'),
      user = await orphan(pids, wt('job-ale-15-busy'), `bash -c 'exec -a tmux sleep 331'`);
    t.printed.expectErrors = true;
    await t.run('--once');
    assert.ok(
      !alive(stopped) && alive(user),
      'a leftover dies first; tmux, which every session shares, is never killed',
    );
    assert.deepEqual(
      deleted.filter(existsSync),
      [],
      'Done ALE-9: its clean checkout, its sub-lead checkout and its reviewer worktree in /tmp; Canceled ALE-16: a plain /tmp folder; a delete cut short, whose missing files git reads as uncommitted changes; Done ALE-21 that Linear archived; and open ALE-23, a sub-issue of Canceled ALE-22',
    );
    const keyOf = (dir: string) => `ALE-${/ale-?(\d+)/.exec(path.basename(dir))![1]}`;
    assert.deepEqual(
      t.printed.logs.filter((l) => l.startsWith('Deleted ')).sort(),
      deleted.map((d) => `Deleted ${d} of closed ${keyOf(d)}`).sort(),
      'one line per folder',
    );
    assert.doesNotMatch(git(t.repo, 'worktree', 'list'), /ALE-10/, 'the repo forgets the deleted worktree');
    for (const [dir, why] of Object.entries(kept)) {
      assert.ok(existsSync(dir), `${dir} stays`);
      assert.ok(
        t.printed.logs.some((l) => l.startsWith(`Kept ${dir} of closed ${keyOf(dir)}: ${why}`)),
        `${dir} is logged as kept: ${why}`,
      );
    }
    assert.ok(
      t.printed.logs.includes(
        `Kept ${wt('job-ale-14-nested')} of closed ALE-14: commits no remote has in ${path.join(wt('job-ale-14-nested'), 'deps', 'tart')}`,
      ),
      'a nested repo is named',
    );
    assert.deepEqual(
      untouched.filter((d) => !existsSync(d)),
      [],
      'open ALE-1, open ALE-20 that nobody delegated to the runner, Done ALE-8 under takeover and ALE-90 that Linear cannot find stay',
    );
    assert.deepEqual(
      t.printed.logs.filter((l) => /^Kept .*(ale-1-open|ale-8-held|ale-90|ale-20)/.test(l)),
      [],
      'and are not logged as kept',
    );
    assert.deepEqual(t.errorLines(), ['ALE-90: Linear lists no ticket by that key, so what its lead left stays']);
  },
);

test('a pass asks Linear once about the 65 folders of 48 closed tickets and 2 tickets Linear does not have, as alex-m1 held on 2026-12-25, and keeps every one that holds work', async (ctx) => {
  const closed = Array.from({ length: 48 }, (_, k) => k + 10);
  const t = setup(closed.map((n) => issue(n, { state: 'Done' })));
  const wt = (name: string) => path.join(t.config.worktreeRoot, name);
  const holdingWork = [
    ...closed.map((n) => wt(`job-ale-${n}-lead`)),
    ...closed.slice(0, 17).map((n) => wt(`job-ale-${n}-lead-ALE-${n + 100}`)),
  ];
  for (const dir of holdingWork) {
    mkdirSync(dir, { recursive: true });
    git(dir, 'init', '-q');
    writeFileSync(path.join(dir, 'work.txt'), 'unsaved\n');
  }
  const unknown = [wt('job-ale-9001-unknown'), wt('job-ale-989662-unknown')];
  for (const dir of unknown) mkdirSync(dir, { recursive: true });
  t.linear.delayMs = 100;
  t.printed.expectErrors = true;
  const began = clock.ms;
  await t.run('--once');
  const waited = clock.ms - began;
  assert.deepEqual(
    [...holdingWork, ...unknown].filter((dir) => !existsSync(dir)),
    [],
    'every folder stays',
  );
  assert.deepEqual(
    t.printed.logs.filter((l) => l.startsWith('Kept ')).sort(),
    holdingWork
      .map((dir) => `Kept ${dir} of closed ALE-${/ale-(\d+)/.exec(dir)![1]}: uncommitted changes in ${dir}`)
      .sort(),
    'one line per folder of a closed ticket',
  );
  assert.deepEqual(
    t.printed.errors.map((e) => e.split(':')[0]),
    ['ALE-9001', 'ALE-989662'],
    'and one per ticket Linear does not have',
  );
  assert.deepEqual(t.ops, ['Issues', 'IssuesByKey'], 'after one request for all 50 tickets');
  const requests = [...new Set(t.ops)].map((op) => `${t.ops.filter((sent) => sent === op).length} ${op}`);
  ctx.diagnostic(
    `Linear requests in the pass: ${requests.join(', ')}. On the test's clock, where each takes ${t.linear.delayMs} ms, the pass waited ${(waited / 1000).toFixed(1)} s for Linear`,
  );
});

test(
  'a ticket reopened after the pass listed it closed keeps its folder and what runs in it, until it closes again',
  { skip: !hasLsof && 'needs lsof' },
  async (ctx) => {
    const t = setup([issue(9, { state: 'Done' }), issue(11, { state: 'Done' })]);
    const running = path.join(t.config.worktreeRoot, 'job-ale-9-running'),
      empty = path.join(process.env.JOB_RUNNER_SCRATCH!, 'ale-11-empty');
    for (const dir of [running, empty]) mkdirSync(dir, { recursive: true });
    const pids: number[] = [];
    ctx.after(() => {
      for (const pid of pids) kill(pid);
    });
    const left = await orphan(pids, running, 'sleep 340');
    const move = (state: string) => {
      for (const key of ['ALE-9', 'ALE-11']) t.issue(key)!.state = state;
    };
    t.linear.onRequest = (op) => {
      if (op === 'IssueByKey') move('In Progress');
    };
    await t.run('--once');
    assert.ok(alive(left), 'the process of reopened ALE-9 runs on');
    assert.deepEqual([running, empty].filter(existsSync), [running, empty], 'and both folders stay');
    assert.deepEqual(
      t.printed.logs.filter((l) => /^(Stopped|Deleted) /.test(l)),
      [],
    );
    t.linear.onRequest = () => {};
    move('Done');
    await t.run('--once');
    await until(() => !alive(left));
    assert.deepEqual([running, empty].filter(existsSync), [], 'closed again, both lose the process and the folders');
  },
);

test('a pass that Linear fails stops and deletes nothing, and a later pass that Linear answers does', async () => {
  const t = setup([issue(9, { state: 'Done' })]);
  const empty = path.join(process.env.JOB_RUNNER_SCRATCH!, 'ale-9-empty');
  mkdirSync(empty, { recursive: true });
  t.printed.expectErrors = true;
  t.faults.push('IssuesByKey');
  await t.run('--once');
  assert.ok(existsSync(empty), 'the list of closed tickets failed, so the folder stays');
  t.faults.push('IssueByKey');
  await t.run('--once');
  assert.ok(existsSync(empty), 'the check right before the delete failed, so the folder stays');
  assert.deepEqual(t.errorLines(), [
    'Could not confirm which tickets are closed, so what their leads left stays Error: injected IssuesByKey failure',
    'ALE-9: could not confirm the ticket is closed, so what its lead left stays Error: injected IssueByKey failure',
  ]);
  await t.run('--once');
  assert.ok(!existsSync(empty));
});

test('a closed ticket that Linear lists under another key keeps its folder', async () => {
  const t = setup([issue(7, { identifier: 'OTH-3', team: 'OTH', movedFrom: 'ALE-7', state: 'Done' })]);
  const empty = path.join(process.env.JOB_RUNNER_SCRATCH!, 'ale-7-empty');
  mkdirSync(empty, { recursive: true });
  t.printed.expectErrors = true;
  await t.run('--once');
  assert.ok(existsSync(empty));
  assert.deepEqual(t.errorLines(), ['ALE-7: Linear lists no ticket by that key, so what its lead left stays']);
});

test('a pass asks Linear about 251 closed tickets in two requests, 250 at most in each, and deletes every empty folder', async () => {
  const closed = Array.from({ length: 251 }, (_, k) => k + 10);
  const t = setup(closed.map((n) => issue(n, { state: 'Done' })));
  const empty = closed.map((n) => path.join(process.env.JOB_RUNNER_SCRATCH!, `ale-${n}`));
  for (const dir of empty) mkdirSync(dir, { recursive: true });
  await t.run('--once');
  assert.deepEqual(empty.filter(existsSync), []);
  assert.equal(t.ops.filter((op) => op === 'IssuesByKey').length, 2);
});

test('a lead the runner starts carries its tag, so it can be reaped later', async () => {
  const t = setup([issue(1)]);
  await t.run('--once');
  const tags = JSON.parse(readFileSync(path.join(t.root, 'tags.json'), 'utf8')) as Record<string, string>;
  assert.equal(tags['ALE-1'], 'ALE-1');
});

test('a session the runner cannot tag is stopped, not left running outside the kill rule', async () => {
  const t = setup([issue(1)]);
  writeFileSync(path.join(t.root, 'tags.json.fail'), '');
  writeFileSync(path.join(t.root, 'live-on-start'), '');
  await t.run('--once');
  assert.deepEqual(JSON.parse(readFileSync(path.join(t.root, 'live.json'), 'utf8')), []);
});
