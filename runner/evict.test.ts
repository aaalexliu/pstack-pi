import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, test } from 'node:test';
import { sessionFolder } from './sessions.ts';
import { stateFiles } from './state-files.ts';
import { ALEX, clock, type FakeIssue, IDLE, issue, later, sessionLog, setup, TOOL_CALL } from '../tests/fake-runner.ts';

const LOW = 4;
const MEDIUM = 3;
const HIGH = 2;
const URGENT = 1;
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const CARRY_ON = 'Runner: you keep your lead slot after all. Carry on with the ticket.';

let close = async () => {};
afterEach(async () => {
  await close();
  delete process.env.PI_CODING_AGENT_DIR;
});

async function fullOfLeads(...leads: FakeIssue[]) {
  const t = setup(leads, { maxLeads: leads.length });
  const agent = (process.env.PI_CODING_AGENT_DIR = mkdtempSync(path.join(os.tmpdir(), 'evict-agent-')));
  writeFileSync(path.join(t.root, 'live-on-start'), '');
  const srv = await t.serve();
  close = srv.close;
  await srv.audit();
  t.startedAt(Object.fromEntries(leads.map((l, i) => [l.identifier, clock.ms / 1000 - 60 + i])));
  const number = (l: FakeIssue) => Number(l.identifier.slice(4));
  for (const l of leads) stateFiles.pane.write(`%${number(l)}`, { dir: t.dirOf(number(l)) });
  const session = (n: number) => readFileSync(path.join(t.dirOf(n), '.runner', 'session-id'), 'utf8');
  const typed = (n: number) =>
    t
      .tmux()
      .filter((a) => a[0] === 'send-keys' && a[2] === `%${n}` && a.at(-1) !== 'Enter')
      .map((a) => a.at(-1)!);
  return {
    ...t,
    srv,
    agent,
    session,
    typed,
    started: (n: number) => t.leads().filter((l) => l.session === session(n)),
    status: (n: number) => t.issue(`ALE-${n}`)!.comments.find((c) => c.body.startsWith('**Runner:**'))!.body,
    log: (n: number, last: object, compacted = false) => {
      const folder = sessionFolder(realpathSync(t.dirOf(n)));
      mkdirSync(folder, { recursive: true });
      const file = path.join(folder, `2026_${session(n)}.jsonl`);
      const read = typed(n)
        .filter((text) => text !== '/compact')
        .map((text) => ({ type: 'message', message: { role: 'user', content: [{ type: 'text', text }] } }));
      const summary = { type: 'compaction', timestamp: new Date(clock.ms).toISOString(), summary: '## Goal' };
      const entries = [...read, { type: 'message', message: last }, ...(compacted ? [summary] : [])];
      writeFileSync(file, entries.map((e) => `${JSON.stringify(e)}\n`).join(''));
      utimesSync(file, clock.ms / 1000, clock.ms / 1000);
    },
    file: async (x: FakeIssue) => {
      t.addIssue(x);
      await srv.post({ type: 'Issue', data: { id: x.id } });
    },
    beatAfter: async (ms: number) => {
      clock.pass(ms);
      await srv.heartbeat();
    },
  };
}

const low = (n: number) => issue(n, { priority: LOW });

test('a waiting High ticket gets the slot of the Low lead that started last: the lead is asked, compacted once idle and put back in Todo, and the same session resumes in its turn', async () => {
  const t = await fullOfLeads(low(1), low(2));
  await t.file(issue(3, { priority: HIGH }));
  assert.equal(t.typed(1).length, 0, 'one lead at a time');
  assert.equal(t.typed(2).length, 1);
  assert.match(t.typed(2)[0]!, /^Runner: ALE-3 is waiting for a lead slot.* Commit, push, comment .* end your turn\./);
  assert.match(t.status(2), /Asked to stop and give its slot to ALE-3/);

  t.log(2, TOOL_CALL);
  await t.beatAfter(2 * MINUTE);
  assert.equal(t.typed(2).length, 1, 'a step in flight is left to finish');
  t.log(2, IDLE);
  await t.beatAfter(10 * SECOND);
  assert.equal(t.typed(2).length, 1, 'a pause of seconds is not idle yet');
  await t.beatAfter(30 * SECOND);
  assert.deepEqual(t.typed(2).slice(1), ['/compact']);

  await t.beatAfter(MINUTE);
  assert.equal(t.issue('ALE-2')!.state, 'In Progress', 'it waits for the summary');
  t.log(2, IDLE, true);
  await t.beatAfter(30 * SECOND);
  assert.equal(t.issue('ALE-2')!.state, 'Todo');
  assert.match(t.status(2), /Lead stopped to give its slot to ALE-3/);

  await t.beatAfter(30 * SECOND);
  assert.equal(t.issue('ALE-3')!.state, 'In Progress');
  assert.equal(t.started(3).length, 1);
  assert.equal(t.started(2).length, 1, 'no slot for the Low ticket yet');
  assert.equal(t.typed(1).length, 0);

  t.issue('ALE-3')!.state = 'Done';
  await t.srv.audit();
  await t.srv.audit();
  assert.equal(t.started(2).length, 2, 'the same session');
  assert.equal(t.issue('ALE-2')!.state, 'In Progress');
  assert.equal(t.asks('id-2').length, 0);
});

