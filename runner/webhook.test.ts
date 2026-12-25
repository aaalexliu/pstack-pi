import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import type { IncomingMessage } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createHmac } from 'node:crypto';
import { signed } from './runner.ts';
import { saveFires } from './fire-log.ts';
import { ALEX, clock, issue, later, leadLog, RUNNER, setup } from '../tests/fake-runner.ts';

const PING = 'https://hc-ping.com/test-key/test-host-job-runner';

test('with a webhook, each backup poll that succeeds pings pingUrl once; a failed one does not', async () => {
  const t = setup([issue(1)], { pingUrl: PING });
  const srv = await t.serve();
  try {
    await srv.audit();
    assert.deepEqual(t.pings, [PING]);
    t.faults.push('NoCursor');
    t.printed.expectErrors = true;
    await srv.audit();
    assert.deepEqual(t.errorLines(), ['backup poll failed Error: Linear gave no cursor']);
    assert.deepEqual(t.pings, [PING]);
    t.faults.splice(t.faults.indexOf('NoCursor'), 1);
    await srv.audit();
    assert.deepEqual(t.pings, [PING, PING]);
  } finally {
    await srv.close();
  }
});

test('the runner writes its fires after each poll with no webhook and each backup poll with one, one that fails too, and never on --dry-run', async () => {
  const t = setup([issue(1)]);
  const fires = () => {
    const file = path.join(t.config.worktreeRoot, 'fires.json');
    if (!existsSync(file)) return null;
    const [[, counts] = []] = Object.entries(JSON.parse(readFileSync(file, 'utf8')) as Record<string, object>);
    return counts as { commentCreate: number; tmuxNewSession: number; tokenCommand: number };
  };
  await t.run('--dry-run');
  assert.equal(fires(), null);
  saveFires({ worktreeRoot: mkdtempSync(path.join(os.tmpdir(), 'job-runner-fires-')) });
  await t.run('--once');
  const first = fires()!;
  assert.equal(first.tmuxNewSession, 1, 'one lead started');
  assert.equal(first.commentCreate, 1, 'its status comment');
  const srv = await t.serve();
  try {
    t.faults.push('NoCursor');
    t.printed.expectErrors = true;
    await srv.audit();
    assert.deepEqual(t.errorLines(), ['backup poll failed Error: Linear gave no cursor']);
    assert.ok(fires()!.tokenCommand > first.tokenCommand);
  } finally {
    await srv.close();
  }
});

test('with no webhook, each poll that succeeds pings pingUrl; a failed poll and --dry-run do not', async () => {
  const t = setup([issue(1)], { pingUrl: PING });
  await t.run('--once');
  assert.deepEqual(t.pings, [PING]);
  await t.run('--dry-run');
  t.faults.push('NoCursor');
  t.printed.expectErrors = true;
  await t.run('--once');
  assert.deepEqual(t.errorLines(), ['poll failed Error: Linear gave no cursor']);
  assert.deepEqual(t.pings, [PING]);
});

test('with no pingUrl, the runner pings nothing', async () => {
  const t = setup([issue(1)]);
  await t.run('--once');
  const srv = await t.serve();
  try {
    await srv.audit();
  } finally {
    await srv.close();
  }
  assert.deepEqual(t.pings, []);
  assert.equal(t.leads().length, 1);
});

test(
  'a ping that gets a non-2xx answer, a refused connection or no answer in 10 s logs one line without the URL, and the runner carries on',
  { timeout: 60_000 },
  async () => {
    const t = setup([issue(1), issue(2)], { pingUrl: PING });
    t.printed.expectErrors = true;
    t.pingCheck.status = 500;
    const srv = await t.serve();
    try {
      await srv.audit();
    } finally {
      await srv.close();
    }
    t.pingCheck.fail = 'refused';
    await t.run('--once');
    t.pingCheck.fail = 'hang';
    await t.run('--once');
    assert.deepEqual(t.pings, [PING, PING, PING]);
    assert.deepEqual(t.printed.errors, [
      'ping failed: HTTP 500',
      'ping failed: TypeError ECONNREFUSED',
      'ping failed: TimeoutError',
    ]);
    assert.deepEqual(
      t.leads().map((l) => l.input.split(':')[0]),
      ['Issue ALE-1', 'Issue ALE-2'],
    );
  },
);

