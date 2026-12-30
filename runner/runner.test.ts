import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { until } from '../tests/until.mjs';
import { commands, deploy, nextMove, readState, renderStatus } from './runner.ts';
import { loadConfig, type Config } from './config.ts';
import type { Ticket } from './linear.ts';
import { stateFiles } from './state-files.ts';
import { timers } from './timers.ts';
import {
  ALEX,
  clock,
  type FakeComment,
  type FakeIssue,
  git,
  IDLE,
  issue,
  later,
  type Lead,
  readStateOf,
  RUNNER,
  sessionLog,
  setup,
  stateOf,
  TOOL_CALL,
} from '../tests/fake-runner.ts';

const patchState = (config: Config, n: number, patch: Record<string, unknown>) =>
  stateFiles['.state/KEY.json'].write(JSON.stringify({ ...readStateOf(config, n), ...patch }), config, `ALE-${n}`);

test('a delegated ticket starts one lead in tmux with the session, the subagent_done extension without auto-exit, the Linear token and a clean environment', async () => {
  const job = issue(1);
  const t = setup([job]);
  await t.run('--once');
  const [lead] = t.leads() as [Lead];
  const dir = t.dirOf(1);
  assert.equal(job.state, 'In Progress');
  assert.equal(lead.session, readFileSync(path.join(dir, '.runner', 'session-id'), 'utf8'));
  assert.equal(lead.cwd, realpathSync(dir));
  assert.equal(lead.autoExit, undefined, 'the lead decides when to exit');
  assert.ok(lead.extension.endsWith('subagent-done.ts') && existsSync(lead.extension));
  assert.equal(lead.token, 'test-token');
  assert.deepEqual(
    lead.piVars,
    ['PI_AUTH_PROFILE', 'PI_SUBAGENT_ID'],
    'outer PI_*, PSTACK_* and CMUX_* are gone, digits included',
  );
  assert.ok(
    !readFileSync(path.join(dir, '.runner', 'lead.sh'), 'utf8').includes('test-token'),
    'the token never lands on disk',
  );
  assert.match(
    lead.input,
    /^Issue ALE-1: Job number 1[\s\S]*Linear issue id: id-1\.[\s\S]*Events since your last start:\n- 2026-01-01T00:00:00Z The ticket was filed.\n- 2026-01-01T00:00:01Z ALE-1: Alex Example delegated it to runner test\n\nOther leads running now [^\n]*\n- none$/,
  );
  assert.deepEqual(
    t
      .tmux()
      .find((a) => a[0] === 'new-session')!
      .slice(0, 4),
    ['new-session', '-d', '-s', 'ALE-1'],
  );
  const status = job.comments.filter((c) => c.body.startsWith('**Runner:**'));
  assert.equal(status.length, 1);
  assert.match(status[0]!.body, /^\*\*Runner:\*\* Lead running/);
  assert.ok(
    Date.parse(readStateOf(t.config, 1).seen) > Date.parse('2026-01-02'),
    'the one state file records the start',
  );
});

test('a ticket filed already delegated starts its lead: Linear history has no delegation entry for it', async () => {
  const t = setup([issue(1, { history: [] })]);
  await t.run('--once');
  await t.run('--once');
  assert.equal(t.leads().length, 1, 'its creation is the one event, so it starts once');
  assert.match(t.leads()[0]!.input, /Events since your last start:\n- 2026-01-01T00:00:00Z The ticket was filed\.\n\n/);
  assert.match(
    t.asks()[0]?.body ?? '',
    /the lead stopped with nothing handed in/,
    'after that run, nothing new means an ask',
  );
});

test('NoSpin: a lead that exits with nothing new is not started again; the runner asks once instead, mentioning and assigning Alex', async () => {
  const job = issue(1);
  const t = setup([job]);
  await t.run('--once');
  await t.run('--once');
  await t.run('--once');
  assert.equal(t.leads().length, 1);
  assert.equal(t.asks().length, 1, 'one wait, one ask');
  assert.match(
    t.asks()[0]!.body,
    /^\*\*Needs @alex:\*\* the lead stopped with nothing handed in\. /,
    'the ask opens with a mention of Alex',
  );
  assert.equal(job.assignee, ALEX);
  assert.equal(job.history.filter((h) => h.toAssignee || h.fromAssignee).length, 1, 'one assignee write');
});

test('a token command that fails before Pi starts, even one whose heredoc holds a lone `)`, gets an ask naming the step and quoting its stderr with secrets redacted, never its output; the next start clears it', async () => {
  const job = issue(1);
  const t = setup([job]);
  const ok = path.join(t.root, 'gh-ok');
  process.env.FAKE_GH_SECRET = `ghp_${'a1'.repeat(18)}`;
  process.env.FAKE_CLIENT_SECRET = '0123456789abcdef'.repeat(2);
  t.config.ghTokenCommand = `printf 'gh-%s' secret
test -f ${ok} && exit 0
cat <<EOF >&2
no oauth token found for github.com account aaalexliu
debug: $FAKE_GH_SECRET $FAKE_CLIENT_SECRET in session 4d13c704-8618-4c91-9987-b20e28fdcf6c )
EOF
exit 4; # the token helper`;
  t.printed.expectErrors = true;
  await t.run('--once');
  await t.run('--once');
  await t.run('--once');
  assert.equal(t.leads().length, 0, 'Pi never started');
  const failed = path.join(t.dirOf(1), '.runner', 'start-failed');
  const [ask] = t.asks() as [FakeComment];
  assert.equal(t.asks().length, 1);
  assert.equal(
    ask.body.split('\n\n')[0],
    `**Needs @alex:** lead.sh stopped before Pi started: the GH_TOKEN command \`${t.config.ghTokenCommand.replace(/\s*\n\s*/g, ' ')}\` exited 4. Its stderr is in ${failed}. The ticket is still open and delegated to the runner.`,
  );
  assert.equal(
    ask.body.split('\n\n')[1],
    '```text\nno oauth token found for github.com account aaalexliu\ndebug: ghp_[redacted] [redacted] in session 4d13c704-8618-4c91-9987-b20e28fdcf6c )\n```',
  );
  assert.ok(
    readFileSync(failed, 'utf8').includes('no oauth token found'),
    'the stderr stays readable after the pane is gone',
  );
  assert.ok(
    t.printed.errors.some(
      (e) => e.startsWith('ALE-1: lead.sh stopped before Pi started') && e.includes('no oauth token found'),
    ),
    'the runner log has it too',
  );
  for (const text of [ask.body, ...t.printed.errors, readFileSync(failed, 'utf8')]) {
    for (const secret of ['gh-secret', process.env.FAKE_GH_SECRET.slice(4), process.env.FAKE_CLIENT_SECRET])
      assert.ok(!text.includes(secret), 'no token shows');
  }
  assert.deepEqual(
    readdirSync(path.dirname(failed)).filter((f) => f.includes('stderr')),
    [],
    'the raw stderr is gone',
  );
  writeFileSync(ok, '');
  job.comments.push({ id: 'h1', body: 'Fixed gh, try again.', createdAt: later(), user: { name: ALEX } });
  await t.run('--once');
  assert.equal(t.leads().length, 1);
  assert.equal(t.leads()[0]!.ghToken, 'gh-secret');
  assert.ok(!existsSync(failed), 'a start clears the old failure');
  await t.run('--once');
  assert.match(
    t.asks().at(-1)!.body,
    /^\*\*Needs @alex:\*\* the lead stopped with nothing handed in\. /,
    'a lead that ran gets the usual ask',
  );
});

test('a launch moves a Todo ticket to In Progress and changes no assignee', async () => {
  const todo = issue(1, { assignee: ALEX });
  const started = issue(2, { assignee: ALEX, state: 'In Review' });
  const t = setup([todo, started]);
  await t.run('--once');
  assert.equal(t.leads().length, 2);
  assert.deepEqual(
    [todo.state, todo.assignee, started.state, started.assignee],
    ['In Progress', ALEX, 'In Review', ALEX],
  );
  const writes = todo.history
    .filter((h) => h.actor?.name === RUNNER)
    .map((h) => [h.toState?.name, h.fromAssignee?.name]);
  assert.deepEqual(writes, [['In Progress', undefined]], 'one write');
  assert.equal(started.history.filter((h) => h.actor?.name === RUNNER).length, 0);
});

