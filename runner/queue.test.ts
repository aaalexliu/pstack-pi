import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { startBlock } from './runner.ts';
import {
  ALEX,
  clock,
  IDLE,
  issue,
  later,
  leadLog,
  RUNNER,
  sessionLog,
  setup,
  TOOL_CALL,
} from '../tests/fake-runner.ts';

test('the runner starts a follow-up in its turn: a High one first, a Low one once a slot is free', async () => {
  const t = setup([issue(1)], { maxLeads: 2 });
  await t.run('--once');
  const note = path.join(t.root, 'note.md');
  writeFileSync(note, 'Fix it.\n');
  const low = t.issue((await t.ticket(t.dirOf(1), 'follow-up', 'Can wait', note)).split(' ')[0]!)!;
  const high = t.issue((await t.ticket(t.dirOf(1), 'follow-up', 'Cannot wait', note, 'high')).split(' ')[0]!)!;
  t.setLive('ALE-1');
  await t.run('--once');
  assert.deepEqual([high.state, low.state], ['In Progress', 'Todo']);
  assert.deepEqual(
    low.comments.map((c) => c.body),
    ['Seen. Waiting to start: all 2 lead slots are busy (2 leads).'],
  );
  t.setLive('ALE-1');
  await t.run('--once');
  assert.equal(low.state, 'In Progress', 'one of two slots is free');
});

test('open tickets past the first page of 100 still start', async () => {
  const t = setup(Array.from({ length: 101 }, (_, k) => issue(k + 1, k < 100 ? { labels: [] } : {})));
  await t.run('--once');
  assert.ok(t.leads().some((l) => l.input.startsWith('Issue ALE-101:')));
});

test('lead slots: at most maxLeads run, a live lead holds its slot, and the runner says why once', async () => {
  const t = setup([issue(1), issue(2), issue(3), issue(4)], { maxLeads: 2 });
  const printed = t.printed.logs;
  await t.run('--once');
  assert.deepEqual(
    t.leads().map((l) => /Issue (ALE-\d)/.exec(l.input)![1]),
    ['ALE-1', 'ALE-2'],
  );
  assert.ok(printed.includes('Not starting ALE-3 yet: all 2 lead slots are busy (2 leads)'));
  t.setLive('ALE-1');
  await t.run('--once');
  assert.deepEqual(
    t.leads().map((l) => /Issue (ALE-\d)/.exec(l.input)![1]),
    ['ALE-1', 'ALE-2', 'ALE-3'],
    'the live lead holds one of the two slots',
  );
});

test('lead slots: a live sub-lead or reviewer holds a slot its lead alone leaves free, a session the runner did not tag holds none, and the wait names what holds them', async () => {
  const tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'job-runner-slots-')));
  const agent = path.join(tmp, 'agent');
  const tmpdir = process.env.TMPDIR;
  Object.assign(process.env, { TMPDIR: tmp, PI_CODING_AGENT_DIR: agent });
  try {
    const t = setup([issue(1), issue(2)], { maxLeads: 2 });
    t.setLive('ALE-1');
    t.tag('ALE-1');
    const lead = t.dirOf(1),
      sub = `${lead}-ALE-7`;
    t.panes(['ALE-1', lead], ['ALE-1', lead], ['ALE-1', sub], ['ALE-1', sub], ['scratch', `${t.dirOf(3)}-ALE-8`]);
    await t.run('--once');
    assert.ok(
      t.printed.logs.includes('Not starting ALE-2 yet: all 2 lead slots are busy (1 lead, 1 sub-lead)'),
      t.printed.logs.join('\n'),
    );
    assert.equal(t.leads().length, 0);

    t.panes(['ALE-1', lead]);
    const reviews = path.join(tmp, 'job-runner-reviews');
    mkdirSync(reviews, { recursive: true });
    const round = (
      name: string,
      o: { pid: number; cwd?: string; minutes?: number; last?: Record<string, unknown> },
    ) => {
      writeFileSync(
        path.join(reviews, `${name}.json`),
        JSON.stringify({
          sessionId: name,
          pid: o.pid,
          started: 'x',
          name,
          round: '1',
          trigger: 'first',
          askedBy: 'a',
          log: '/dev/null',
          ...(o.cwd ? { cwd: o.cwd } : {}),
        }),
      );
      sessionLog(agent, o.cwd ?? sub, `2026-12-18T00-00-00-000Z_${name}`, o.minutes ?? 0, o.last ?? TOOL_CALL);
    };
    round('live', { pid: process.pid, cwd: sub });
    round('dead', { pid: spawnSync('true').pid, cwd: sub });
    round('quiet', { pid: process.pid, cwd: sub, minutes: 61 });
    round('saved-without-cwd', { pid: process.pid });
    await t.run('--once');
    assert.ok(
      t.printed.logs.includes('Not starting ALE-2 yet: all 2 lead slots are busy (1 lead, 1 reviewer)'),
      t.printed.logs.join('\n'),
    );
    assert.equal(t.leads().length, 0);

    round('live', { pid: process.pid, cwd: sub, last: IDLE });
    await t.run('--once');
    assert.deepEqual(
      t.leads().map((l) => /Issue (ALE-\d)/.exec(l.input)![1]),
      ['ALE-2'],
      'the lead alone leaves a slot free',
    );
  } finally {
    if (tmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = tmpdir;
    delete process.env.PI_CODING_AGENT_DIR;
  }
});

