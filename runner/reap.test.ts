import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { until } from '../tests/until.mjs';
import { git, issue, sessionLog, setup, TOOL_CALL } from '../tests/fake-runner.ts';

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
    assert.deepEqual(t.errorLines(), [
      'ALE-7: could not confirm the ticket is closed, so what its lead left stays Error: Linear 200: [{"message":"Entity not found"}]',
    ]);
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
    assert.deepEqual(t.errorLines(), [
      'ALE-90: could not confirm the ticket is closed, so what its lead left stays Error: Linear 200: [{"message":"Entity not found"}]',
    ]);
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
    ];
    rmSync(path.join(deleted[4]!, 'work.txt'));
    git(t.repo, 'worktree', 'add', '-q', '--detach', deleted[1]!, 'origin/main');
    git(deleted[0]!, 'worktree', 'add', '-q', '--detach', deleted[2]!, 'origin/main');
    mkdirSync(deleted[3]!);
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
      'Done ALE-9: its clean checkout, its sub-lead checkout and its reviewer worktree in /tmp; Canceled ALE-16: a plain /tmp folder; and a delete cut short, whose missing files git reads as uncommitted changes',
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
    assert.deepEqual(t.errorLines(), [
      'ALE-90: could not confirm the ticket is closed, so what its lead left stays Error: Linear 200: [{"message":"Entity not found"}]',
    ]);
  },
);

test("a full pass ends a closed ticket's session, starts the lead that waited for its slot, and only then asks Linear about the folders closed tickets left", async () => {
  const closed = Array.from({ length: 116 }, (_, k) => issue(1000 + k, { state: 'Done' }));
  const t = setup([issue(1, { state: 'Done' }), issue(2), ...closed], { maxLeads: 1 });
  t.setLive('ALE-1');
  t.tag('ALE-1');
  const folders = closed.map((c) => path.join(t.config.worktreeRoot, `job-${c.identifier.toLowerCase()}-old`));
  for (const dir of folders) mkdirSync(dir, { recursive: true });
  const starts = () => t.tmux().filter((a) => a[0] === 'new-session' && a.includes('ALE-2')).length;
  const asked = { beforeTheStart: 0, afterIt: 0 };
  t.onLinearCall.push((op, { key }) => {
    if (op === 'IssueByKey' && closed.some((c) => c.identifier === key))
      asked[starts() ? 'afterIt' : 'beforeTheStart']++;
  });
  await t.run('--once');
  const tmux = t.tmux().map((a) => a.slice(0, 4).join(' '));
  assert.ok(
    tmux.includes('kill-session -t =ALE-1') &&
      tmux.indexOf('kill-session -t =ALE-1') < tmux.indexOf('new-session -d -s ALE-2'),
    `the closed ticket gives up the only slot before the start: ${tmux.join(', ')}`,
  );
  assert.deepEqual(
    t.leads().map((l) => /Issue (ALE-\d+)/.exec(l.input)![1]),
    ['ALE-2'],
  );
  assert.deepEqual(
    asked,
    { beforeTheStart: 0, afterIt: 116 },
    'Linear hears about each folder once, after the lead started',
  );
  assert.deepEqual(folders.filter(existsSync), [], 'and the same pass still deletes them');
});

test(
  "a closed ticket's reviewer still running in its checkout is stopped before the starts, so it holds no slot a waiting ticket needs",
  { skip: !hasLsof && 'needs lsof' },
  async (ctx) => {
    const tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'job-runner-reap-')));
    const agent = path.join(tmp, 'agent');
    const tmpdir = process.env.TMPDIR;
    Object.assign(process.env, { TMPDIR: tmp, PI_CODING_AGENT_DIR: agent });
    ctx.after(() => {
      process.env.TMPDIR = tmpdir;
      delete process.env.PI_CODING_AGENT_DIR;
    });
    const t = setup([issue(1, { state: 'Done' }), issue(2)], { maxLeads: 1 });
    const done = path.join(t.config.worktreeRoot, 'job-ale-1-done');
    mkdirSync(done, { recursive: true });
    const pids: number[] = [];
    ctx.after(() => {
      for (const pid of pids) kill(pid);
    });
    const reviewer = await orphan(pids, done, 'sleep 340');
    mkdirSync(path.join(tmp, 'job-runner-reviews'));
    writeFileSync(
      path.join(tmp, 'job-runner-reviews', 'left.json'),
      JSON.stringify({ sessionId: 'left', pid: reviewer, cwd: done }),
    );
    sessionLog(agent, done, '2026-12-18T00-00-00-000Z_left', 0, TOOL_CALL);
    t.faults.push('IssueByKey');
    t.printed.expectErrors = true;
    await t.run('--once');
    assert.ok(
      t.printed.logs.includes('Not starting ALE-2 yet: all 1 lead slots are busy (1 reviewer)'),
      'while Linear cannot confirm the close, the reviewer stays and holds the slot',
    );
    assert.ok(alive(reviewer));
    await t.run('--once');
    assert.deepEqual(
      t.leads().map((l) => /Issue (ALE-\d)/.exec(l.input)![1]),
      ['ALE-2'],
      'the pass that confirms the close stops the reviewer and starts the waiting lead',
    );
  },
);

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