test('a comment by Alex wakes the same lead session once', async () => {
  const job = issue(1);
  const t = setup([job]);
  await t.run('--once');
  await t.run('--once');
  assert.equal(t.asks().length, 1);
  job.comments.push({ id: 'h1', body: 'Go with A.', createdAt: later(), user: { name: ALEX } });
  await t.run('--once');
  await t.run('--once');
  const leads = t.leads();
  assert.equal(leads.length, 2, 'one wake, no spin after it');
  assert.equal(leads[1]!.session, leads[0]!.session);
  assert.match(leads[1]!.input, /- \S+ ALE-1: Alex Example commented: Go with A\./);
  assert.equal(t.asks().length, 2, 'after the woken lead stops, a new ask');
});

test("an open ask waits; the runner's own comments and assignee changes are no events, and his comment starts the lead", async () => {
  const job = issue(1);
  const t = setup([job]);
  await t.run('--once');
  job.assignee = ALEX;
  job.history.push({ createdAt: later(), actor: { name: RUNNER }, toAssignee: { name: ALEX } });
  job.comments.push({ id: 'r1', body: '**Needs Alex:** A or B?', createdAt: later(), user: { name: RUNNER } });
  await t.run('--once');
  await t.run('--once');
  assert.equal(t.leads().length, 1, 'waits for Alex');
  assert.equal(t.asks().length, 1, 'no second ask');
  job.comments.push({ id: 'h1', body: 'Go with A.', createdAt: later(), user: { name: ALEX } });
  await t.run('--once');
  assert.equal(t.leads().length, 2);
  assert.match(t.leads()[1]!.input, /- \S+ ALE-1: Alex Example commented: Go with A\./);
});

test('a busy ticket pages back to the last start: an event under 60 newer changes, over two pages of 25, still starts the lead', async () => {
  const job = issue(1);
  const t = setup([job]);
  await t.run('--once');
  job.comments.push({ id: 'h1', body: 'One more thing.', createdAt: later(), user: { name: ALEX } });
  const at = clock.ms + 1000;
  job.history.push(
    ...Array.from({ length: 60 }, (_, k) => ({ createdAt: new Date(at + k).toISOString(), actor: { name: RUNNER } })),
  );
  job.comments.push(
    ...Array.from({ length: 60 }, (_, k) => ({
      id: `r${k}`,
      body: 'progress',
      createdAt: new Date(at + k).toISOString(),
      user: { name: RUNNER },
    })),
  );
  await t.run('--once');
  assert.equal(t.leads().length, 2);
  assert.match(t.leads()[1]!.input, /Alex Example commented: One more thing\./);
  assert.ok(t.ops.includes('More'));
});

test('a label or title change by Alex starts the lead; the GitHub integration moving it to In Review does not', async () => {
  const job = issue(1);
  const t = setup([job]);
  await t.run('--once');
  await t.run('--once');
  assert.equal(t.asks().length, 1);
  const link = clock.pass(1);
  job.history.push(
    { createdAt: new Date(link).toISOString(), botActor: { name: 'Linear' }, attachment: { sourceType: 'github' } },
    { createdAt: new Date(link + 80).toISOString(), actor: { name: ALEX }, toState: { name: 'In Review' } },
  );
  job.state = 'In Review';
  job.comments.push({ id: 'h1', body: 'Go on.', createdAt: new Date(link + 100).toISOString(), user: { name: ALEX } });
  clock.pass(100);
  await t.run('--once');
  assert.doesNotMatch(t.leads()[1]!.input, /In Review/, "Linear credits the integration's move to the PR author");
  for (const change of [{ addedLabelIds: ['l1'] }, { toTitle: 'Better name' }]) {
    const before = t.leads().length;
    job.history.push({ createdAt: later(), actor: { name: ALEX }, ...change });
    await t.run('--once');
    assert.equal(t.leads().length, before + 1, JSON.stringify(change));
  }
  assert.match(t.leads().at(-1)!.input, /ALE-1: Alex Example retitled it "Better name"/);
});

test('Alex stays assigned while his ask is open; once he answers, the runner unassigns him while a lead runs, a GitHub-link assign too, and that is no event; with no live lead it changes no assignee', async () => {
  const job = issue(1);
  const t = setup([job]);
  await t.run('--once');
  t.setLive('ALE-1');
  const ask = path.join(t.root, 'ask.md');
  writeFileSync(ask, 'A or B?\n');
  await t.ticket(t.dirOf(1), 'ask', ask);
  await t.run('--once');
  assert.equal(job.assignee, ALEX, 'an open ask keeps him assigned, the lead live or not');
  job.comments.push({ id: 'h1', body: 'B.', createdAt: later(), user: { name: ALEX } });
  await t.run('--once');
  assert.equal(job.assignee, null, 'his answer: the runner unassigns him while the lead runs');
  const link = clock.ms + 1000;
  job.history.push(
    { createdAt: new Date(link).toISOString(), botActor: { name: 'Linear' }, attachment: { sourceType: 'github' } },
    { createdAt: new Date(link + 200).toISOString(), actor: { name: ALEX }, toAssignee: { name: ALEX } },
  );
  job.assignee = ALEX;
  await t.run('--once');
  assert.equal(job.assignee, null, "a live lead with no open ask: the link's assign is undone");
  assert.ok(
    !t.tmux().some((a) => a[0] === 'send-keys' && /assigned/.test(a.at(-1)!)),
    'and is no event the lead hears',
  );
  t.setLive();
  job.assignee = ALEX;
  await t.run('--once');
  assert.equal(job.assignee, ALEX, 'no live lead: the assignee stays');
});

test('an Alex label edit 1 s after an integration entry still counts', async () => {
  const job = issue(1);
  const t = setup([job]);
  await t.run('--once');
  await t.run('--once');
  const link = clock.pass(1);
  job.history.push(
    { createdAt: new Date(link).toISOString(), botActor: { name: 'Linear' }, attachment: { sourceType: 'github' } },
    { createdAt: new Date(link + 1000).toISOString(), actor: { name: ALEX }, addedLabelIds: ['l1'] },
  );
  await t.run('--once');
  assert.equal(t.leads().length, 2);
  assert.match(t.leads()[1]!.input, /ALE-1: Alex Example changed its labels/);
});

test("a live lead costs one per-ticket read for the runner's own touch, then none until something changes", async () => {
  const t = setup([issue(1)]);
  await t.run('--once');
  t.setLive('ALE-1');
  const srv = await t.serve();
  try {
    await srv.audit();
    t.ops.length = 0;
    await srv.audit();
    assert.deepEqual(t.ops, ['Issues']);
  } finally {
    await srv.close();
  }
});

test('a 429 waits Retry-After, logs it and tries again', async () => {
  const t = setup([issue(1)]);
  t.faults.push('RateLimit');
  await t.run('--once');
  await t.run('--once');
  assert.equal(t.leads().length, 1);
  assert.equal(t.printed.logs.filter((l) => l === 'Linear rate limit hit; waiting 0.01 s').length, 1);
});

test(
  'a Linear call that never answers is given up at the call limit, so ticket show fails and the next poll starts the lead',
  { timeout: 60_000 },
  async (c) => {
    const usual = timers.linearCall;
    timers.linearCall = 50 as typeof usual;
    c.after(() => (timers.linearCall = usual));
    const t = setup([issue(1)]);
    t.printed.expectErrors = true;
    t.faults.push('NoAnswer');
    await t.run('--once');
    assert.deepEqual(t.errorLines(), [
      'poll failed DOMException [TimeoutError]: The operation was aborted due to timeout',
    ]);
    assert.equal(t.leads().length, 0);
    await t.run('--once');
    assert.equal(t.leads().length, 1);
    t.faults.push('NoAnswer');
    await assert.rejects(t.ticket(t.dirOf(1), 'show'), { name: 'TimeoutError' });
  },
);

test('NoSpin across a crash: a Todo ticket whose move to In Progress fails is started once, not on every poll', async () => {
  const job = issue(1);
  const t = setup([job]);
  t.faults.push('State');
  t.printed.expectErrors = true;
  await t.run('--once');
  await t.run('--once');
  await t.run('--once');
  assert.deepEqual(t.errorLines(), ['ALE-1: failed; the next poll tries again Error: injected State failure']);
  assert.equal(t.leads().length, 1);
  assert.equal(t.asks().length, 1, 'the stopped lead gets one ask');
});

test('a team with no "In Progress" state starts no lead, so a Todo ticket cannot spin', async () => {
  const t = setup([issue(1)]);
  t.missingStates.add('In Progress');
  t.printed.expectErrors = true;
  await t.run('--once');
  await t.run('--once');
  assert.deepEqual(t.errorLines(), [
    'ALE-1: failed; the next poll tries again Error: Linear team ALE has no state named "In Progress"',
  ]);
  assert.equal(t.leads().length, 0);
});