test('a blocked ticket with an event acks it once, in the comment thread, naming what it waits on', async () => {
  const job = issue(1);
  const other = issue(2, { delegate: null });
  const t = setup([job, other], { maxLeads: 1 });
  await t.run('--once');
  other.delegate = RUNNER;
  t.setLive('ALE-2');
  mkdirSync(t.dirOf(2), { recursive: true });
  job.comments.push({ id: 'h1', body: 'Use the blue icon.', createdAt: later(), user: { name: 'Alex' } });
  await t.run('--once');
  await t.run('--once');
  const acks = job.comments.filter((c) => c.body.startsWith('Seen.'));
  assert.deepEqual(
    acks.map((c) => [c.body, c.parentId]),
    [['Seen. Waiting to start: all 1 lead slots are busy (1 lead).', 'h1']],
  );
  assert.equal(t.leads().length, 1);
});

test('a Todo ticket blocked by an open issue gets one ack naming it and no lead; a related issue does not hold it; it starts once the blocker is Done', async () => {
  const blocker = issue(2, { delegate: null, state: 'In Progress' });
  const job = issue(1, {
    inverse: [
      { type: 'blocks', from: 'id-2' },
      { type: 'related', from: 'id-3' },
    ],
  });
  const t = setup([job, blocker, issue(3, { delegate: null })]);
  await t.run('--once');
  await t.run('--once');
  assert.equal(t.leads().length, 0);
  assert.equal(job.state, 'Todo');
  assert.deepEqual(
    job.comments.map((c) => c.body),
    ['Seen. Waiting to start: blocked by [ALE-2](https://linear.app/x/issue/ALE-2).'],
  );
  blocker.state = 'Done';
  await t.run('--once');
  assert.equal(t.leads().length, 1);
  assert.equal(job.state, 'In Progress');
  assert.match(
    t.leads()[0]!.input,
    /Events since your last start:\n- 2026-01-01T00:00:00Z The ticket was filed\.\n- 2026-01-01T00:00:01Z ALE-1: Alex Example delegated it to runner test\n/,
    'the lead hears the events it waited on',
  );
});

test('a waiting ticket filed already delegated, with no history, gets one ack however many passes one runner makes', async () => {
  const job = issue(1, { history: [], inverse: [{ type: 'blocks', from: 'id-2' }] });
  const t = setup([job, issue(2, { delegate: null, state: 'In Progress' })]);
  const srv = await t.serve();
  try {
    for (let pass = 0; pass < 5; pass++) await srv.audit();
    assert.deepEqual(
      job.comments.map((c) => c.body),
      ['Seen. Waiting to start: blocked by [ALE-2](https://linear.app/x/issue/ALE-2).'],
    );
    assert.equal(t.leads().length, 0);
  } finally {
    await srv.close();
  }
});