test('a webhook needs a good Linear-Signature and a webhookTimestamp within 60 s', async () => {
  const body = Buffer.from('{"type":"Issue"}');
  assert.ok(signed('s', body, createHmac('sha256', 's').update(body).digest('hex')));
  assert.ok(!signed('s', body, createHmac('sha256', 'other').update(body).digest('hex')));
  assert.ok(!signed('s', body, undefined));
  const t = setup([issue(1, { delegate: null })]);
  const srv = await t.serve();
  try {
    assert.equal(await srv.post({ type: 'Issue', data: { id: 'id-1' } }), 200);
    assert.equal(await srv.post({ type: 'Issue', data: { id: 'id-1' } }, { secret: 'wrong' }), 401);
    assert.equal(await srv.post({ type: 'Issue', data: { id: 'id-1' } }, { at: clock.ms - 61_000 }), 401);
    assert.equal(t.leads().length, 0, 'a ticket not delegated to the runner is ignored');
  } finally {
    await srv.close();
  }
});

test('a comment webhook on a sub-issue starts the parent lead with one 👀; a repeat delivery and the backup poll act on it once', async () => {
  const all = [issue(1)];
  const t = setup(all);
  await t.run('--once');
  const sub = issue(50, { parent: 'id-1', delegate: null, labels: [], createdAt: '2026-01-01T00:00:02Z', history: [] });
  all.push(sub);
  const srv = await t.serve();
  try {
    sub.comments.push({ id: 'c1', body: 'Go with plan B.', createdAt: later(), user: { name: ALEX } });
    const delivery = { type: 'Comment', action: 'create', data: { id: 'c1', issueId: 'id-50' } };
    assert.equal(await srv.post(delivery, { delivery: 'd1' }), 200);
    assert.equal(t.leads().length, 2);
    assert.match(t.leads()[1]!.input, /ALE-50: Alex Example commented: Go with plan B\./);
    assert.deepEqual(sub.comments[0]!.reactions, [{ emoji: 'eyes', user: { name: RUNNER } }]);
    assert.equal(
      await srv.post(delivery, { delivery: 'd1' }),
      200,
      'Linear retries a delivery under the same id; the pass runs again and changes nothing',
    );
    await srv.post(delivery, { delivery: 'd2' });
    await srv.audit();
    assert.equal(t.leads().length, 2);
    assert.equal(sub.comments[0]!.reactions.length, 1);
    assert.ok(!t.printed.logs.some((l) => l.startsWith('missed:')));
  } finally {
    await srv.close();
  }
});

test('with a webhook, the heartbeat sees a lead exit without finishing or asking: Alex gets one comment, never a second', async () => {
  const job = issue(1);
  const t = setup([job]);
  await t.run('--once');
  const srv = await t.serve();
  try {
    await srv.heartbeat();
    assert.equal(t.asks().length, 1, 'within one heartbeat, not the backup poll');
    assert.match(t.asks()[0]!.body, /the lead stopped with nothing handed in[\s\S]*your comment starts the lead again/);
    await srv.heartbeat();
    await srv.audit();
    assert.equal(t.asks().length, 1, 'no second comment on the next pass');
  } finally {
    await srv.close();
  }
});

test('the backup poll names an event no webhook delivered', async () => {
  const job = issue(1);
  const t = setup([job]);
  await t.run('--once');
  const srv = await t.serve();
  try {
    job.comments.push({ id: 'c1', body: 'Also the footer.', createdAt: later(), user: { name: ALEX } });
    await srv.audit();
    assert.equal(t.leads().length, 2);
    assert.ok(
      t.printed.logs.some((l) => /^missed: ALE-1 \S+ ALE-1: Alex Example commented: Also the footer\.$/.test(l)),
      t.printed.logs.join('\n'),
    );
  } finally {
    await srv.close();
  }
});