test("integration comments do not wake the lead; another app's comment does", async () => {
  const job = issue(1);
  const t = setup([job]);
  await t.run('--once');
  job.comments.push({ id: 'b2', body: 'Linked a PR.', createdAt: later(), user: null, botActor: { name: 'GitHub' } });
  await t.run('--once');
  assert.equal(t.leads().length, 1);
  assert.equal(t.asks().length, 1);
  job.comments.push({ id: 'a1', body: 'Please also do B.', createdAt: later(), user: { name: 'alex-jxp' } });
  await t.run('--once');
  assert.equal(t.leads().length, 2);
});

test('a ticket the lead moved to Done is left alone; one Linear moved to In Review is still watched', async () => {
  for (const [state, asks] of [
    ['Done', 0],
    ['In Review', 1],
  ] as const) {
    const job = issue(1);
    const t = setup([job]);
    await t.run('--once');
    job.state = state;
    await t.run('--once');
    assert.equal(t.leads().length, 1);
    assert.equal(t.asks().length, asks, state);
  }
});

const moveAsRunner = (job: FakeIssue, state: string) => {
  job.state = state;
  job.history.push({ createdAt: later(), actor: { name: RUNNER }, toState: { name: state } });
};

for (const closed of ['Done', 'Canceled'])
  test(`a ticket with an unanswered ask that the runner's own user moves to ${closed} and back to Todo starts its lead, and an ask after that holds it again`, async () => {
    const job = issue(1);
    const t = setup([job]);
    await t.run('--once');
    await t.run('--once');
    assert.equal(t.asks().length, 1, 'the ask nobody answers');
    moveAsRunner(job, closed);
    await t.run('--once');
    moveAsRunner(job, 'Todo');
    await t.run('--once');
    assert.equal(t.leads().length, 2, 'the reopened ticket starts');
    assert.equal(job.state, 'In Progress');
    t.setLive('ALE-1');
    await t.run('--once');
    assert.equal(job.assignee, null, 'the old ask no longer keeps Alex assigned');
    t.setLive();
    job.comments.push({ id: 'r1', body: '**Needs @alex:** A or B?', createdAt: later(), user: { name: RUNNER } });
    await t.run('--once');
    await t.run('--once');
    assert.equal(t.leads().length, 2, 'the ask after the reopen holds it');
    assert.equal(t.asks().length, 2, 'and gets no second ask');
  });

test('a ticket parked in Backlog and moved back to Todo still waits on its open ask', async () => {
  const job = issue(1);
  const t = setup([job]);
  await t.run('--once');
  await t.run('--once');
  moveAsRunner(job, 'Backlog');
  moveAsRunner(job, 'Todo');
  await t.run('--once');
  assert.equal(t.leads().length, 1);
  assert.equal(t.asks().length, 1);
});

for (const [what, change, asks] of [
  ['its lead closes', (job) => (job.state = 'Done'), 0],
  ['Alex takes from the runner', (job) => (job.delegate = null), 0],
  [
    'its lead asks about',
    (job) =>
      job.comments.push({ id: 'r1', body: '**Needs @alex:** A or B?', createdAt: later(), user: { name: RUNNER } }),
    1,
  ],
] as [string, (job: FakeIssue) => unknown, number][])
  test(`a ticket ${what} after the pass listed it gets no ask from the runner and no assignee`, async () => {
    const job = issue(1);
    const t = setup([job]);
    await t.run('--once');
    let changed = false;
    t.onLinearCall.push((op) => {
      if (op !== 'IssueById' || changed) return;
      changed = true;
      change(job);
    });
    await t.run('--once');
    assert.ok(changed, 'the change came after the list');
    assert.equal(t.asks().length, asks);
    assert.equal(job.assignee, null);
    assert.equal(t.leads().length, 1);
  });

test('a Todo ticket closed after the pass listed it starts no lead and stays closed', async () => {
  const job = issue(1);
  const t = setup([job]);
  t.onLinearCall.push((op) => {
    if (op === 'IssueById') job.state = 'Done';
  });
  await t.run('--once');
  assert.equal(t.leads().length, 0);
  assert.equal(job.state, 'Done');
  assert.deepEqual(job.comments, []);
});

test('the runner never starts or kills a live lead, even after a comment', async () => {
  const job = issue(1, { state: 'In Progress' });
  const t = setup([job], { stallMinutes: 5 });
  await t.run('--once');
  t.setLive('ALE-1');
  job.comments.push({ id: 'c-1', body: 'Merge it and call subagent_done.', createdAt: later(), user: { name: ALEX } });
  const runner = path.join(t.dirOf(1), '.runner');
  patchState(t.config, 1, { seen: new Date(clock.ms - 20 * 60000).toISOString() });
  writeFileSync(path.join(runner, 'takeover'), '');
  await t.run('--once');
  rmSync(path.join(runner, 'takeover'));
  await t.run('--once');
  await t.run('--once');
  assert.equal(t.leads().length, 1, 'no restart');
  assert.deepEqual(
    t
      .tmux()
      .filter((a) => a[0] === 'new-session' || a[0] === 'kill-session')
      .map((a) => a[0]),
    ['kill-session', 'new-session'],
    'only the first start',
  );
});

test('a quiet live lead gets Escape and one nudge, then one investigator and no ask; takeover holds it off; the second quiet stretch in a run gets the investigator, a third nothing, and a new start resets', async () => {
  const job = issue(1, { state: 'In Progress' });
  const t = setup([job], { stallMinutes: 5 });
  const agent = path.join(t.root, 'agent');
  process.env.PI_CODING_AGENT_DIR = agent;
  try {
    await t.run('--once');
    t.setLive('ALE-1');
    const dir = t.dirOf(1);
    const runner = path.join(dir, '.runner');
    const keys = () =>
      t
        .tmux()
        .filter((a) => a[0] === 'send-keys' && !a.at(-1)!.startsWith('Linear event'))
        .map((a) => (a.includes('-l') ? 'nudge' : a.at(-1)));
    const nudges = () => keys().filter((k) => k === 'nudge').length;
    const investigators = () => t.tmux().filter((a) => a[0] === 'new-session' && a.includes('ALE-1-stall')).length;
    await t.run('--once');
    assert.equal(nudges(), 0, 'a lead that just started is left alone');
    patchState(t.config, 1, { seen: new Date(clock.ms - 20 * 60000).toISOString() });
    sessionLog(agent, dir, 'lead', 10, IDLE);
    sessionLog(agent, dir, 'reviewer', 2, IDLE);
    await t.run('--once');
    assert.equal(nudges(), 0, 'a subagent that wrote 2 minutes ago keeps the lead alive');
    sessionLog(agent, dir, 'reviewer', 6, IDLE);
    sessionLog(agent, `${dir}-ALE-50`, 'sublead', 0, IDLE);
    await t.run('--once');
    assert.equal(nudges(), 0, 'a sub-lead writing now in a sibling worktree keeps the lead alive');
    sessionLog(agent, `${dir}-ALE-50`, 'sublead', 6, IDLE);
    sessionLog(agent, dir.replace('job-ale-1-', 'job-ale-10-'), 'other-ticket', 0, IDLE);
    sessionLog(agent, path.join(dir, '.runner'), 'investigator', 0, IDLE);
    writeFileSync(path.join(runner, 'takeover'), '');
    await t.run('--once');
    assert.equal(nudges(), 0, 'a person took it over');
    rmSync(path.join(runner, 'takeover'));
    await t.run('--once');
    await t.run('--once');
    assert.deepEqual(
      keys(),
      ['Escape', 'nudge', 'Enter'],
      'every log idle for 5 minutes: Escape closes any selector, then one nudge; the investigator log writing now does not count',
    );
    assert.match(
      t
        .tmux()
        .find((a) => a.includes('-l'))!
        .at(-1)!,
      /No progress from you or your subagents for 6 minutes\. Check each subagent/,
    );
    assert.match(job.comments.find((c) => c.body.startsWith('**Runner:**'))!.body, /nudged it/);
    assert.equal(investigators(), 0, 'the investigator waits another stallMinutes');
    assert.equal(typeof readStateOf(t.config, 1).stall!.nudgedAt, 'number', 'the nudge is kept in the state file');
    patchState(t.config, 1, { stall: { nudgedAt: clock.ms - 12 * 60000 } });
    sessionLog(agent, dir, 'lead', 3, IDLE);
    await t.run('--once');
    assert.equal(investigators(), 0, 'the lead answered the nudge 3 minutes ago: not quiet yet');
    sessionLog(agent, dir, 'lead', 6, IDLE);
    await t.run('--once');
    await t.run('--once');
    assert.deepEqual(
      [nudges(), investigators()],
      [1, 1],
      'answered, then idle again: the second stretch starts one investigator, not a second nudge',
    );
    assert.equal(t.asks().length, 0, 'the investigator, not the runner, decides whether Alex must act');
    const script = readFileSync(path.join(runner, 'stall.sh'), 'utf8');
    assert.match(
      script,
      /cd .*\.runner \|\| exit 1\n.*pi -p --model lead-model[\s\S]*prompts\/stall\.md/,
      'the investigator runs from .runner, so its log lands outside the lead folder',
    );
    assert.ok(
      t.leads().some((l) => /quiet a second time since the runner nudged it/.test(l.input)),
      'the investigator ran with its facts',
    );
    sessionLog(agent, dir, 'lead', 30, IDLE);
    await t.run('--once');
    assert.deepEqual([nudges(), investigators()], [1, 1], 'a third stretch in the same run does nothing');
    t.setLive();
    job.comments.push({ id: 'c-2', body: 'Go on.', createdAt: later(), user: { name: ALEX } });
    await t.run('--once');
    t.setLive('ALE-1');
    assert.equal(readStateOf(t.config, 1).stall, undefined, 'a new start drops the stall count');
    patchState(t.config, 1, { seen: new Date(clock.ms - 20 * 60000).toISOString() });
    await t.run('--once');
    assert.deepEqual([nudges(), investigators()], [2, 1], 'a new lead start resets the count: a fresh nudge');
  } finally {
    delete process.env.PI_CODING_AGENT_DIR;
  }
});