test('with a webhook, a pass reads only the waiting tickets that changed, and each lead starts with the events it waited on', async () => {
  const blocked = { inverse: [{ type: 'blocks', from: 'id-3' }] };
  const [first, second, blocker] = [issue(1, blocked), issue(2, blocked), issue(3, { delegate: null })];
  const t = setup([first, second, blocker]);
  const srv = await t.serve();
  try {
    await srv.audit();
    await srv.audit();
    t.eventReads.length = 0;
    await srv.audit();
    await srv.post({ type: 'Issue', data: { id: 'id-3' } });
    assert.deepEqual(t.eventReads, [], 'neither ticket changed, so neither is read');
    second.comments.push({ id: 'c1', body: 'Use the blue icon.', createdAt: later(), user: { name: ALEX } });
    await srv.audit();
    assert.deepEqual(t.eventReads, [['id-2']], 'the ticket with the new comment, and not the other');
    await srv.audit();
    await srv.audit();
    const reads = t.eventReads.length;
    blocker.state = 'Done';
    await srv.post({ type: 'Issue', data: { id: 'id-3' } });
    assert.equal(t.eventReads.length, reads, 'the starts read nothing again');
    const inputs = t.leads().map((l) => l.input);
    assert.equal(inputs.length, 2);
    assert.match(inputs[0]!, /Issue ALE-1:[\s\S]*- \S+ ALE-1: Alex Example delegated it to runner test\n/);
    assert.match(
      inputs[1]!,
      /Issue ALE-2:[\s\S]*- \S+ ALE-2: Alex Example delegated it to runner test\n- \S+ ALE-2: Alex Example commented: Use the blue icon\.\n/,
    );
    assert.deepEqual(
      [first, second].map((job) => job.comments.filter((c) => c.body.startsWith('Seen.')).map((c) => c.parentId)),
      [[undefined], [undefined, 'c1']],
      'one reply for each event that waited, however many passes',
    );
    assert.equal(second.comments.find((c) => c.id === 'c1')!.reactions!.length, 1, 'and one 👀');
  } finally {
    await srv.close();
  }
});

test('a webhook for a ticket or its sub-issue reads the ticket again, so a lead starts with a waiting comment as Alex last edited it', async () => {
  const job = issue(1, { inverse: [{ type: 'blocks', from: 'id-2' }] });
  const blocker = issue(2, { delegate: null });
  const sub = issue(50, { parent: 'id-1', delegate: null, labels: [], createdAt: '2026-01-01T00:00:02Z', history: [] });
  const t = setup([job, blocker, sub]);
  const mine = { id: 'c1', body: 'Use the blue icon.', createdAt: later(), user: { name: ALEX } };
  const subs = { id: 'c2', body: 'Make it square.', createdAt: later(), user: { name: ALEX } };
  job.comments.push(mine);
  sub.comments.push(subs);
  const srv = await t.serve();
  try {
    await srv.audit();
    await srv.audit();
    t.eventReads.length = 0;
    mine.body = 'Use the red icon.';
    await srv.post({ type: 'Comment', action: 'update', data: { id: 'c1', issueId: 'id-1' } });
    assert.deepEqual(t.eventReads, [['id-1', 'id-50']]);
    subs.body = 'Make it round.';
    await srv.post({ type: 'Comment', action: 'update', data: { id: 'c2', issueId: 'id-50' } });
    assert.deepEqual(t.eventReads, [
      ['id-1', 'id-50'],
      ['id-1', 'id-50'],
    ]);
    blocker.state = 'Done';
    await srv.post({ type: 'Issue', data: { id: 'id-2' } });
    assert.equal(t.eventReads.length, 2, 'the webhook names the blocker, so the ticket it blocks is not read again');
    assert.equal(t.leads().length, 1);
    assert.match(t.leads()[0]!.input, /commented: Use the red icon\.\n[\s\S]*commented: Make it round\.\n/);
    assert.doesNotMatch(t.leads()[0]!.input, /blue|square/);
  } finally {
    await srv.close();
  }
});