test('with no webhook secret the runner polls as before and still puts one 👀 on a comment', async () => {
  const job = issue(1);
  const t = setup([job]);
  assert.equal(t.config.webhookSecretCommand, undefined);
  await t.run('--once');
  job.comments.push({ id: 'c1', body: 'One more thing.', createdAt: later(), user: { name: ALEX } });
  await t.run('--once');
  await t.run('--once');
  assert.equal(t.leads().length, 2);
  assert.equal(job.comments.find((c) => c.id === 'c1')!.reactions!.length, 1);
  assert.ok(!t.printed.logs.some((l) => l.startsWith('missed:')));
});

const nextRequest = () =>
  new Promise<IncomingMessage>((resolve) => {
    const channel = 'http.server.request.start';
    const took = (message: unknown) => {
      unsubscribe(channel, took);
      resolve((message as { request: IncomingMessage }).request);
    };
    subscribe(channel, took);
  });

test('a client that sends part of a body and drops the socket does not stop the webhook', async () => {
  const t = setup([issue(1, { delegate: null })]);
  const srv = await t.serve();
  try {
    const { connect } = await import('node:net');
    for (let i = 0; i < 3; i++) {
      const socket = connect(srv.port, '127.0.0.1');
      await new Promise((r) => socket.once('connect', r));
      const arrived = nextRequest();
      socket.write('POST /linear HTTP/1.1\r\nHost: x\r\nContent-Length: 1000\r\n\r\n{"type":');
      const request = await arrived;
      const dropped = new Promise((r) => request.once('close', r));
      socket.destroy();
      await dropped;
    }
    assert.equal(await srv.post({ type: 'Issue', data: { id: 'id-1' } }), 200);
  } finally {
    await srv.close();
  }
});

async function liveLead() {
  const job = issue(1, { state: 'In Progress' });
  const t = setup([job]);
  const agent = path.join(t.root, 'agent');
  process.env.PI_CODING_AGENT_DIR = agent;
  await t.run('--once');
  const sub = issue(50, {
    parent: 'id-1',
    delegate: null,
    labels: [],
    title: 'Plan A or B?',
    createdAt: '2026-01-01T00:00:02Z',
    history: [],
  });
  t.addIssue(sub);
  t.setLive('ALE-1');
  sub.comments.push({
    id: 'c1',
    body: 'Go with\nplan B.',
    url: 'https://linear.app/x/issue/ALE-50#comment-c1',
    createdAt: later(),
    user: { name: ALEX },
  });
  const typed = () => t.tmux().filter((a) => a[0] === 'send-keys');
  const log = (...texts: string[]) => leadLog(agent, t.dirOf(1), texts);
  return { t, job, sub, typed, log };
}
const TYPED =
  'Linear event on ALE-1 while you run, on sub-issue ALE-50 "Plan A or B?": Alex Example commented: Go with plan B. (https://linear.app/x/issue/ALE-50#comment-c1). Read it and act on it.';

test('a comment while the lead runs is typed into its pane with no Escape, at most once a minute, and once in the lead log never again nor restarts it', async () => {
  const { t, job, sub, typed, log } = await liveLead();
  const srv = await t.serve();
  try {
    const delivery = { type: 'Comment', data: { id: 'c1', issueId: 'id-50' } };
    assert.equal(await srv.post(delivery, { delivery: 'd1' }), 200);
    assert.equal(await srv.post(delivery, { delivery: 'd2' }), 200);
    assert.deepEqual(
      typed().map((a) => a.at(-1)),
      [TYPED, 'Enter'],
      'typed once, then Enter; no Escape; not retyped within a minute',
    );
    assert.equal(sub.comments[0]!.reactions!.length, 1, 'the 👀 stays the ack');
    assert.match(job.comments.find((c) => c.body.startsWith('**Runner:**'))!.body, /Passed to the running lead/);
    assert.equal(job.comments.filter((c) => c.user?.name === RUNNER).length, 1, 'no new comment, only the status');
    log(TYPED);
    await srv.audit();
    assert.equal(typed().length, 2);
    t.setLive();
    await srv.audit();
    assert.equal(t.leads().length, 1, 'an event in the lead log does not restart the lead');
    assert.ok(!t.printed.logs.some((l) => l.startsWith('missed:')), t.printed.logs.join('\n'));
  } finally {
    await srv.close();
    delete process.env.PI_CODING_AGENT_DIR;
  }
});