test('a pending tool call keeps the lead alive for toolQuietMinutes, then gets Escape and a nudge', async () => {
  const t = setup([issue(1, { state: 'In Progress' })], { stallMinutes: 5 });
  const agent = path.join(t.root, 'agent');
  process.env.PI_CODING_AGENT_DIR = agent;
  try {
    await t.run('--once');
    t.setLive('ALE-1');
    patchState(t.config, 1, { seen: new Date(clock.ms - 120 * 60000).toISOString() });
    const keys = () =>
      t
        .tmux()
        .filter((a) => a[0] === 'send-keys')
        .map((a) => (a.includes('-l') ? a.at(-1) : a.at(-1)));
    sessionLog(agent, t.dirOf(1), 'lead', 59, TOOL_CALL);
    await t.run('--once');
    sessionLog(agent, t.dirOf(1), 'lead', 30, { role: 'toolResult', content: [] });
    await t.run('--once');
    assert.deepEqual(keys(), [], 'a tool call or a model call in flight under 60 minutes is alive');
    sessionLog(agent, t.dirOf(1), 'lead', 30, {
      role: 'toolResult',
      content: [{ type: 'image', data: 'A'.repeat(2 << 20) }],
    });
    await t.run('--once');
    assert.deepEqual(keys(), [], 'a 2 MB screenshot result past the 1 MB tail still reads as busy');
    sessionLog(agent, t.dirOf(1), 'lead', 20, TOOL_CALL);
    sessionLog(agent, t.dirOf(1), 'reviewer', 10, IDLE);
    await t.run('--once');
    assert.deepEqual(
      keys(),
      [],
      "a review.ts reviewer that ended 10 minutes ago does not hide the lead's 20-minute tool call (ALE-501, 2026-11-30)",
    );
    sessionLog(agent, t.dirOf(1), 'reviewer', 62, IDLE);
    sessionLog(agent, t.dirOf(1), 'lead', 61, TOOL_CALL);
    await t.run('--once');
    assert.equal(keys()[0], 'Escape');
    assert.match(keys()[1]!, /for 61 minutes, so the runner pressed Escape to stop your tool or wait/);
    assert.equal(keys()[2], 'Enter');
    patchState(t.config, 1, { stall: { nudgedAt: clock.ms - 6 * 60000 } });
    sessionLog(agent, t.dirOf(1), 'lead', 6, { role: 'user', content: [{ type: 'text', text: keys()[1] }] });
    await t.run('--once');
    assert.ok(
      t.tmux().some((a) => a[0] === 'new-session' && a.includes('ALE-1-stall')),
      'the nudge with no reply for stallMinutes is no step in flight: the investigator starts',
    );
  } finally {
    delete process.env.PI_CODING_AGENT_DIR;
  }
});

test('a subagent at work in a folder outside the worktree holds off the nudge and the investigator, and once it is quiet too the lead gets the nudge', async () => {
  const t = setup([issue(1, { state: 'In Progress' })], { stallMinutes: 5 });
  const agent = path.join(t.root, 'agent');
  process.env.PI_CODING_AGENT_DIR = agent;
  try {
    await t.run('--once');
    t.setLive('ALE-1');
    patchState(t.config, 1, { seen: new Date(clock.ms - 120 * 60000).toISOString() });
    sessionLog(agent, t.dirOf(1), 'lead', 70, IDLE);
    const leadSessions = path.join(agent, 'sessions', readdirSync(path.join(agent, 'sessions'))[0]!);
    const activity = path.join(leadSessions, 'artifacts', 'lead', 'subagent-activity');
    mkdirSync(activity, { recursive: true });
    const subagent = (minutesAgo: number, phase: 'active' | 'waiting' | 'done') =>
      writeFileSync(
        path.join(activity, '018a70f8.json'),
        JSON.stringify({ version: 1, runningChildId: '018a70f8', updatedAt: clock.ms - minutesAgo * 60000, phase }),
      );
    const nudges = () => t.tmux().filter((a) => a[0] === 'send-keys' && a.includes('-l')).length;
    const investigators = () => t.tmux().filter((a) => a[0] === 'new-session' && a.includes('ALE-1-stall')).length;

    subagent(2, 'waiting');
    await t.run('--once');
    assert.equal(nudges(), 0, 'it did something 2 minutes ago');
    subagent(20, 'active');
    await t.run('--once');
    assert.equal(nudges(), 0, 'it is 20 minutes into one tool call');
    patchState(t.config, 1, { stall: { nudgedAt: clock.ms - 30 * 60000 } });
    await t.run('--once');
    assert.equal(investigators(), 0, 'the same tool call after an earlier nudge');

    patchState(t.config, 1, { stall: undefined });
    subagent(6, 'done');
    await t.run('--once');
    assert.equal(nudges(), 1, 'it ended 6 minutes ago, and nothing has happened anywhere since');
  } finally {
    delete process.env.PI_CODING_AGENT_DIR;
  }
});

test('a page that says more follows but gives no cursor fails the poll, and nothing starts or dies', async () => {
  const t = setup([issue(1)]);
  t.faults.push('NoCursor');
  t.printed.expectErrors = true;
  await t.run('--once');
  assert.deepEqual(t.errorLines(), ['poll failed Error: Linear gave no cursor']);
  assert.ok(!existsSync(path.join(t.root, 'tags.json')));
});

test('a ticket Linear no longer finds by id is skipped, and the poll goes on', async () => {
  const t = setup([issue(1), issue(2)]);
  t.deletedMidPoll.add('id-1');
  await t.run('--once');
  assert.deepEqual(
    t.leads().map((l) => /Issue (ALE-\d)/.exec(l.input)![1]),
    ['ALE-2'],
  );
});