test('a sub-issue moved off a waiting ticket takes its events with it', async () => {
  const job = issue(1, { inverse: [{ type: 'blocks', from: 'id-2' }] });
  const blocker = issue(2, { delegate: null });
  const sub = issue(50, { parent: 'id-1', delegate: null, labels: [], createdAt: '2026-01-01T00:00:02Z', history: [] });
  const t = setup([job, blocker, sub]);
  sub.comments.push({ id: 'c1', body: 'Make it square.', createdAt: later(), user: { name: ALEX } });
  job.comments.push({ id: 'c2', body: 'Use the blue icon.', createdAt: later(), user: { name: ALEX } });
  const srv = await t.serve();
  try {
    await srv.audit();
    await srv.audit();
    sub.parent = null;
    blocker.state = 'Done';
    await srv.post({ type: 'Issue', data: { id: 'id-2' } });
    assert.equal(t.leads().length, 1);
    assert.match(t.leads()[0]!.input, /commented: Use the blue icon\.\n/);
    assert.doesNotMatch(t.leads()[0]!.input, /square/);
  } finally {
    await srv.close();
  }
});

test('a ticket with a Start at line starts no lead before its time and gets one reply naming it; the first pass at its time starts it', async (c) => {
  const job = issue(1, { history: [], description: 'Check the release.\n\nStart at: 2999-01-01 09:00' });
  const t = setup([job]);
  const before = clock.ms;
  c.after(() => clock.set(before));
  const srv = await t.serve();
  try {
    await srv.post({ type: 'Issue', data: { id: 'id-1' } });
    for (let pass = 0; pass < 3; pass++) await srv.audit();
    clock.set(new Date(2999, 0, 1, 8, 59).getTime());
    await srv.audit();
    assert.equal(t.leads().length, 0, 'one minute before its time');
    assert.equal(job.state, 'Todo');
    assert.equal(job.comments.length, 1);
    assert.match(job.comments[0]!.body, /^Seen\. Waiting to start: scheduled to start at Jan 1, 2999, 9:00 AM \S+\.$/);
    clock.set(new Date(2999, 0, 1, 9, 0).getTime());
    await srv.audit();
    assert.equal(t.leads().length, 1, 'at its time');
    assert.equal(job.state, 'In Progress');
    assert.match(t.leads()[0]!.input, /Events since your last start:\n- 2026-01-01T00:00:00Z The ticket was filed\.\n/);
  } finally {
    await srv.close();
  }
});

test('a Start at line the runner cannot read starts no lead and the reply gives the format; Alex fixing the line starts it', async () => {
  const job = issue(1, { description: 'Check the release.\n\nStart at: tomorrow 9am' });
  const t = setup([job]);
  await t.run('--once');
  await t.run('--once');
  assert.equal(t.leads().length, 0);
  assert.deepEqual(
    job.comments.map((c) => c.body),
    [
      "Seen. Waiting to start: its `Start at:` line is not a time the runner can read; write `Start at: 2026-12-01 09:00`, or `Start at: 2026-12-01` for the start of that day, in the runner Mac's local time.",
    ],
  );
  job.description = 'Check the release.\n\nStart at: 2026-01-01 09:00';
  job.history.push({ createdAt: later(), actor: { name: ALEX }, updatedDescription: true });
  await t.run('--once');
  assert.equal(t.leads().length, 1);
});

test('a Todo ticket with an open blocker past the 50 relations the runner reads waits and says why', async () => {
  const related = Array.from({ length: 50 }, (_, k) => ({ type: 'related', from: `id-${k + 10}` }));
  const job = issue(1, { inverse: [...related, { type: 'blocks', from: 'id-2' }] });
  const t = setup([
    job,
    issue(2, { delegate: null, state: 'In Progress' }),
    ...related.map((_, k) => issue(k + 10, { delegate: null, state: 'Done' })),
  ]);
  await t.run('--once');
  await t.run('--once');
  assert.equal(t.leads().length, 0);
  assert.deepEqual(
    job.comments.map((c) => c.body),
    [
      'Seen. Waiting to start: over 50 issues relate to it, more than the runner reads, so it cannot tell whether a blocker is open.',
    ],
  );
});