test('an event swallowed by a dialog, or still queued when the lead exits, stays unanswered and starts the lead', async () => {
  const { t, typed } = await liveLead();
  try {
    await t.run('--once');
    assert.equal(typed().length, 2, 'typed, but the lead log never shows it');
    t.setLive();
    await t.run('--once');
    assert.equal(t.leads().length, 2);
    assert.match(t.leads()[1]!.input, /ALE-50: Alex Example commented: Go with\nplan B\./);
  } finally {
    delete process.env.PI_CODING_AGENT_DIR;
  }
});

test('a lead that logs a typed event and exits before the next poll is not started again for it', async () => {
  const { t, typed, log } = await liveLead();
  try {
    await t.run('--once');
    assert.equal(typed().length, 2);
    log(TYPED);
    t.setLive();
    await t.run('--once');
    assert.equal(t.leads().length, 1, "the ended lead's log shows it was answered");
  } finally {
    delete process.env.PI_CODING_AGENT_DIR;
  }
});

test('an event already in the lead log is not typed', async () => {
  const { t, typed, log } = await liveLead();
  try {
    log(TYPED);
    await t.run('--once');
    assert.equal(typed().length, 0);
    t.setLive();
    await t.run('--once');
    assert.equal(t.leads().length, 1);
  } finally {
    delete process.env.PI_CODING_AGENT_DIR;
  }
});

test('takeover skips typing; an event with no lead running still starts one', async () => {
  const job = issue(1, { state: 'In Progress' });
  const t = setup([job]);
  await t.run('--once');
  t.setLive('ALE-1');
  writeFileSync(path.join(t.dirOf(1), '.runner', 'takeover'), '');
  job.comments.push({ id: 'c1', body: 'Ship it.', createdAt: later(), user: { name: ALEX } });
  await t.run('--once');
  assert.equal(t.tmux().filter((a) => a[0] === 'send-keys').length, 0, 'Alex is at the keyboard');
  t.setLive();
  await t.run('--once');
  assert.equal(t.leads().length, 2);
  assert.match(t.leads()[1]!.input, /Alex Example commented: Ship it\./);
});

test('with a webhook, the 30 s heartbeat keeps running.json fresh between backup polls', async () => {
  const t = setup([issue(1)]);
  await t.run('--once');
  const srv = await t.serve();
  try {
    t.setLive('ALE-1');
    await srv.audit();
    const file = path.join(t.config.worktreeRoot, 'running.json');
    rmSync(file);
    await srv.heartbeat();
    assert.match(readFileSync(file, 'utf8'), /ALE-1/);
    t.setLive();
    await srv.heartbeat();
    assert.doesNotMatch(readFileSync(file, 'utf8'), /ALE-1/);
  } finally {
    await srv.close();
  }
});

test('the heartbeat finds live leads from tagged tmux sessions, after a restart and when only a webhook read another ticket', async () => {
  const t = setup([issue(1), issue(2, { delegate: null })]);
  await t.run('--once');
  t.setLive('ALE-1');
  t.tag('ALE-1');
  const file = path.join(t.config.worktreeRoot, 'running.json');
  const srv = await t.serve();
  try {
    await srv.heartbeat();
    assert.match(readFileSync(file, 'utf8'), /ALE-1/, 'a fresh runner sees the lead with no poll');
    rmSync(file);
    await srv.post({ type: 'Issue', data: { id: 'id-2' } });
    await srv.heartbeat();
    assert.match(readFileSync(file, 'utf8'), /ALE-1/, 'a webhook pass about another ticket does not drop it');
  } finally {
    await srv.close();
  }
});