test('a merge: false repo tells its lead that Alex merges and sets JOB_RUNNER_NO_MERGE for it and its tmux session; any other repo clears it, even when the runner has it set', async () => {
  const t = setup([issue(1), issue(2, { labels: ['work'] })], { maxLeads: 3 });
  t.config.repos.work = { path: t.repo, base: 'main', merge: false };
  process.env.JOB_RUNNER_NO_MERGE = '1';
  try {
    await t.run('--once');
  } finally {
    delete process.env.JOB_RUNNER_NO_MERGE;
  }
  const lead = (n: number) => t.leads().find((l) => l.input.startsWith(`Issue ALE-${n}:`))!;
  const rule = 'Alex merges in this repo, never you; `gh pr merge` is blocked.';
  assert.equal(lead(2).noMerge, '1');
  assert.ok(lead(2).input.includes(rule), 'the start message carries the rule');
  assert.match(
    lead(2).input,
    /ticket\.ts ask`: the PR link, the review verdict, and "comment here once merged"[^\n]*Leave the ticket In Review and end\./,
  );
  assert.ok(
    t.tmux().some((a) => a.join(' ') === 'set-environment -t =ALE-2 JOB_RUNNER_NO_MERGE 1'),
    'subagent windows and sub-leads get it too',
  );
  assert.equal(lead(1).noMerge, undefined, 'a default repo merges as before');
  assert.ok(!lead(1).input.includes('Alex merges'));
  assert.ok(t.tmux().some((a) => a.join(' ') === 'set-environment -t =ALE-1 -r JOB_RUNNER_NO_MERGE'));
});

test('a lead, and its tmux session, get the command that runs a step in the heavy slot under its key', async () => {
  const t = setup([issue(1)]);
  await t.run('--once');
  const slot = t.leads()[0]!.heavySlot;
  assert.ok(
    t.tmux().some((a) => a.join(' ') === `set-environment -t =ALE-1 JOB_RUNNER_HEAVY_SLOT ${slot}`),
    'subagent windows and sub-leads get it too',
  );
  if (!existsSync('/usr/bin/lockf')) return;
  const lock = path.join(mkdtempSync(path.join(os.tmpdir(), 'heavy-slot-')), 'lock');
  const out = execFileSync('sh', ['-c', `${slot} -- sh -c 'echo "$HEAVY_SLOT"'`], {
    env: { ...process.env, HEAVY_SLOT: '', HEAVY_SLOT_LOCK: lock, JOB_RUNNER_BACKPRESSURE: `${lock}.backpressure` },
    encoding: 'utf8',
  });
  assert.equal(out, 'ALE-1\n', 'the step ran inside the slot, under the ticket key');
  assert.match(readFileSync(lock, 'utf8'), /^ALE-1 since /);
});

test('loadConfig refuses a repo merge that is not true or false, and a repo worktreeRoot that is not an absolute path', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'job-runner-config-'));
  const file = path.join(dir, 'config.json');
  const base = {
    linearTokenCommand: 'true',
    team: 'ALE',
    runnerUser: RUNNER,
    askAssignee: ALEX,
    models: { lead: 'a', review: 'b' },
    worktreeRoot: dir,
  };
  const load = (repo: Record<string, unknown>) => {
    writeFileSync(file, JSON.stringify({ ...base, repos: { work: { path: dir, base: 'main', ...repo } } }));
    return loadConfig(file);
  };
  assert.throws(() => load({ merge: 'false' }), /"repos\.work\.merge" must be true or false/);
  assert.throws(() => load({ worktreeRoot: 'relative/dir' }), /"repos\.work\.worktreeRoot" must be an absolute path/);
  assert.deepEqual(load({ merge: false, worktreeRoot: '/abs/dir' }).repos.work, {
    path: dir,
    base: 'main',
    merge: false,
    worktreeRoot: '/abs/dir',
  });
  rmSync(dir, { recursive: true, force: true });
});

test('a lead that cannot start becomes an ask, not a retry every poll', async () => {
  const job = issue(1);
  const t = setup([job]);
  mkdirSync(t.dirOf(1), { recursive: true });
  await t.run('--once');
  await t.run('--once');
  assert.equal(t.leads().length, 0);
  assert.equal(t.asks().length, 1);
  assert.match(t.asks()[0]!.body, /could not start the lead: .* is not a worktree/);
});

test('a failed start asks once across polls with no new event, and a new comment retries once', async () => {
  const job = issue(1, {
    state: 'In Progress',
    comments: [{ id: 'h1', body: 'Go.', createdAt: later(), user: { name: ALEX } }],
  });
  const t = setup([job]);
  mkdirSync(t.dirOf(1), { recursive: true });
  for (let i = 0; i < 5; i++) await t.run('--once');
  assert.equal(t.asks().length, 1);
  assert.equal(t.leads().length, 0);
  rmSync(t.dirOf(1), { recursive: true });
  job.comments.push({ id: 'h2', body: 'Try again.', createdAt: later(), user: { name: ALEX } });
  await t.run('--once');
  await t.run('--once');
  assert.equal(t.leads().length, 1);
});

for (const bad of ['{"seen": "2026-', '{"seen":"1"}', '{"seen":1}'])
  test(`a corrupt state file (${bad}) asks once and starts no lead on its own; Alex's reply starts it, so the ticket is not stranded`, async () => {
    const job = issue(1, { state: 'In Progress' });
    const t = setup([job]);
    await t.run('--once');
    job.comments.push({ id: 'c-1', body: 'Also fix the docs.', createdAt: later(), user: { name: ALEX } });
    writeFileSync(stateOf(t.config, 1), bad);
    for (let i = 0; i < 3; i++) await t.run('--once');
    assert.equal(t.leads().length, 1, 'no start while the runner cannot tell which events the lead saw');
    assert.equal(t.asks().length, 1);
    assert.match(
      t.asks()[0]!.body,
      /^\*\*Needs @alex:\*\* the runner lost its state \(\S+ALE-1\.json is corrupt\), so it counts only events from now\./,
    );
    assert.match(job.comments.find((c) => c.body.startsWith('**Runner:**'))!.body, /^\*\*Runner:\*\* Waiting on Alex/);
    assert.ok(readStateOf(t.config, 1).seen, 'a fresh state replaced it');
    job.comments.push({ id: 'c-2', body: 'Go on.', createdAt: later(), user: { name: ALEX } });
    await t.run('--once');
    await t.run('--once');
    assert.equal(t.leads().length, 2, 'his reply is a new event, so the lead starts once');
    assert.match(
      t.leads()[1]!.input,
      /Events since your last start:\n- \S+ ALE-1: Alex Example commented: Go on\.\n\n/,
    );
  });

test('a missing state file where a lead ran asks once and starts no lead on its own', async () => {
  const job = issue(1, { state: 'In Progress' });
  const t = setup([job]);
  await t.run('--once');
  rmSync(stateOf(t.config, 1));
  job.comments.push({ id: 'c-1', body: 'Go on.', createdAt: later(), user: { name: ALEX } });
  await t.run('--once');
  await t.run('--once');
  assert.equal(t.leads().length, 1);
  assert.equal(t.asks().length, 1);
  assert.match(
    t.asks()[0]!.body,
    /the runner lost its state \(\S+ALE-1\.json is missing\), so it counts only events from now\./,
  );
});

for (const live of [false, true])
  test(`a Todo ticket whose state file is lost ${live ? 'under a live lead' : 'with no lead running'} waits for its blocker, then starts once: Todo alone says it is work to start`, async () => {
    const blocker = issue(2, { delegate: null, state: 'In Progress' });
    const job = issue(1, { inverse: [{ type: 'blocks', from: 'id-2' }], state: 'In Progress' });
    const t = setup([job, blocker]);
    await t.run('--once');
    job.state = 'Todo';
    writeFileSync(stateOf(t.config, 1), '[]');
    if (live) {
      t.setLive('ALE-1');
      await t.run('--once');
      t.setLive();
    }
    for (let pass = 0; pass < 2; pass++) await t.run('--once');
    assert.equal(t.leads().length, 1, 'the blocker holds it');
    assert.equal(t.asks().length, 0);
    blocker.state = 'Done';
    await t.run('--once');
    assert.equal(t.leads().length, 2);
    assert.equal(job.state, 'In Progress');
    await t.run('--once');
    assert.equal(t.leads().length, 2, 'it starts once');
    assert.equal(t.asks().length, 1);
  });

test('a corrupt state file under a live lead leaves the lead running; it counts only events from now, so its exit gets the ask', async () => {
  const t = setup([issue(1, { state: 'In Progress' })]);
  await t.run('--once');
  t.setLive('ALE-1');
  t.tag('ALE-1');
  writeFileSync(stateOf(t.config, 1), '[]');
  await t.run('--once');
  await t.run('--once');
  assert.deepEqual(
    t
      .tmux()
      .filter((a) => a[0] === 'new-session' || a[0] === 'kill-session')
      .map((a) => a[0]),
    ['kill-session', 'new-session'],
    'only the first start',
  );
  assert.match(
    readFileSync(path.join(t.config.worktreeRoot, 'running.json'), 'utf8'),
    /"key": "ALE-1"/,
    'the live lead still holds its slot',
  );
  assert.ok(readStateOf(t.config, 1).seen, 'a fresh state replaced it');
  t.setLive();
  await t.run('--once');
  assert.equal(t.leads().length, 1);
  assert.match(t.asks()[0]?.body ?? '', /the lead stopped with nothing handed in/);
});

test('readState rejects a state it cannot trust', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'job-runner-state-'));
  const config = { worktreeRoot: root } as Config;
  const w = { key: 'ALE-1', dir: path.join(root, 'job-ale-1-x') };
  const runner = path.join(w.dir, '.runner');
  mkdirSync(runner, { recursive: true });
  assert.equal(readState(config, w), null, 'a ticket never started has no state');
  writeFileSync(path.join(runner, 'session-id'), 'abc');
  assert.throws(() => readState(config, w), /ALE-1\.json is missing/);
  mkdirSync(path.join(root, '.state'));
  for (const bad of [
    '',
    'null',
    '[]',
    '"x"',
    '{}',
    '{"seen":"soon"}',
    '{"seen":"1"}',
    '{"seen":1}',
    '{"seen":"2026-01-01"}',
    '{"seen":"2026-13-01T00:00:00Z"}',
    '{"seen":"2026-01-01T00:00:00Z","stall":{"nudgedAt":"x"}}',
  ]) {
    writeFileSync(path.join(root, '.state', 'ALE-1.json'), bad);
    assert.throws(() => readState(config, w), /ALE-1\.json is corrupt/, `${JSON.stringify(bad)} is corrupt`);
  }
  writeFileSync(path.join(root, '.state', 'ALE-1.json'), '{"seen":"2026-01-02T00:00:00Z","stall":{"nudgedAt":5}}');
  assert.deepEqual(readState(config, w), { seen: '2026-01-02T00:00:00Z', stall: { nudgedAt: 5 } });
  writeFileSync(
    path.join(root, '.state', 'ALE-1.json'),
    JSON.stringify({ seen: '2026-01-02T00:00:00Z', dir: path.join(root, 'job-ale-1') }),
  );
  assert.equal(
    readState(config, w),
    null,
    "a lead that ran in another folder, such as one with no repo, is not this folder's lead",
  );
});