test('a webhook for a blocker that turned Done starts the ticket it blocks', async () => {
  const blocker = issue(2, { delegate: null, state: 'In Progress' });
  const job = issue(1, { inverse: [{ type: 'blocks', from: 'id-2' }] });
  const t = setup([job, blocker]);
  const srv = await t.serve();
  try {
    await srv.post({ type: 'Issue', data: { id: 'id-2' } });
    assert.equal(t.leads().length, 0);
    blocker.state = 'Done';
    await srv.post({ type: 'Issue', data: { id: 'id-2' } });
    assert.equal(t.leads().length, 1);
  } finally {
    await srv.close();
  }
});

test("a Canceled blocker gets one ask naming it and no lead; Alex's answer starts the lead", async () => {
  const job = issue(1, { inverse: [{ type: 'blocks', from: 'id-2' }] });
  const t = setup([job, issue(2, { delegate: null, state: 'Canceled' })]);
  await t.run('--once');
  await t.run('--once');
  await t.run('--once');
  assert.equal(t.leads().length, 0);
  assert.equal(t.asks().length, 1);
  assert.match(
    t.asks()[0]!.body,
    /^\*\*Needs @alex:\*\* blocker \[ALE-2\]\(https:\/\/linear\.app\/x\/issue\/ALE-2\) was canceled, so this work may no longer make sense\./,
  );
  assert.equal(job.assignee, ALEX, 'the ask assigns him');
  assert.equal(job.state, 'Todo');
  job.comments.push({ id: 'a1', body: 'Still do it.', createdAt: later(), user: { name: ALEX } });
  await t.run('--once');
  assert.equal(t.leads().length, 1);
  assert.match(t.leads()[0]!.input, /Alex Example commented: Still do it\./);
  assert.equal(t.asks().length, 1);
});

test('a ticket moved back to Todo behind an open blocker waits after its lead saw the move and exited, and starts once when the blocker is Done', async () => {
  const blocker = issue(2, { delegate: null, state: 'In Progress' });
  const job = issue(1);
  const t = setup([job, blocker]);
  const agent = path.join(t.root, 'agent');
  process.env.PI_CODING_AGENT_DIR = agent;
  const srv = await t.serve();
  try {
    await srv.audit();
    assert.equal(t.leads().length, 1);
    t.setLive('ALE-1');
    job.state = 'Todo';
    job.inverse = [{ type: 'blocks', from: 'id-2' }];
    job.history.push({ createdAt: later(), actor: { name: ALEX }, toState: { name: 'Todo' } });
    await srv.post({ type: 'Issue', data: { id: 'id-1' } });
    const typed = t
      .tmux()
      .filter((a) => a[0] === 'send-keys')
      .map((a) => a.at(-1)!);
    assert.match(typed[0]!, /Todo/, 'the live lead got the move');
    leadLog(agent, t.dirOf(1), [typed[0]!]);
    t.setLive();
    for (let pass = 0; pass < 3; pass++) await srv.audit();
    assert.equal(t.asks().length, 0, 'no ask while the blocker is open');
    assert.equal(t.leads().length, 1, 'no lead while the blocker is open');
    assert.equal(job.state, 'Todo');
    assert.deepEqual(
      job.comments.filter((c) => c.body.startsWith('Seen.')).map((c) => c.body),
      ['Seen. Waiting to start: blocked by [ALE-2](https://linear.app/x/issue/ALE-2).'],
    );
    blocker.state = 'Done';
    await srv.post({ type: 'Issue', data: { id: 'id-2' } });
    assert.equal(t.leads().length, 2, 'the blocker reaching Done starts the lead');
    assert.equal(job.state, 'In Progress');
    assert.match(
      t.leads()[1]!.input,
      /Events since your last start:\n- \S+ The ticket is back in Todo, and nothing holds it now\.\n\n/,
    );
    for (let pass = 0; pass < 2; pass++) await srv.audit();
    assert.equal(t.leads().length, 2, 'it starts once');
    assert.equal(t.asks().length, 1, 'a started ticket whose lead exits with nothing handed in still asks');
    assert.ok(
      !t.printed.logs.some((l) => l.startsWith('missed: ALE-1') && l.includes('back in Todo')),
      t.printed.logs.join('\n'),
    );
  } finally {
    await srv.close();
    delete process.env.PI_CODING_AGENT_DIR;
  }
});