test('a lead still busy after 15 minutes is told to carry on, is not asked again, and the High ticket waits for a slot', async () => {
  const t = await fullOfLeads(low(1), low(2));
  await t.file(issue(3, { priority: URGENT }));
  t.log(2, IDLE);
  sessionLog(t.agent, realpathSync(t.dirOf(2)), 'reviewer', 0, TOOL_CALL);
  await t.beatAfter(14 * MINUTE);
  assert.equal(t.typed(2).length, 1, 'its reviewer still works, and no stall nudge breaks in');
  await t.beatAfter(MINUTE);
  assert.deepEqual(t.typed(2).slice(1), [CARRY_ON]);
  assert.match(t.status(2), /It keeps its slot: it could not stop in time for ALE-3/);
  await t.srv.audit();
  assert.deepEqual([t.typed(1).length, t.typed(2).length], [0, 2]);
  t.setLive('ALE-2');
  await t.srv.heartbeat();
  assert.equal(t.started(3).length, 1);
});

test('a lead with no summary 15 minutes after /compact keeps its slot, since it would resume cold', async () => {
  const t = await fullOfLeads(low(1));
  await t.file(issue(2, { priority: HIGH }));
  t.log(1, IDLE);
  await t.beatAfter(MINUTE);
  await t.beatAfter(15 * MINUTE);
  assert.deepEqual(t.typed(1).slice(1), ['/compact', CARRY_ON]);
  await t.srv.audit();
  assert.deepEqual([t.issue('ALE-1')!.state, t.issue('ALE-2')!.state], ['In Progress', 'Todo']);
});

test('no lead is asked while the Mac itself holds starts back, by backpressure or swap; once it clears, one is', async () => {
  const t = await fullOfLeads(low(1));
  t.slowDown('swap-ins ran high');
  await t.file(issue(2, { priority: HIGH }));
  assert.equal(t.typed(1).length, 0);
  t.slowDown(null);
  t.setSwapMBPerRead(9000);
  await t.srv.audit();
  assert.equal(t.typed(1).length, 0);
  t.setSwapMBPerRead(0);
  await t.srv.audit();
  assert.equal(t.typed(1).length, 1);
});

test('a lead that exits after the ask goes back to Todo, with no ask to Alex', async () => {
  const t = await fullOfLeads(low(1));
  await t.file(issue(2, { priority: HIGH }));
  t.setLive();
  await t.srv.heartbeat();
  assert.equal(t.started(2).length, 1);
  assert.equal(t.issue('ALE-1')!.state, 'Todo');
  assert.equal(t.asks('id-1').length, 0);
});

for (const [why, change] of [
  ['another lead ends and the High ticket starts', (t) => t.setLive('ALE-2')],
  ['its own ticket is raised to Medium', (t) => void (t.issue('ALE-2')!.priority = MEDIUM)],
  ['the Mac is slowed down, so the High ticket could not start', (t) => t.slowDown('swap-ins ran high')],
  ['the High ticket is canceled', (t) => void (t.issue('ALE-3')!.state = 'Canceled')],
] as [string, (t: Awaited<ReturnType<typeof fullOfLeads>>) => void][])
  test(`the asked lead is told to carry on when ${why}`, async () => {
    const t = await fullOfLeads(low(1), low(2));
    await t.file(issue(3, { priority: HIGH }));
    t.log(2, IDLE);
    change(t);
    await t.srv.audit();
    assert.deepEqual(t.typed(2).slice(1), [CARRY_ON]);
    assert.equal(t.issue('ALE-2')!.state, 'In Progress');
  });

test('a lead a person takes over after the ask is left alone', async () => {
  const t = await fullOfLeads(low(1));
  await t.file(issue(2, { priority: HIGH }));
  t.log(1, IDLE);
  writeFileSync(path.join(t.dirOf(1), '.runner', 'takeover'), '');
  await t.beatAfter(20 * MINUTE);
  await t.srv.audit();
  assert.equal(t.typed(1).length, 1);
  assert.equal(t.issue('ALE-1')!.state, 'In Progress');
});

test('nobody is asked for a Medium ticket or a blocked High one, and no Medium, High or taken-over lead is asked for a High one', async () => {
  const t = await fullOfLeads(low(1), issue(2, { priority: MEDIUM }), issue(3, { priority: HIGH }), issue(4));
  await t.file(issue(5, { priority: MEDIUM }));
  await t.file(issue(6, { priority: HIGH, inverse: [{ type: 'blocks', from: 'id-1' }] }));
  assert.deepEqual([1, 2, 3, 4].flatMap(t.typed), []);
  writeFileSync(path.join(t.dirOf(1), '.runner', 'takeover'), '');
  await t.file(issue(7, { priority: HIGH }));
  assert.deepEqual([1, 2, 3, 4].flatMap(t.typed), []);
});

test('a comment on the Low ticket still reaches its lead after the ask, and keeps it until the lead has dealt with it', async () => {
  const t = await fullOfLeads(low(1));
  await t.file(issue(2, { priority: HIGH }));
  t.log(1, IDLE);
  t.issue('ALE-1')!.comments.push({ id: 'h1', body: 'Use plan B.', createdAt: later(), user: { name: ALEX } });
  await t.srv.post({ type: 'Comment', data: { id: 'h1', issueId: 'id-1' } });
  assert.match(t.typed(1)[1]!, /Use plan B/);
  t.log(1, TOOL_CALL);
  await t.beatAfter(MINUTE);
  assert.equal(t.typed(1).length, 2);
  t.log(1, IDLE);
  await t.beatAfter(MINUTE);
  assert.equal(t.typed(1)[2], '/compact');
});