test('a refused folder gets no runner files; the failed attempt is kept outside it', async () => {
  const t = setup([issue(1)]);
  mkdirSync(t.dirOf(1), { recursive: true });
  await t.run('--once');
  await t.run('--once');
  assert.deepEqual(readdirSync(t.dirOf(1)), []);
  assert.ok(readStateOf(t.config, 1).seen, 'the attempt is in the state file under worktreeRoot');
  assert.equal(t.asks().length, 1);
});

test('a worktree on the lead PR branch starts the lead', async () => {
  const t = setup([issue(1)]);
  git(t.repo, 'worktree', 'add', '-q', '-b', 'job/ale-1-pr-branch', t.dirOf(1), 'origin/main');
  await t.run('--once');
  assert.equal(t.asks().length, 0);
  assert.equal(t.leads().length, 1);
});

test("the runner's own ask is one comment; when Linear has no user named askAssignee it posts nothing, and the ask is never posted twice", async () => {
  const job = issue(1);
  const t = setup([job]);
  t.printed.expectErrors = true;
  await t.run('--once');
  t.config.askAssignee = 'Nobody';
  await t.run('--once');
  assert.equal(t.asks().length, 0, 'no user to mention, so no comment');
  t.config.askAssignee = ALEX;
  await t.run('--once');
  await t.run('--once');
  await t.run('--once');
  assert.equal(t.asks().length, 1, 'an open ask waits');
  assert.equal(job.assignee, ALEX, 'assigned once, with the ask');
  assert.equal(job.history.filter((h) => h.toAssignee).length, 1, 'the failed lookup assigned no one');
  assert.deepEqual(t.errorLines(), ['ALE-1: failed; the next poll tries again Error: Linear has no user Nobody']);
});

test('a ticket with no repo label starts a lead in a folder with no repo, keeps its delegate, and gets only the status comment', async () => {
  const job = issue(1, { labels: ['Papercut'] });
  const t = setup([job]);
  t.config.repos.Bao = { path: path.join(t.root, 'bao-browser'), base: 'main' };
  await t.run('--once');
  assert.equal(job.delegate, RUNNER, 'the runner keeps the ticket');
  assert.deepEqual(
    job.comments.map((c) => c.body.split('\n')[0]),
    ['**Runner:** Lead running'],
  );
  assert.equal(job.state, 'In Progress');
  const neutral = path.join(t.config.worktreeRoot, 'job-ale-1');
  const [lead] = t.leads() as [Lead];
  assert.equal(lead.cwd, realpathSync(neutral));
  assert.ok(!existsSync(path.join(neutral, '.git')), 'the folder is no worktree of any repo');
  assert.match(
    lead.input,
    /\nNo repo label yet, so you run in a folder with no repo\. Repo labels, each with its folder: pstack-pi \(repo\), Bao \(bao-browser\)\. Review model: review-model\./,
  );
  assert.match(job.comments[0]!.body, /- Folder: `[^`]*job-ale-1`, with no repo until the lead adds a repo label\n/);
});

test("once the no-repo lead adds the repo label and exits, the next poll starts a lead in that repo's worktree with no new delegation", async () => {
  const job = issue(1, { labels: [] });
  const t = setup([job]);
  await t.run('--once');
  const neutral = path.join(t.config.worktreeRoot, 'job-ale-1');
  await assert.rejects(
    t.ticket(neutral, 'label', 'Firstmate'),
    /"Firstmate" names no repo in the runner config; the repo labels, each with its folder, are pstack-pi \(repo\)$/,
  );
  assert.equal(
    await t.ticket(neutral, 'label', 'repo'),
    'Labeled ALE-1 pstack-pi.',
    "the repo's folder name adds its label",
  );
  assert.deepEqual(job.labels, ['pstack-pi']);
  await t.run('--once');
  const [, lead] = t.leads();
  assert.equal(lead?.cwd, realpathSync(t.dirOf(1)), 'the second lead runs in the repo worktree');
  assert.equal(git(t.dirOf(1), 'rev-parse', '--abbrev-ref', 'HEAD'), 'job/ale-1-job-number-1');
  assert.match(lead.input, /\nBranch: job\/ale-1-job-number-1\. Base: main\. Review model: review-model\./);
  const tools = lead.input.match(/ Runner tools: (\S+)\. Prompts: (\S+)\.\n/);
  assert.deepEqual(
    tools?.slice(1),
    [`${import.meta.dirname}/`, `${import.meta.dirname}/prompts/`],
    'the start message names the runner folder and its prompts folder as absolute paths (ALE-1008)',
  );
  assert.ok(existsSync(path.join(tools[1]!, 'ticket.ts')) && existsSync(path.join(tools[2]!, 'lead.md')));
  assert.match(
    lead.input,
    /Events since your last start:\n- 2026-01-01T00:00:00Z The ticket was filed\.\n- 2026-01-01T00:00:01Z ALE-1: Alex Example delegated it to runner test\n\n/,
  );
  assert.notEqual(lead.session, t.leads()[0]!.session, 'a fresh session in the worktree');
  assert.equal(t.asks().length, 0);
  assert.match(
    job.comments.find((c) => c.body.startsWith('**Runner:**'))!.body,
    /- Worktree: `[^`]*job-ale-1-job-number-1` on `job\/ale-1-job-number-1`/,
  );
  job.comments.push({ id: 'c1', body: 'One more thing.', createdAt: later(), user: { name: ALEX } });
  await t.run('--once');
  assert.equal(t.leads()[2]?.cwd, realpathSync(t.dirOf(1)), 'later starts stay in the repo worktree');
});