test('two screen tickets start together, and running.json lists the running leads with the screen flag', async () => {
  const screen = 'Make it work.\nNeeds: screen';
  const t = setup([issue(1, { description: screen }), issue(2, { description: screen }), issue(3)], { maxLeads: 3 });
  const list = () =>
    JSON.parse(readFileSync(path.join(t.config.worktreeRoot, 'running.json'), 'utf8')) as {
      key: string;
      needsScreen: boolean;
      worktree: string;
    }[];
  await t.run('--once');
  assert.deepEqual(
    t.leads().map((l) => /Issue (ALE-\d)/.exec(l.input)![1]),
    ['ALE-1', 'ALE-2', 'ALE-3'],
  );
  assert.deepEqual(
    list().map((r) => [r.key, r.needsScreen]),
    [
      ['ALE-1', true],
      ['ALE-2', true],
      ['ALE-3', false],
    ],
  );
  assert.equal(list()[0]!.worktree, t.dirOf(1));
  const third = t.leads()[2]!.input;
  assert.match(third, /running\.json/);
  assert.match(third, /- ALE-1: .*Needs: screen\)/);
  assert.match(third, /- ALE-2: /);
  assert.match(t.leads()[0]!.input, /Other leads running now.*\n- none/);
  t.setLive('ALE-2', 'ALE-3');
  await t.run('--once');
  assert.deepEqual(
    list().map((r) => r.key),
    ['ALE-2', 'ALE-3'],
    'a finished lead drops off the list',
  );
});

test('an ack to a reply in a thread goes to the thread root', async () => {
  const job = issue(1);
  const other = issue(2, { delegate: null });
  const t = setup([job, other], { maxLeads: 1 });
  await t.run('--once');
  other.delegate = RUNNER;
  t.setLive('ALE-2');
  mkdirSync(t.dirOf(2), { recursive: true });
  job.comments.push({ id: 'root', body: 'Is CI green?', createdAt: '2026-01-01T00:00:02Z', user: { name: RUNNER } });
  job.comments.push({ id: 'h2', body: 'And green.', createdAt: later(), user: { name: 'Alex' }, parentId: 'root' });
  await t.run('--once');
  assert.deepEqual(
    job.comments.filter((c) => c.body.startsWith('Seen.')).map((c) => c.parentId),
    ['root'],
  );
});

test('each later Alex move gets its own ack, his own "Seen." does not suppress one, and acks are not events', async () => {
  const job = issue(1);
  const other = issue(2, { delegate: null });
  const t = setup([job, other], { maxLeads: 1 });
  const acks = () => job.comments.filter((c) => c.user?.name === RUNNER && c.body.startsWith('Seen.')).length;
  await t.run('--once');
  other.delegate = RUNNER;
  t.setLive('ALE-2');
  mkdirSync(t.dirOf(2), { recursive: true });
  job.comments.push({ id: 'h1', body: 'Use the blue icon.', createdAt: later(), user: { name: 'Alex' } });
  await t.run('--once');
  assert.equal(acks(), 1);
  job.comments.push({ id: 'h2', body: 'Seen. Also make it round.', createdAt: later(), user: { name: 'Alex' } });
  await t.run('--once');
  await t.run('--once');
  assert.equal(acks(), 2, 'a later comment gets a fresh ack, even when it says "Seen."');
  t.setLive();
  await t.run('--once');
  const input = t.leads().find((l) => l.input.includes('Issue ALE-1') && l.input.includes('blue'))!.input;
  assert.doesNotMatch(input, /Waiting to start/, "the runner's acks are not events");
});

test('the ticket whose oldest unseen event is oldest starts first', async () => {
  const one = issue(1);
  const two = issue(2);
  const t = setup([one, two, issue(3)], { maxLeads: 3 });
  await t.run('--once');
  const now = clock.pass(1);
  two.comments.push({ id: 'h2', body: 'First.', createdAt: new Date(now).toISOString(), user: { name: ALEX } });
  one.comments.push({ id: 'h1', body: 'Second.', createdAt: new Date(now + 1).toISOString(), user: { name: ALEX } });
  t.setLive('ALE-3');
  t.config.maxLeads = 2;
  await t.run('--once');
  assert.deepEqual(
    t
      .leads()
      .slice(3)
      .map((l) => /Issue (ALE-\d)/.exec(l.input)![1]),
    ['ALE-2'],
  );
});