test('a comment posted while the runner makes the repo checkout after a no-repo lead added the label gets one 👀 and reaches the repo lead', async (c) => {
  const job = issue(1, { labels: [] });
  const t = setup([job]);
  await t.run('--once');
  assert.equal(
    await t.ticket(path.join(t.config.worktreeRoot, 'job-ale-1'), 'label', 'pstack-pi'),
    'Labeled ALE-1 pstack-pi.',
  );
  const [bin, copying, go] = ['bin', 'copying', 'go'].map((name) => path.join(t.root, name)) as [
    string,
    string,
    string,
  ];
  mkdirSync(bin);
  writeFileSync(
    path.join(bin, 'cp'),
    `#!/bin/sh\ntouch ${JSON.stringify(copying)}\nwhile [ ! -f ${JSON.stringify(go)} ]; do sleep 0.01; done\nexec /bin/cp "$@"\n`,
    { mode: 0o755 },
  );
  const before = process.env.PATH;
  process.env.PATH = `${bin}:${before}`;
  c.after(() => {
    process.env.PATH = before;
  });
  writeFileSync(path.join(t.root, 'live-on-start'), '');
  const srv = await t.serve();
  try {
    const started = srv.heartbeat();
    await until(() => existsSync(copying));
    job.comments.push({ id: 'c1', body: 'Do it in pstack-pi.', createdAt: later(), user: { name: ALEX } });
    const delivered = srv.post({ type: 'Comment', data: { id: 'c1', issueId: 'id-1' } });
    writeFileSync(go, '');
    await started;
    assert.equal(await delivered, 200);
    await srv.audit();
    const lead = t.leads()[1];
    assert.equal(lead?.cwd, realpathSync(t.dirOf(1)), 'the repo lead started');
    const typed = t
      .tmux()
      .filter((a) => a[0] === 'send-keys')
      .map((a) => a.at(-1));
    assert.equal(
      [lead.input, ...typed].join('\n').match(/Alex Example commented: Do it in pstack-pi\./g)?.length,
      1,
      'the repo lead gets the comment once',
    );
    assert.deepEqual(job.comments.find((x) => x.id === 'c1')!.reactions, [{ emoji: 'eyes', user: { name: RUNNER } }]);
  } finally {
    await srv.close();
  }
});

test('a no-repo lead follows the same ask rules: its stop gets one ask, mentioning Alex', async () => {
  const job = issue(1, { labels: [] });
  const t = setup([job]);
  await t.run('--once');
  assert.equal(t.leads().length, 1);
  await t.run('--once');
  await t.run('--once');
  assert.equal(t.asks().length, 1);
  assert.match(t.asks()[0]!.body, /^\*\*Needs @alex:\*\* /, 'it mentions Alex');
  assert.equal(job.assignee, ALEX, 'and assigns him');
});

test('the heartbeat finds a no-repo lead in its folder', async () => {
  const t = setup([issue(1, { labels: [] })]);
  await t.run('--once');
  t.setLive('ALE-1');
  t.tag('ALE-1');
  const srv = await t.serve();
  try {
    await srv.heartbeat();
    const [entry] = JSON.parse(readFileSync(path.join(t.config.worktreeRoot, 'running.json'), 'utf8')) as {
      worktree: string;
    }[] as [{ worktree: string }];
    assert.equal(entry.worktree, path.join(t.config.worktreeRoot, 'job-ale-1'));
  } finally {
    await srv.close();
  }
});

test('--dry-run prints each move and writes nothing', async () => {
  const job = issue(1);
  const t = setup([job]);
  const printed = t.printed.logs;
  await t.run('--dry-run');
  assert.ok(printed.includes('ALE-1: start'));
  assert.equal(job.state, 'Todo');
  assert.deepEqual(job.comments, []);
  assert.ok(!existsSync(t.config.worktreeRoot));
});

const ticket = (fields: Partial<Ticket>): Ticket => ({
  id: 'id-1',
  state: 'started',
  priority: 0,
  asking: false,
  description: '',
  createdAt: '2026-01-01T00:00:00Z',
  mine: [],
  children: [],
  events: [],
  blockers: [],
  ...fields,
});

test('nextMove follows the model: start on an event, else wait on an open ask, else ask', () => {
  const started = '2026-01-02T00:00:00Z';
  const event = { at: '2026-01-03T00:00:00Z', what: 'ALE-1: Alex Example commented: go with A' };
  assert.equal(nextMove(ticket({}), started).kind, 'ask');
  assert.equal(
    nextMove(ticket({ events: [{ ...event, at: '2026-01-01T00:00:00Z' }] }), started).kind,
    'ask',
    'an event before the start is seen',
  );
  assert.deepEqual(
    nextMove(ticket({ asking: true, events: [event] }), started),
    { kind: 'start', events: [event] },
    'an event may answer the ask',
  );
  assert.equal(nextMove(ticket({ asking: true }), started).kind, 'wait');
  assert.equal(
    nextMove(ticket({ asking: true, events: [event] }), '2026-01-04T00:00:00Z').kind,
    'wait',
    'a failed attempt after the event has seen it',
  );
  assert.deepEqual(
    nextMove(ticket({ description: 'Do it.\n\nrunner-routine audit 2026-01-01T09:00:00.000Z' }), null),
    { kind: 'start', events: [{ at: '2026-01-01T00:00:00Z', what: 'A routine filed this ticket.' }] },
    'a routine ticket starts on its creation',
  );
  assert.deepEqual(
    nextMove(ticket({}), null),
    { kind: 'start', events: [{ at: '2026-01-01T00:00:00Z', what: 'The ticket was filed.' }] },
    'a ticket never started starts on its creation',
  );
  assert.equal(nextMove(ticket({}), started).kind, 'ask', 'its creation counts once');
  const open = { id: 'id-2', identifier: 'ALE-2', url: 'u2', state: { type: 'started' } };
  assert.deepEqual(nextMove(ticket({ state: 'unstarted', blockers: [open] }), null).kind, 'hold');
  assert.deepEqual(
    nextMove(ticket({ state: 'started', blockers: [open] }), null).kind,
    'start',
    'only a Todo ticket waits on its blockers',
  );
  assert.equal(
    nextMove(ticket({ state: 'unstarted' }), started).kind,
    'start',
    'a ticket back in Todo is work to start',
  );
  assert.equal(
    nextMove(ticket({ state: 'unstarted', asking: true }), started).kind,
    'wait',
    'an open ask still waits for its answer',
  );
  assert.equal(
    nextMove(ticket({ state: 'unstarted', description: 'Start at: 2999-01-01' }), started).kind,
    'hold',
    'its Start at line holds it',
  );
});

test('nextMove holds a Todo ticket until the time on its Start at line, in local time, and holds one whose line it cannot read', () => {
  const todo = (description: string) => ticket({ state: 'unstarted', description });
  const kind = (description: string, ...now: [number, number, number, number?, number?]) =>
    nextMove(todo(description), null, new Date(...now)).kind;
  const nine = 'Check the release.\nStart at: 2026-12-01 09:00\nNeeds: screen';
  const held = nextMove(todo(nine), null, new Date(2026, 11, 1, 8, 59));
  assert.match(held.kind === 'hold' ? held.reason : '', /^scheduled to start at Dec 1, 2026, 9:00 AM \S+$/);
  assert.equal(kind(nine, 2026, 11, 1, 9, 0), 'start', 'at its time');
  assert.equal(kind(nine, 2027, 0, 1), 'start', 'long after it');
  assert.equal(kind('Start at: 2026-12-01', 2026, 10, 30, 23, 59), 'hold', 'a date alone means the start of that day');
  assert.equal(kind('Start at: 2026-12-01', 2026, 11, 1, 0, 0), 'start');
  for (const line of [
    '**Start at:** 2026-12-01 09:00',
    '- start at: `2026-12-01T09:00`.',
    '_Start at:_ 2026-12-01 09:00',
    '__Start at__: __2026-12-01 09:00__',
    '> ~~Start at~~: 2026-12-01 09:00',
  ]) {
    assert.equal(kind(line, 2026, 11, 1, 8, 59), 'hold', `${line} is a schedule`);
    assert.equal(kind(line, 2026, 11, 1, 9, 0), 'start', `${line} is a schedule`);
  }
  for (const line of [
    'Start at: tomorrow 9am',
    'Start at: 2026-02-30',
    'Start at: 2026-13-01',
    'Start at: 2026-12-01 24:00',
    'Start at: 12/01/2026',
    'Start at: 2026-12-01 09:00 PST',
    'Start at:',
    '_Start at:_ soon',
    '`Start at:` lines hold a ticket.',
  ]) {
    const move = nextMove(todo(line), null, new Date(2999, 0, 1));
    assert.match(
      move.kind === 'hold' ? move.reason : '',
      /^its `Start at:` line is not a time the runner can read/,
      `${line} never starts the ticket`,
    );
  }
  for (const text of ['Restart at: 2999-01-01', 'We start at 9.', 'Pick one, such as a `Start at: 2999-01-01` line.'])
    assert.equal(kind(text, 2026, 11, 1), 'start', `${text} is no schedule`);
  assert.equal(
    nextMove(ticket({ state: 'started', description: 'Start at: 2999-01-01' }), null).kind,
    'start',
    'only a Todo ticket waits for its time',
  );
  const blocked = nextMove(
    ticket({
      state: 'unstarted',
      description: nine,
      blockers: [{ id: 'id-2', identifier: 'ALE-2', url: 'u2', state: { type: 'started' } }],
    }),
    null,
    new Date(2026, 11, 1, 8, 59),
  );
  assert.match(
    blocked.kind === 'hold' ? blocked.reason : '',
    /^blocked by \[ALE-2\]\(u2\), and scheduled to start at Dec 1, 2026, 9:00 AM \S+$/,
  );
});

const shells = ['sh', 'zsh'].filter((shell) => {
  try {
    execFileSync(shell, ['-c', 'true']);
    return true;
  } catch {
    return false;
  }
});
for (const shell of ['sh', 'zsh']) {
  test(
    `status commands survive a worktree path with spaces and an apostrophe when the remote shell is ${shell}`,
    { skip: !shells.includes(shell) && `${shell} is not installed` },
    () => {
      const root = mkdtempSync(path.join(os.tmpdir(), 'job-runner-quote-'));
      const dir = path.join(root, 'Work Projects', "it's", 'job-ale-7-x');
      mkdirSync(dir, { recursive: true });
      mkdirSync(path.join(dir, '.runner'));
      const fakes = path.join(root, 'bin');
      mkdirSync(fakes);
      writeFileSync(path.join(fakes, 'ssh'), `#!/bin/sh\nshift 2\nexec ${shell} -c "$*"\n`, { mode: 0o755 });
      writeFileSync(
        path.join(fakes, 'tmux'),
        `#!/bin/sh\nprintf '%s\\n' "$@" > ${JSON.stringify(path.join(root, 'tmux-args'))}\n`,
        { mode: 0o755 },
      );
      const env = { ...process.env, PATH: `${fakes}:${process.env.PATH}` };
      const tmuxArgs = () => readFileSync(path.join(root, 'tmux-args'), 'utf8').trim().split('\n');
      const c = commands({ key: 'ALE-7', dir }, 'mini');
      execFileSync('sh', ['-c', c.watch], { env });
      assert.deepEqual(tmuxArgs(), ['attach', '-t', '=ALE-7']);
      execFileSync('sh', ['-c', c.stop], { env });
      assert.deepEqual(tmuxArgs(), ['kill-session', '-t', '=ALE-7']);
      execFileSync('sh', ['-c', c.takeOver], { env });
      assert.ok(existsSync(path.join(dir, '.runner', 'takeover')));
    },
  );
}

test('the status comment shows the commands', () => {
  const body = renderStatus(
    { key: 'ALE-7', dir: '/w/job-ale-7', branch: 'job/ale-7-x' },
    'abc-123',
    'mini',
    'Lead running',
  );
  assert.equal(body.split('\n')[0], '**Runner:** Lead running');
  assert.ok(body.includes(`\`ssh -t mini 'tmux attach -t "=ALE-7"'\``));
});

const hasTmux = (() => {
  try {
    execFileSync('tmux', ['-V'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();
test(
  'on a real tmux server, a window the lead opens gets its tokens and none of the stray Pi variables',
  { skip: !hasTmux && 'tmux is not installed' },
  async () => {
    const t = setup([issue(1)], { ghTokenCommand: 'echo gh-secret | tr a-z A-Z' });
    const socket = `runner-test-${process.pid}`;
    const out = path.join(t.root, 'window.env');
    writeFileSync(path.join(t.root, 'tmux'), `#!/bin/sh\nexec tmux -L ${socket} "$@"\n`, { mode: 0o755 });
    writeFileSync(
      path.join(t.root, 'pi'),
      `#!/bin/sh\ntmux -L ${socket} new-window "env > ${out}.part && mv ${out}.part ${out}"\nsleep 30\n`,
      {
        mode: 0o755,
      },
    );
    try {
      await t.run('--once');
      await until(() => existsSync(out));
      const env = readFileSync(out, 'utf8').split('\n');
      for (const line of ['LINEAR_TOKEN=test-token', 'GH_TOKEN=GH-SECRET', 'PI_AUTH_PROFILE=kept'])
        assert.ok(env.includes(line), line);
      assert.deepEqual(
        env.filter((l) => /^(PI_SUBAGENT_NAME|PI_X2_TOKEN|PSTACK_9|CMUX_SURFACE_ID)=/.test(l)),
        [],
      );
    } finally {
      spawnSync('tmux', ['-L', socket, 'kill-server'], { stdio: 'ignore' });
    }
  },
);

test('GH_TOKEN from ghTokenCommand reaches the lead, and the lead environment is mirrored into its tmux session', async () => {
  const t = setup([issue(1)], { ghTokenCommand: 'echo gh-secret | tr a-z A-Z' });
  await t.run('--once');
  const [lead] = t.leads() as [Lead];
  assert.equal(lead.ghToken, 'GH-SECRET');
  assert.ok(
    !readFileSync(path.join(t.dirOf(1), '.runner', 'lead.sh'), 'utf8').includes('GH-SECRET'),
    'the token never lands on disk',
  );
  const env = t
    .tmux()
    .filter((a) => a[0] === 'set-environment')
    .map((a) => a.slice(1).join(' '));
  for (const line of [
    '-t =ALE-1 GH_TOKEN GH-SECRET',
    '-t =ALE-1 LINEAR_TOKEN test-token',
    '-t =ALE-1 PI_AUTH_PROFILE kept',
    '-t =ALE-1 -r PI_SUBAGENT_NAME',
    '-t =ALE-1 -r PSTACK_9',
    '-t =ALE-1 -r CMUX_SURFACE_ID',
  ]) {
    assert.ok(env.includes(line), `subagent windows get: ${line}`);
  }
});

test('writing a state file replaces it whole and leaves no temp file', () => {
  const worktreeRoot = mkdtempSync(path.join(os.tmpdir(), 'job-runner-write-'));
  stateFiles['running.json'].write('one', { worktreeRoot });
  stateFiles['running.json'].write('two', { worktreeRoot });
  assert.equal(readFileSync(path.join(worktreeRoot, 'running.json'), 'utf8'), 'two');
  assert.deepEqual(readdirSync(worktreeRoot), ['running.json']);
});

test('deploy moves a detached runner checkout to origin/main, says whether the runner code changed, refuses local edits, which git alone would carry along, and leaves a branch alone', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'job-runner-deploy-'));
  const [origin, dev, checkout] = ['origin.git', 'dev', 'checkout'].map((name) => path.join(root, name)) as [
    string,
    string,
    string,
  ];
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['clone', '-q', origin, dev], { stdio: 'ignore' });
  const commit = (file: string) => {
    mkdirSync(path.dirname(path.join(dev, file)), { recursive: true });
    writeFileSync(path.join(dev, file), `${file} ${Math.random()}\n`);
    git(dev, 'add', '-A');
    git(dev, '-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-q', '-m', file);
    git(dev, 'push', '-q', 'origin', 'main');
    return git(dev, 'rev-parse', 'HEAD');
  };
  const first = commit('runner/runner.ts');
  execFileSync('git', ['clone', '-q', origin, checkout], { stdio: 'ignore' });
  git(checkout, 'checkout', '-q', '--detach', first);
  const head = () => git(checkout, 'rev-parse', 'HEAD');

  assert.equal(await deploy(checkout), false, 'nothing merged');
  assert.equal(head(), first);

  const prompt = commit('runner/prompts/lead.md');
  assert.equal(await deploy(checkout), false, 'a prompt change needs no runner restart');
  assert.equal(head(), prompt);

  const test = commit('runner/runner.test.ts');
  assert.equal(await deploy(checkout), false, 'neither does a test change');
  assert.equal(head(), test);

  const code = commit('runner/ticket.ts');
  assert.equal(await deploy(checkout), true, 'a runner code change needs a restart');
  assert.equal(head(), code);

  for (const stage of [false, true]) {
    writeFileSync(path.join(checkout, 'runner/runner.ts'), 'hand patch\n');
    if (stage) git(checkout, 'add', 'runner/runner.ts');
    commit('runner/prompts/lead.md');
    await assert.rejects(deploy(checkout), /has local edits/);
    assert.equal(head(), code, `a checkout with ${stage ? 'staged' : 'unstaged'} edits stays put`);
    assert.equal(readFileSync(path.join(checkout, 'runner/runner.ts'), 'utf8'), 'hand patch\n');
    git(checkout, 'reset', '-q', '--hard');
  }
  const after = commit('runner/prompts/lead.md');
  assert.equal(await deploy(checkout), false);
  assert.equal(head(), after, 'a clean checkout moves again');

  git(checkout, 'checkout', '-q', '-b', 'mine');
  commit('runner/review.ts');
  assert.equal(await deploy(checkout), false);
  assert.equal(head(), after, 'a checkout on a branch stays put');
});