test('with one slot free the ticket with the highest Linear priority starts first; no priority counts as Medium, and the oldest goes first within a priority', async () => {
  const t = setup(
    [
      issue(1, { priority: 4 }),
      issue(2),
      issue(3, { priority: 2 }),
      issue(4, { priority: 3 }),
      issue(5, { priority: 1 }),
    ],
    { maxLeads: 1 },
  );
  for (let pass = 0; pass < 5; pass++) await t.run('--once');
  assert.deepEqual(
    t.leads().map((l) => /Issue (ALE-\d)/.exec(l.input)![1]),
    ['ALE-5', 'ALE-3', 'ALE-2', 'ALE-4', 'ALE-1'],
    'Urgent, High, none and Medium oldest first, Low',
  );
});

test('a webhook about a waiting ticket starts the ticket at the head of the queue, not the one it names', async () => {
  const t = setup([issue(1, { priority: 4 }), issue(2, { priority: 2 })], { maxLeads: 1 });
  const srv = await t.serve();
  try {
    await srv.post({ type: 'Issue', data: { id: 'id-1' } });
    assert.deepEqual(
      t.leads().map((l) => /Issue (ALE-\d)/.exec(l.input)![1]),
      ['ALE-2'],
    );
    assert.ok(t.printed.logs.includes('Not starting ALE-1 yet: all 1 lead slots are busy (1 lead)'));
  } finally {
    await srv.close();
  }
});

test('with a webhook, the heartbeat that finds a lead gone gives its slot to the head of the queue', async () => {
  const first = issue(1);
  const t = setup([first], { maxLeads: 1 });
  await t.run('--once');
  t.setLive('ALE-1');
  t.tag('ALE-1');
  t.addIssue(issue(2, { priority: 4 }));
  t.addIssue(issue(3, { priority: 2 }));
  const srv = await t.serve();
  try {
    await srv.audit();
    assert.equal(t.leads().length, 1, 'both wait while the one slot is busy');
    first.state = 'Done';
    t.setLive();
    await srv.heartbeat();
    assert.deepEqual(
      t.leads().map((l) => /Issue (ALE-\d)/.exec(l.input)![1]),
      ['ALE-1', 'ALE-3'],
      'within one heartbeat, not the backup poll',
    );
  } finally {
    await srv.close();
  }
});

test('a Low Todo ticket takes the last free slot when every higher ticket has started or is blocked', async () => {
  const low = issue(3, { priority: 4 });
  const blocked = issue(2, { priority: 2, inverse: [{ type: 'blocks', from: 'id-1' }] });
  const t = setup([low, blocked, issue(1)], { maxLeads: 2 });
  await t.run('--once');
  assert.deepEqual(
    t.leads().map((l) => /Issue (ALE-\d)/.exec(l.input)![1]),
    ['ALE-1', 'ALE-3'],
  );
  assert.equal(blocked.state, 'Todo');
});

test('a ticket with an event goes before a quiet ticket ahead of it in Linear order', async () => {
  const busy = issue(2);
  const t = setup([issue(1), busy]);
  await t.run('--once');
  await t.run('--once');
  busy.comments.push({ id: 'h1', body: 'One more thing.', createdAt: later(), user: { name: ALEX } });
  await t.run('--dry-run');
  assert.deepEqual(
    t.printed.logs.filter((l) => /^ALE-\d: /.test(l)),
    ['ALE-2: start', 'ALE-1: wait'],
  );
});

const started = (t: ReturnType<typeof setup>) => t.leads().map((l) => /Issue (ALE-\d)/.exec(l.input)![1]);

test('with over 8 GB of swap in use no lead starts, and three start in one pass once swap is low', async () => {
  const jobs = [issue(1), issue(2), issue(3)];
  const t = setup(jobs, { maxLeads: 4 });
  t.setSwapMBPerRead(11500);
  await t.run('--once');
  assert.deepEqual(started(t), []);
  assert.equal(jobs[0]!.state, 'Todo');
  assert.ok(t.printed.logs.includes('Not starting ALE-1 yet: the Mac uses 11,500 MB of swap, over the 8,192 MB limit'));
  assert.deepEqual(
    jobs[0]!.comments.map((c) => c.body),
    ['Seen. Waiting to start: the Mac uses 11,500 MB of swap, over the 8,192 MB limit.'],
  );
  t.setSwapMBPerRead(1000);
  await t.run('--once');
  assert.deepEqual(started(t), ['ALE-1', 'ALE-2', 'ALE-3']);
});

test('with over 4 GB of swap in use a pass starts one lead, and the next pass the next', async () => {
  const t = setup([issue(1), issue(2), issue(3)], { maxLeads: 4 });
  t.setSwapMBPerRead(5000);
  await t.run('--once');
  assert.deepEqual(started(t), ['ALE-1']);
  assert.ok(
    t.printed.logs.includes(
      'Not starting ALE-2 yet: the Mac uses 5,000 MB of swap, over 4,096 MB, so the runner starts one lead a pass and started one already',
    ),
  );
  t.setLive('ALE-1');
  await t.run('--once');
  assert.deepEqual(started(t), ['ALE-1', 'ALE-2']);
});

test('a pass reads swap again before each start, so swap a start adds holds the next one', async () => {
  const t = setup([issue(1), issue(2), issue(3)], { maxLeads: 4 });
  t.setSwapMBPerRead(1000, 3000, 9000);
  await t.run('--once');
  assert.deepEqual(started(t), ['ALE-1', 'ALE-2']);
  assert.ok(t.printed.logs.includes('Not starting ALE-3 yet: the Mac uses 9,000 MB of swap, over the 8,192 MB limit'));
});

test('while the backpressure file exists no lead starts, and the reply quotes its first line', async () => {
  const job = issue(1);
  const t = setup([job]);
  t.slowDown('swap-ins ran 820,000 pages a minute for 5 minutes\ntop: node 3.1 GB (ALE-1101)');
  await t.run('--once');
  assert.deepEqual(started(t), []);
  assert.deepEqual(
    job.comments.map((c) => c.body),
    ['Seen. Waiting to start: the Mac is slowed down: swap-ins ran 820,000 pages a minute for 5 minutes.'],
  );
  t.slowDown('');
  await t.run('--once');
  assert.deepEqual(started(t), [], 'an empty backpressure file holds starts too');
  assert.ok(
    t.printed.logs.some((l) => /^Not starting ALE-1 yet: the Mac is slowed down: \S+backpressure exists$/.test(l)),
  );
  t.slowDown(null);
  await t.run('--once');
  assert.deepEqual(started(t), ['ALE-1']);
});

test('startBlock enforces lead slots, backpressure and swap in use', () => {
  const held = (lead: number, subLead = 0, reviewer = 0) => ({ lead, 'sub-lead': subLead, reviewer });
  const base = { held: held(0), maxLeads: 2, swapMB: 8192, started: 0 };
  assert.equal(startBlock(base), null);
  assert.equal(startBlock({ ...base, held: held(2) }), 'all 2 lead slots are busy (2 leads)');
  assert.equal(
    startBlock({ ...base, held: held(1, 1) }),
    'all 2 lead slots are busy (1 lead, 1 sub-lead)',
    'a sub-lead holds a slot',
  );
  assert.equal(
    startBlock({ ...base, maxLeads: 4, held: held(1, 2, 1) }),
    'all 4 lead slots are busy (1 lead, 2 sub-leads, 1 reviewer)',
  );
  assert.equal(
    startBlock({ ...base, maxLeads: 4, held: held(1, 2) }),
    null,
    'a lead and its two sub-leads leave one of four slots',
  );
  assert.match(startBlock({ ...base, swapMB: 8193 }) ?? '', /uses 8,193 MB of swap, over the 8,192 MB limit/);
  assert.match(
    startBlock({ ...base, swapMB: 0, slowed: 'swap-ins ran high' }) ?? '',
    /^the Mac is slowed down: swap-ins ran high$/,
  );
  assert.equal(
    startBlock({ ...base, swapMB: 4096, started: 1 }),
    null,
    'at 4 GB or less a pass may start more than one',
  );
});
