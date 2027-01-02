import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { fakeGitHub, SEEDED_COMMIT } from '../tests/fake-github.ts';
import { until } from '../tests/until.mjs';
import { ALEX, type FakeIssue, git, issue, later, RUNNER, setup } from '../tests/fake-runner.ts';

type Caller = { cwd: string; session: string };

test("ticket ask assigns Alex and posts one comment that mentions him; the runner waits and adds no ask; his reply in the ask's thread closes it", async () => {
  const job = issue(1);
  const t = setup([job]);
  await t.run('--once');
  const ask = path.join(t.root, 'ask.md');
  writeFileSync(ask, '**Needs Alex:** Plan A or B?\n\nI recommend A. Pick this if ...\n');
  const before = t.ops.length;
  assert.equal(await t.ticket(t.dirOf(1), 'ask', ask), `Posted the ask on ALE-1, mentioning ${ALEX}.`);
  assert.deepEqual(
    t.ops.slice(before).filter((op) => op === 'Update' || op === 'Comment'),
    ['Comment', 'Update'],
    'assigned once the ask is posted',
  );
  assert.equal(job.assignee, ALEX);
  assert.deepEqual(
    t.asks().map((c) => [c.body, c.user?.name]),
    [[`**Needs @alex:** Plan A or B?\n\nI recommend A. Pick this if ...`, RUNNER]],
    'his handle replaces the lead-in',
  );
  await t.run('--once');
  await t.run('--once');
  assert.equal(t.leads().length, 1, "the lead's own ask is no event");
  assert.equal(t.asks().length, 1, 'the runner adds no ask of its own');
  job.comments.push({ id: 'h1', body: 'A.', createdAt: later(), user: { name: ALEX }, parentId: t.asks()[0]!.id });
  await t.run('--once');
  assert.equal(t.leads().length, 2, 'his reply starts the lead');
  await t.run('--once');
  assert.equal(t.asks().length, 2, 'his reply closed the ask, so a lead that stops again gets a new one');
  assert.match(await t.ticket(t.dirOf(1), 'show'), /\(comment h1\):\nA\./);
  assert.equal(
    await t.ticket(t.dirOf(1), 'comment', '-', 'h1'),
    `Commented on ALE-1 in the thread of ${t.asks()[0]!.id}.`,
    "his reply is in the ask's thread",
  );
  assert.equal(job.comments.at(-1)!.parentId, t.asks()[0]!.id);
});

test('ticket ask whose post fails or is refused assigns no one, and one whose assign fails says the ask is posted', async () => {
  const job = issue(1);
  const t = setup([job]);
  await t.run('--once');
  const before = t.ops.length;
  t.faults.push('Comment');
  await assert.rejects(t.ticket(t.dirOf(1), 'ask', '-'), /injected Comment failure/);
  t.faults.push('CommentRejected');
  await assert.rejects(t.ticket(t.dirOf(1), 'ask', '-'), /Linear did not post the comment on id-1/);
  assert.deepEqual([job.assignee, t.asks().length], [null, 0], 'no assignment without the ask');
  assert.ok(!t.ops.slice(before).includes('Update'), 'no assignee write at all');
  t.faults.push('Update');
  await assert.rejects(
    t.ticket(t.dirOf(1), 'ask', '-'),
    /posted the ask, so do not ask again, but Linear did not assign Alex Example: .*injected Update failure/,
  );
  assert.deepEqual([job.assignee, t.asks().length], [null, 1]);
});

test('ticket comment posts as the runner from the worktree or a folder in it, so it never wakes the lead', async () => {
  const job = issue(1);
  const t = setup([job]);
  await t.run('--once');
  const note = path.join(t.root, 'note.md');
  writeFileSync(note, 'Start note.\n');
  assert.equal(await t.ticket(t.dirOf(1), 'comment', note), 'Commented on ALE-1.');
  assert.equal(await t.ticket(path.join(t.dirOf(1), '.runner'), 'comment', '-'), 'Commented on ALE-1.');
  assert.deepEqual(
    job.comments.filter((c) => !c.body.startsWith('**Runner:**')).map((c) => [c.body, c.user?.name]),
    [
      ['Start note.\n', RUNNER],
      ['From standard input.\n', RUNNER],
    ],
  );
  await t.run('--once');
  assert.equal(t.leads().length, 1, "a lead's own comment is no event");
});

test('ticket comment KEY posts as the runner on the ticket, a sub-issue, a follow-up it filed, a linked ticket or a key its description names, and refuses any other key', async () => {
  const other = (n: number, fields: Partial<FakeIssue> = {}) =>
    issue(n, { delegate: null, createdAt: '2026-01-09T00:00:00Z', ...fields });
  const t = setup([
    issue(1, {
      description: 'Make it work, then note the result on https://linear.app/x/issue/ALE-71/its-title.',
      inverse: [{ type: 'related', from: 'id-5' }],
    }),
    other(2),
    other(4, { inverse: [{ type: 'blocks', from: 'id-1' }] }),
    other(5),
    other(7),
    other(71),
  ]);
  await t.run('--once');
  t.addIssue(issue(50, { parent: 'id-1', delegate: null, labels: [] }));
  const followUp = (await t.ticket(t.dirOf(1), 'follow-up', 'Pack test times out', '-')).split(' ')[0]!;
  for (const key of ['ALE-50', followUp, 'ALE-4', 'ALE-5', 'ALE-71']) {
    assert.equal(await t.ticket(t.dirOf(1), 'comment', '-', key), `Commented on ${key}.`);
    assert.deepEqual(
      t.issue(key)!.comments.map((c) => [c.body, c.user?.name]),
      [['From standard input.\n', RUNNER]],
      key,
    );
  }
  const subLead = `${t.dirOf(1)}-ALE-50`;
  mkdirSync(subLead);
  assert.equal(
    await t.ticket(subLead, 'comment', '-', 'ALE-1'),
    'Commented on ALE-1.',
    'a sub-lead can still post on the ticket',
  );
  assert.equal(await t.ticket(subLead, 'comment', '-', 'ALE-4'), 'Commented on ALE-4.', 'and on a ticket linked to it');
  assert.deepEqual(
    t
      .issue('ALE-1')!
      .comments.filter((c) => !c.body.startsWith('**Runner:**'))
      .map((c) => c.body),
    ['From standard input.\n'],
  );
  for (const key of ['ALE-2', 'ALE-7', 'ALE-404']) {
    await assert.rejects(
      t.ticket(t.dirOf(1), 'comment', '-', key),
      new RegExp(`${key} is not ALE-1, one of its sub-issues, a ticket linked to it, or a key its description names`),
    );
  }
  assert.deepEqual(
    [t.issue('ALE-2')!.comments.length, t.issue('ALE-7')!.comments.length],
    [0, 0],
    'never another ticket, nor one whose key starts a key the description names',
  );
});

test("ticket comment in a sub-lead's checkout, or a folder in it, posts on its sub-issue", async () => {
  const t = setup([issue(1)]);
  await t.run('--once');
  t.addIssue(issue(50, { parent: 'id-1', delegate: null, labels: [] }));
  const subLead = `${t.dirOf(1)}-ALE-50`;
  mkdirSync(path.join(subLead, 'runner'), { recursive: true });
  assert.equal(await t.ticket(subLead, 'comment', '-'), 'Commented on ALE-50.');
  assert.equal(await t.ticket(path.join(subLead, 'runner'), 'comment', '-'), 'Commented on ALE-50.');
  assert.equal(t.issue('ALE-50')!.comments.length, 2);
  assert.equal(
    t.issue('ALE-1')!.comments.filter((c) => !c.body.startsWith('**Runner:**')).length,
    0,
    'none on the parent',
  );
});

test('ticket run outside any checkout, as in a second worktree or /tmp, finds the ticket of the Pi session that runs it; a checkout still wins', async () => {
  const t = setup([issue(1)]);
  await t.run('--once');
  t.addIssue(issue(50, { parent: 'id-1', delegate: null, labels: [] }));
  const subLead = `${t.dirOf(1)}-ALE-50`;
  mkdirSync(subLead);
  const session = (cwd: string) => {
    const file = path.join(t.root, `${path.basename(cwd)}.jsonl`);
    writeFileSync(
      file,
      `${JSON.stringify({ type: 'session', version: 3, id: 's-1', timestamp: '2026-01-02T00:00:00Z', cwd })}\n{"type":"model_change"}\n`,
    );
    return file;
  };
  const scratch = mkdtempSync(path.join(os.tmpdir(), 'job-runner-scratch-'));
  assert.equal(
    await t.ticket({ cwd: scratch, session: session(t.dirOf(1)) }, 'comment', '-'),
    'Commented on ALE-1.',
    "a lead's session",
  );
  assert.equal(
    await t.ticket({ cwd: scratch, session: session(subLead) }, 'comment', '-'),
    'Commented on ALE-50.',
    "a sub-lead's session, never its parent",
  );
  assert.equal(
    await t.ticket({ cwd: subLead, session: session(t.dirOf(1)) }, 'comment', '-'),
    'Commented on ALE-50.',
    "a sub-lead's checkout wins over the session",
  );
  await assert.rejects(
    t.ticket({ cwd: scratch, session: session(t.root) }, 'show'),
    new RegExp(
      `no \\.runner/work\\.json in ${scratch} or above it, nor in ${t.root}, where this Pi session started, or above it`,
    ),
  );
  await assert.rejects(
    t.ticket({ cwd: scratch, session: path.join(t.root, 'missing.jsonl') }, 'show'),
    /no \.runner\/work\.json in \S+ or above it; run this/,
  );
  assert.deepEqual(
    [
      t.issue('ALE-1')!.comments.filter((c) => !c.body.startsWith('**Runner:**')).length,
      t.issue('ALE-50')!.comments.length,
    ],
    [1, 2],
  );
});

test('ticket comment COMMENT ID takes a full id, its first 8 characters or its Linear link, and replies in that thread on the issue that holds it', async () => {
  const uuid = (n: number) => `${String(n).padStart(8, '0')}-aaaa-4bbb-8ccc-${String(n).padStart(12, '0')}`;
  const filler = Array.from({ length: 30 }, (_, n) => ({
    id: uuid(n + 100),
    body: `Note ${n}.`,
    createdAt: '2026-01-02T00:00:00Z',
    user: { name: ALEX },
  }));
  const t = setup([issue(1, { comments: filler })]);
  await t.run('--once');
  const root = {
    id: '5eedc0de-1111-4222-8333-444455556666',
    body: 'Proof?',
    createdAt: '2026-01-03T00:00:00Z',
    user: { name: ALEX },
  };
  const reply = {
    id: '5eedbeef-1111-4222-8333-444455556666',
    body: 'Also this.',
    createdAt: '2026-01-03T00:01:00Z',
    user: { name: ALEX },
    parentId: root.id,
  };
  t.addIssue(issue(50, { parent: 'id-1', delegate: null, labels: [], comments: [root, reply] }));
  const sub = t.issue('ALE-50')!;
  const replies = () => sub.comments.filter((c) => c.user?.name === RUNNER).map((c) => c.parentId);
  assert.equal(
    await t.ticket(t.dirOf(1), 'comment', '-', '5eedc0de'),
    `Commented on ALE-50 in the thread of ${root.id}.`,
  );
  assert.equal(await t.ticket(t.dirOf(1), 'comment', '-', root.id), `Commented on ALE-50 in the thread of ${root.id}.`);
  assert.equal(
    await t.ticket(t.dirOf(1), 'comment', '-', 'https://linear.app/x/issue/ALE-50/job-number-50#comment-5eedc0de'),
    `Commented on ALE-50 in the thread of ${root.id}.`,
  );
  assert.equal(
    await t.ticket(t.dirOf(1), 'comment', '-', '5eedbeef'),
    `Commented on ALE-50 in the thread of ${root.id}.`,
    "a reply's id names its thread",
  );
  assert.deepEqual(replies(), [root.id, root.id, root.id, root.id]);
  mkdirSync(`${t.dirOf(1)}-ALE-50`);
  assert.equal(
    await t.ticket(`${t.dirOf(1)}-ALE-50`, 'comment', '-', '00000100'),
    `Commented on ALE-1 in the thread of ${uuid(100)}.`,
    "a comment on the ticket, from a sub-lead's checkout",
  );
  await assert.rejects(
    t.ticket(t.dirOf(1), 'comment', '-', 'deadbeef'),
    /no comment on ALE-1 or its sub-issues has an id starting with deadbeef/,
  );
  await assert.rejects(t.ticket(t.dirOf(1), 'comment', '-', '5eed'), /5eed starts the ids of 2 comments/);
  assert.equal(replies().length, 4);
});

test("ticket done moves the ticket to Done, or closes one of its sub-issues, unassigning the one Linear's GitHub link assigned, and the runner then leaves it alone", async () => {
  const job = issue(1);
  const other = issue(2, { delegate: null });
  const t = setup([job, other]);
  await t.run('--once');
  const asked = issue(50, {
    parent: 'id-1',
    assignee: ALEX,
    delegate: null,
    labels: [],
    createdAt: later(),
    history: [],
  });
  t.addIssue(asked);
  assert.equal(await t.ticket(t.dirOf(1), 'done', 'ALE-50'), 'Moved ALE-50 to Done.');
  assert.deepEqual([asked.state, asked.assignee], ['Done', null], "a Done sub-issue is nobody's move");
  await assert.rejects(t.ticket(t.dirOf(1), 'done', 'ALE-2'), /ALE-2 is not ALE-1 or one of its sub-issues/);
  assert.equal(other.state, 'Todo', 'never another ticket');
  job.assignee = ALEX;
  assert.equal(await t.ticket(t.dirOf(1), 'done'), 'Moved ALE-1 to Done.');
  assert.deepEqual([job.state, job.assignee], ['Done', null]);
  await t.run('--once');
  assert.equal(t.leads().length, 1);
  assert.equal(t.asks().length, 0, 'no ask for a Done ticket');
});

test('ticket done refuses, naming the comment, while a comment leaves Alex a choice that no comment since mentions him in, and closes once one does or he replies', async () => {
  const parked = {
    id: '93c1f5e6-d04a-4a7e-9706-512cd4ef4d19',
    body: '**Done.**\n\n- **An option, not built:** it changes the server, so it is your call; say if you want a ticket.',
    createdAt: '2026-01-03T00:00:00Z',
    user: { name: RUNNER },
  };
  const job = issue(1, { comments: [parked] });
  const t = setup([job]);
  await t.run('--once');
  await assert.rejects(
    t.ticket(t.dirOf(1), 'done'),
    /^Error: comment 93c1f5e6 on ALE-1 leaves Alex Example a choice \("option, not built"\) and no comment since mentions @alex; ask him with ticket\.ts ask, then run done again$/,
  );
  for (let n = 0; n < 60; n++)
    job.comments.push({ id: `p${n}`, body: `Progress ${n}.`, createdAt: later(), user: { name: RUNNER } });
  writeFileSync(path.join(t.root, 'other.md'), 'Ask @alex-other or @alex.liu instead.\n');
  await t.ticket(t.dirOf(1), 'comment', path.join(t.root, 'other.md'));
  await assert.rejects(
    t.ticket(t.dirOf(1), 'done'),
    /comment 93c1f5e6 on ALE-1/,
    'later comments with no mention of him, past the first page of comments, do not reach him',
  );
  assert.equal(job.state, 'In Progress');
  writeFileSync(path.join(t.root, 'ask.md'), 'Build the in-place handoff? I recommend yes.\n');
  await t.ticket(t.dirOf(1), 'ask', path.join(t.root, 'ask.md'));
  assert.equal(await t.ticket(t.dirOf(1), 'done'), 'Moved ALE-1 to Done.');

  const sub = issue(50, { parent: 'id-1', delegate: null, labels: [], comments: [{ ...parked, id: 'aaaabbbb-sub' }] });
  t.addIssue(sub);
  await assert.rejects(t.ticket(t.dirOf(1), 'done', 'ALE-50'), /comment aaaabbbb on ALE-50/, 'a sub-issue too');
  sub.comments.push({ id: 'h1', body: 'No ticket, thanks.', createdAt: later(), user: { name: ALEX } });
  assert.equal(await t.ticket(t.dirOf(1), 'done', 'ALE-50'), 'Moved ALE-50 to Done.', 'his reply shows it reached him');

  const alexsOwn = issue(51, {
    parent: 'id-1',
    delegate: null,
    labels: [],
    comments: [{ id: 'h2', body: 'Your call.', createdAt: later(), user: { name: ALEX } }],
  });
  t.addIssue(alexsOwn);
  assert.equal(
    await t.ticket(t.dirOf(1), 'done', 'ALE-51'),
    'Moved ALE-51 to Done.',
    'his own words leave no choice for him',
  );
});

test('ticket done deletes the picture folders of branches whose PRs are all closed, keeps the rest, and leaves every link to a deleted picture working', async (c) => {
  const t = setup([issue(1)]);
  await t.run('--once');
  git(t.dirOf(1), 'remote', 'set-url', 'origin', 'git@github.com:acme/widget.git');
  const github = fakeGitHub(c, {
    pictures: {
      'README.md': 'about',
      'job/merged/after.png': 'merged',
      'job/closed/after.png': 'closed',
      'job/reopened/after.png': 'reopened',
      'job/no-pr-yet/after.png': 'no PR yet',
    },
    prs: {
      'job/merged': ['MERGED'],
      'job/closed': ['CLOSED'],
      'job/reopened': ['OPEN', 'CLOSED'],
      'job/new': ['OPEN'],
    },
    rival: { 'job/new/after.png': 'written at the same moment' },
  });
  assert.equal(
    await t.ticket(t.dirOf(1), 'done'),
    'Moved ALE-1 to Done. Deleted the PR pictures of job/merged, job/closed.',
  );
  assert.deepEqual(Object.keys(github.pictures()).sort(), [
    'README.md',
    'job/new/after.png',
    'job/no-pr-yet/after.png',
    'job/reopened/after.png',
  ]);
  assert.equal(
    github.filesAt(SEEDED_COMMIT)['job/merged/after.png'],
    Buffer.from('merged').toString('base64'),
    'the commit a merged PR links still holds its picture',
  );
  assert.equal(await t.ticket(t.dirOf(1), 'done'), 'Moved ALE-1 to Done.', 'nothing left to delete');
});

test('ticket done closes the ticket and says so when GitHub cannot delete the pictures', async (c) => {
  const job = issue(1);
  const t = setup([job]);
  await t.run('--once');
  git(t.dirOf(1), 'remote', 'set-url', 'origin', 'git@github.com:acme/widget.git');
  fakeGitHub(c).breakDown();
  assert.match(
    await t.ticket(t.dirOf(1), 'done'),
    /^Moved ALE-1 to Done\. Could not delete the pictures of closed PRs: /,
  );
  assert.equal(job.state, 'Done');
});

test("ticket in-review moves the lead's own ticket to In Review and keeps its assignee", async () => {
  const t = setup([issue(1, { assignee: ALEX }), issue(2)]);
  await t.run('--once');
  assert.equal(await t.ticket(t.dirOf(1), 'in-review'), 'Moved ALE-1 to In Review.');
  assert.deepEqual([t.issue('ALE-1')!.state, t.issue('ALE-1')!.assignee], ['In Review', ALEX]);
  assert.equal(t.issue('ALE-2')!.state, 'In Progress', 'never another ticket');
});

const ORIGIN = 'git@github.com:o/r.git';
function fakeGh(c: TestContext, t: ReturnType<typeof setup>, ...checkouts: string[]) {
  const bin = path.join(t.root, 'bin');
  const [log, open] = [path.join(t.root, 'gh.log'), path.join(t.root, 'open-pr')];
  mkdirSync(bin);
  writeFileSync(
    path.join(bin, 'gh'),
    `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(log)}\ncat >> ${JSON.stringify(log)}\ncase "$1 $2" in\n'pr list') cat ${JSON.stringify(open)} 2>/dev/null || echo '[]' ;;\n'pr create') echo 'Warning: 1 uncommitted change'; echo https://github.com/o/r/pull/7 ;;\nesac\n`,
    { mode: 0o755 },
  );
  for (const checkout of [t.dirOf(1), ...checkouts]) git(checkout, 'remote', 'set-url', 'origin', ORIGIN);
  const PATH = process.env.PATH;
  process.env.PATH = `${bin}:${PATH}`;
  c.after(() => {
    process.env.PATH = PATH;
  });
  return {
    openPr: (body: string) => writeFileSync(open, JSON.stringify([{ url: 'https://github.com/o/r/pull/7', body }])),
    calls: () =>
      readFileSync(log, 'utf8')
        .split('\n')
        .filter((line) => line.startsWith('pr ')),
    forget: () => rmSync(log),
  };
}

test("ticket pr opens the PR with an Ignore line for each key the branch, title and body name, so Linear's GitHub link skips it, links it as the runner to each Fixes and Part of key, and assigns no one; a rerun edits it", async (c) => {
  const t = setup([issue(1)]);
  await t.run('--once');
  t.addIssue(issue(50, { parent: 'id-1', delegate: null, labels: [] }));
  await t.ticket(t.dirOf(1), 'checkout', 'ALE-50');
  const subLead = `${t.dirOf(1)}-ALE-50`;
  const github = fakeGh(c, t, subLead);
  const pr = path.join(t.root, 'pr.md');
  writeFileSync(pr, 'Adds the command.\n\nPart of ALE-1\n');
  assert.equal(
    await t.ticket(subLead, 'pr', 'Runner: add the command', pr),
    'Opened https://github.com/o/r/pull/7, linked to ALE-1 (contributes) by the runner, so no one is assigned.',
  );
  assert.equal(
    readFileSync(path.join(t.root, 'gh.log'), 'utf8'),
    'pr list --repo git@github.com:o/r.git --head job/ale-1-job-number-1-ale-50 --state open --json url,body\nAdds the command.\n\nPart of ALE-1\n\nIgnore ALE-1\nIgnore ALE-50\npr create --repo git@github.com:o/r.git --head job/ale-1-job-number-1-ale-50 --title Runner: add the command --body-file -\nAdds the command.\n\nPart of ALE-1\n\nIgnore ALE-1\nIgnore ALE-50\n',
    'the body gh got ends with an Ignore line for each key the branch names, its sub-issue suffix too',
  );
  rmSync(path.join(t.root, 'gh.log'));
  github.openPr('Adds the command.\n\nPart of ALE-1\n\nIgnore ALE-1\nIgnore ALE-50\n');
  writeFileSync(pr, 'Adds the command.\n\nFixes [ALE-50](https://linear.app/x/issue/ALE-50)\nPart of ALE-1\n');
  assert.equal(
    await t.ticket(t.dirOf(1), 'pr', 'Runner: add the command', pr),
    'Edited https://github.com/o/r/pull/7, linked to ALE-50 (closes) and ALE-1 (contributes) by the runner, so no one is assigned.',
  );
  assert.ok(
    readFileSync(path.join(t.root, 'gh.log'), 'utf8').includes(
      'pr edit --repo git@github.com:o/r.git https://github.com/o/r/pull/7 --title Runner: add the command --body-file -\nAdds the command.\n\nFixes [ALE-50](https://linear.app/x/issue/ALE-50)\nPart of ALE-1\n\nIgnore ALE-1\nIgnore ALE-50\n',
    ),
    'a key in a link counts once',
  );
  assert.deepEqual(
    [t.issue('ALE-50')!.prs, t.issue('ALE-1')!.prs],
    [
      [{ url: 'https://github.com/o/r/pull/7', kind: 'closes' }],
      [{ url: 'https://github.com/o/r/pull/7', kind: 'contributes' }],
    ],
  );
  assert.deepEqual([t.issue('ALE-50')!.assignee, t.issue('ALE-1')!.assignee], [null, null]);

  rmSync(path.join(t.root, 'gh.log'));
  writeFileSync(
    pr,
    `Adds the command, proved.\n\nFixes ALE-50\nPart of ALE-1\nFixes ALE-1\n\nIgnore ALE-1\nIgnore ALE-50\n`,
  );
  assert.equal(
    await t.ticket(t.dirOf(1), 'pr', 'Runner: add the command', pr),
    'Edited https://github.com/o/r/pull/7, linked to ALE-50 (closes) and ALE-1 (closes) by the runner, so no one is assigned.',
  );
  assert.ok(
    readFileSync(path.join(t.root, 'gh.log'), 'utf8').includes(
      'pr edit --repo git@github.com:o/r.git https://github.com/o/r/pull/7 --title Runner: add the command --body-file -\nAdds the command, proved.\n\nFixes ALE-50\nPart of ALE-1\nFixes ALE-1\n\nIgnore ALE-1\nIgnore ALE-50\n',
    ),
    'one Ignore line per key',
  );
  assert.deepEqual(
    [t.issue('ALE-50')!.prs, t.issue('ALE-1')!.prs],
    [
      [{ url: 'https://github.com/o/r/pull/7', kind: 'closes' }],
      [{ url: 'https://github.com/o/r/pull/7', kind: 'closes' }],
    ],
    'one link per issue, and Fixes beats Part of',
  );

  rmSync(path.join(t.root, 'gh.log'));
  writeFileSync(pr, 'Adds the command.\n\nSee ALE-50.\n');
  await assert.rejects(
    t.ticket(t.dirOf(1), 'pr', 'Runner: add the command', pr),
    /the body names no issue on a `Fixes <key>` or `Part of <key>` line/,
  );
  writeFileSync(pr, 'Fixes ALE-50\nFixes ALE-2\n');
  await assert.rejects(
    t.ticket(t.dirOf(1), 'pr', 'Runner: add the command', pr),
    /ALE-2 is not ALE-1, one of its sub-issues/,
  );
  t.issue('ALE-1')!.description = 'Make it work. Related: ENG-42.';
  writeFileSync(pr, 'Fixes ALE-50\nPart of ENG-42\n');
  await assert.rejects(
    t.ticket(t.dirOf(1), 'pr', 'Runner: add the command', pr),
    /ENG-42 is not in team ALE; a PR names only ALE issues/,
    "another team's key, even one the ticket names",
  );
  assert.ok(!existsSync(path.join(t.root, 'gh.log')), 'nothing reached GitHub');
});

test('ticket pr refuses a body that shows a Linear upload as an image, which GitHub cannot load, and takes a GitHub picture, a Linear link and quoted Markdown', async (c) => {
  const t = setup([issue(1)]);
  await t.run('--once');
  const github = fakeGh(c, t);
  const pr = path.join(t.root, 'pr.md');
  const open = (shown: string) => {
    writeFileSync(pr, `${shown}\n\nPart of ALE-1\n`);
    return t.ticket(t.dirOf(1), 'pr', 'Runner: add the command', pr);
  };
  await open(
    [
      '![after](https://github.com/o/r/blob/c/after.png?raw=true) [demo.mp4](https://uploads.linear.app/org/2)',
      'Leads wrote `![after](https://uploads.linear.app/org/1)`.',
      '```',
      '![after](https://uploads.linear.app/org/1)',
      '```',
    ].join('\n'),
  );
  assert.ok(github.calls().some((call) => call.startsWith('pr create')));

  github.forget();
  for (const picture of [
    '| ![after](https://uploads.linear.app/org/1) |',
    '<img width="400" src="https://uploads.linear.app/org/1">',
  ])
    await assert.rejects(open(picture), /the body shows an uploads\.linear\.app image/);
  assert.ok(!existsSync(path.join(t.root, 'gh.log')), 'nothing reached GitHub');
});

test('ticket pr edits nothing when the new body drops an issue the open PR names, and says which branch, PR and key; --drop edits it anyway', async (c) => {
  const t = setup([issue(1)]);
  await t.run('--once');
  for (const n of [50, 51]) t.addIssue(issue(n, { parent: 'id-1', delegate: null, labels: [] }));
  const github = fakeGh(c, t);
  github.openPr('Adds the first piece.\r\n\r\nFixes [ALE-50](https://linear.app/x/issue/ALE-50)\r\nPart of ALE-1\r\n');
  const pr = path.join(t.root, 'pr.md');
  writeFileSync(pr, 'Adds the second piece, after ALE-50.\n\nFixes ALE-51\nPart of ALE-1\n');
  await assert.rejects(t.ticket(t.dirOf(1), 'pr', 'Runner: second piece', pr), (error: Error) => {
    for (const named of ['job/ale-1-job-number-1 ', 'https://github.com/o/r/pull/7', 'ALE-50', '--drop'])
      assert.ok(error.message.includes(named), `${named} in: ${error.message}`);
    assert.doesNotMatch(error.message, /ALE-51|ALE-1\b/, 'only the dropped key');
    return true;
  });
  assert.deepEqual(
    github.calls().map((call) => call.split(' ')[1]),
    ['list'],
    'the PR is unedited',
  );
  assert.deepEqual([t.issue('ALE-51')!.prs ?? [], t.issue('ALE-1')!.prs ?? []], [[], []], 'and linked to nothing new');

  assert.equal(
    await t.ticket(t.dirOf(1), 'pr', '--drop', 'Runner: second piece', pr),
    'Edited https://github.com/o/r/pull/7, linked to ALE-51 (closes) and ALE-1 (contributes) by the runner, so no one is assigned.',
  );
  assert.equal(github.calls().at(-1)!.split(' ')[1], 'edit');
});

test('ticket pr --draft opens the PR as a draft, and without it ready for review', async (c) => {
  const t = setup([issue(1)]);
  await t.run('--once');
  const github = fakeGh(c, t);
  const pr = path.join(t.root, 'pr.md');
  writeFileSync(pr, 'Adds the command.\n\nFixes ALE-1\n');
  for (const flags of [['--draft'], []]) {
    assert.match(await t.ticket(t.dirOf(1), 'pr', ...flags, 'Runner: add it', pr), /^Opened /);
    const create = github.calls().at(-1)!;
    assert.match(create, /^pr create .*--title Runner: add it /);
    assert.equal(create.split(' ').includes('--draft'), flags.length === 1);
    github.forget();
  }
});

test("ticket sub-issue files one sub-issue in the ticket's team and project, neither delegated nor assigned, and a rerun with the same title files none", async () => {
  const job = issue(1, { project: 'project-runner' });
  const t = setup([job]);
  await t.run('--once');
  const plan = path.join(t.root, 'plan.md');
  writeFileSync(plan, 'Goal: add the command.\n\nDone when: its test passes.\n');
  const key = await t.ticket(t.dirOf(1), 'sub-issue', 'Add the sub-issue command', plan);
  assert.match(key, /^ALE-\d+$/);
  const filed = t.issue(key)!;
  assert.deepEqual(
    [filed.parent, filed.team, filed.project, filed.title, filed.description, filed.delegate, filed.assignee],
    [
      'id-1',
      'ALE',
      'project-runner',
      'Add the sub-issue command',
      'Goal: add the command.\n\nDone when: its test passes.\n',
      null,
      null,
    ],
  );
  assert.equal(
    await t.ticket(t.dirOf(1), 'sub-issue', 'Add the sub-issue command', '-'),
    key,
    'a rerun prints the same key',
  );
  assert.match(
    await t.ticket(t.dirOf(1), 'show'),
    new RegExp(`\nSub-issues:\n- ${key} \\(Backlog\\): Add the sub-issue command\n\n`),
    'one sub-issue',
  );
  const other = await t.ticket(t.dirOf(1), 'sub-issue', 'Say sub-issue in the docs', plan);
  assert.notEqual(other, key);
  for (let n = 0; n < 100; n++)
    t.addIssue(issue(300 + n, { parent: 'id-1', delegate: null, labels: [], title: `Piece ${n}` }));
  const before = t.ops.length;
  assert.equal(
    await t.ticket(t.dirOf(1), 'sub-issue', 'Piece 99', plan),
    'ALE-399',
    'past the first 100 sub-issues too',
  );
  assert.ok(!t.ops.slice(before).includes('SubIssue'), 'files none');
  await t.run('--once');
  assert.equal(t.leads().length, 1, 'filing is no event, and a sub-issue gets no lead of its own');
});

test("ticket follow-up files a Todo ticket delegated to the runner, in the ticket's team and project with its repo label, Low unless a priority is named, and links it to the ticket as related; a rerun files none", async () => {
  const job = issue(1, { project: 'project-runner' });
  const t = setup([job]);
  await t.run('--once');
  const note = path.join(t.root, 'note.md');
  writeFileSync(note, '## Goal\n\nMake the pack test hold under load.\n');
  const printed = await t.ticket(t.dirOf(1), 'follow-up', 'Pack test times out under load', note);
  const key = printed.split(' ')[0]!;
  const filed = t.issue(key)!;
  assert.equal(printed, `${key} https://linear.app/x/issue/${key}`, 'it prints the key and the link');
  assert.deepEqual(
    [
      filed.state,
      filed.delegate,
      filed.assignee,
      filed.parent,
      filed.team,
      filed.project,
      filed.labels,
      filed.priority,
      filed.title,
      filed.description,
    ],
    [
      'Todo',
      RUNNER,
      null,
      null,
      'ALE',
      'project-runner',
      ['pstack-pi'],
      4,
      'Pack test times out under load',
      '## Goal\n\nMake the pack test hold under load.\n',
    ],
  );
  assert.deepEqual(job.inverse, [{ type: 'related', from: filed.id }], 'the follow-up shows which ticket it came from');
  const before = t.ops.length;
  assert.equal(
    await t.ticket(t.dirOf(1), 'follow-up', 'Pack test times out under load', '-'),
    printed,
    'a rerun prints the same key',
  );
  assert.deepEqual(t.ops.slice(before), ['FollowUpIds'], 'and files and links nothing');
  job.inverse = [];
  assert.equal(await t.ticket(t.dirOf(1), 'follow-up', 'Pack test times out under load', note), printed);
  assert.deepEqual(
    job.inverse,
    [{ type: 'related', from: filed.id }],
    'a rerun after a crash between the two writes makes the missing link',
  );
  const high = t.issue((await t.ticket(t.dirOf(1), 'follow-up', 'CI is red on main', note, 'high')).split(' ')[0]!)!;
  assert.equal(high.priority, 2);
  t.config.repos.Bao = { path: path.join(t.root, 'bao-browser'), base: 'main' };
  const elsewhere = t.issue(
    (await t.ticket(t.dirOf(1), 'follow-up', 'The Bao build warns', note, 'low', 'Bao')).split(' ')[0]!,
  )!;
  assert.deepEqual(
    [elsewhere.labels, elsewhere.project],
    [['Bao'], null],
    "another repo's follow-up gets that label and no project",
  );
  const byFolder = t.issue(
    (await t.ticket(t.dirOf(1), 'follow-up', 'The Bao lint fails', note, 'low', 'bao-browser')).split(' ')[0]!,
  )!;
  assert.deepEqual(
    [byFolder.labels, byFolder.project],
    [['Bao'], null],
    "a repo's folder name files the follow-up with that repo's label",
  );
  const calls = t.ops.length;
  await assert.rejects(t.ticket(t.dirOf(1), 'follow-up', 'Title', note, 'soon'), /^Error: usage: ticket show/);
  await assert.rejects(
    t.ticket(t.dirOf(1), 'follow-up', 'Title', note, 'low', 'Nowhere'),
    /"Nowhere" names no repo in the runner config; the repo labels, each with its folder, are pstack-pi \(repo\), Bao \(bao-browser\)/,
  );
  t.config.repos.Bao2 = { path: path.join(t.root, 'other', 'bao-browser'), base: 'main' };
  await assert.rejects(
    t.ticket(t.dirOf(1), 'follow-up', 'Title', note, 'low', 'bao-browser'),
    /"bao-browser" names more than one repo in the runner config/,
  );
  assert.equal(t.ops.length, calls, 'a bad priority or label calls Linear for nothing');
});

test('ticket edit replaces the description of the ticket or a sub-issue, or a runner comment by id, as the runner and assigning no one', async () => {
  const job = issue(1);
  const t = setup([job, issue(2, { delegate: null })]);
  await t.run('--once');
  const mine = {
    id: '5eedc0de-1111-4222-8333-444455556666',
    body: 'Counted 3.',
    createdAt: '2026-01-02T00:00:00Z',
    user: { name: RUNNER },
  };
  const alexs = {
    id: 'a1e8c0de-1111-4222-8333-444455556666',
    body: 'Counted?',
    createdAt: '2026-01-02T00:00:00Z',
    user: { name: ALEX },
  };
  const sub = issue(50, {
    parent: 'id-1',
    delegate: null,
    labels: [],
    createdAt: later(),
    history: [],
    comments: [mine, alexs],
  });
  t.addIssue(sub);
  const text = path.join(t.root, 'text.md');
  writeFileSync(text, 'Goal: count 4.\n');
  for (const key of ['ALE-1', 'ALE-50']) await t.ticket(t.dirOf(1), 'show', key);
  assert.equal(await t.ticket(t.dirOf(1), 'edit', text, 'ALE-50'), 'Replaced the description of ALE-50.');
  assert.equal(await t.ticket(t.dirOf(1), 'edit', '-', 'ALE-1'), 'Replaced the description of ALE-1.');
  assert.deepEqual(
    [sub.description, sub.assignee, job.description, job.assignee],
    ['Goal: count 4.\n', null, 'From standard input.\n', null],
  );
  for (const id of [mine.id, '5eedc0de', 'https://linear.app/x/issue/ALE-50/job-number-50#comment-5eedc0de']) {
    assert.equal(await t.ticket(t.dirOf(1), 'edit', text, id), 'Replaced comment 5eedc0de on ALE-50.');
  }
  assert.deepEqual(
    sub.comments.map((c) => [c.body, c.user?.name]),
    [
      ['Goal: count 4.\n', RUNNER],
      ['Counted?', ALEX],
    ],
    'the edit replaced the body and posted nothing',
  );
  await assert.rejects(
    t.ticket(t.dirOf(1), 'edit', text, 'a1e8c0de'),
    /comment a1e8c0de on ALE-50 is not the runner's/,
  );
  const status = job.comments.find((c) => c.body.startsWith('**Runner:**'))!;
  await assert.rejects(
    t.ticket(t.dirOf(1), 'edit', text, status.id),
    /is the runner's status comment, which only the runner edits/,
  );
  assert.match(status.body, /^\*\*Runner:\*\* Lead running/);
  await assert.rejects(
    t.ticket(t.dirOf(1), 'edit', text, 'ALE-2'),
    /ALE-2 is not ALE-1, one of its sub-issues, a ticket linked to it, or a key its description names/,
  );
  assert.deepEqual(
    [alexs.body, t.issue('ALE-2')!.description],
    ['Counted?', 'Make it work.'],
    "never someone else's comment or another ticket",
  );
  await t.run('--once');
  assert.equal(t.leads().length, 1, "a lead's own edit is no event");
});

test('ticket edit KEY replaces the description of a follow-up the lead filed or a ticket its description names, and refuses any other key', async () => {
  const other = (n: number, fields: Partial<FakeIssue> = {}) =>
    issue(n, { delegate: null, createdAt: '2026-01-09T00:00:00Z', ...fields });
  const t = setup([
    issue(1, { description: 'Then tick our row in https://linear.app/x/issue/ALE-71/rollout.' }),
    other(2),
    other(7),
    other(71, { description: '- [ ] ALE-1\n- [ ] ALE-3\n' }),
  ]);
  await t.run('--once');
  const followUp = (await t.ticket(t.dirOf(1), 'follow-up', 'Pack test times out', '-')).split(' ')[0]!;
  const text = path.join(t.root, 'text.md');
  for (const [key, fixed] of [
    [followUp, 'Pack test times out in 2 of 40 runs.\n'],
    ['ALE-71', '- [x] ALE-1\n- [ ] ALE-3\n'],
  ] as const) {
    await t.ticket(t.dirOf(1), 'show', key);
    writeFileSync(text, fixed);
    assert.equal(await t.ticket(t.dirOf(1), 'edit', text, key), `Replaced the description of ${key}.`);
    assert.deepEqual([t.issue(key)!.description, t.issue(key)!.assignee], [fixed, null], key);
  }
  for (const key of ['ALE-2', 'ALE-7']) {
    await assert.rejects(
      t.ticket(t.dirOf(1), 'edit', text, key),
      new RegExp(`${key} is not ALE-1, one of its sub-issues, a ticket linked to it, or a key its description names`),
    );
    assert.equal(
      t.issue(key)!.description,
      'Make it work.',
      `never ${key}, nor one whose key starts a key the description names`,
    );
  }
});

test('ticket edit replaces only a description the agent read with show, refuses one someone changed since, and two edits at once take turns, so neither overwrites the other', async () => {
  const job = issue(1, { description: '- [ ] row A\n- [ ] row B\n' });
  const t = setup([job]);
  await t.run('--once');
  const [a, b] = ['lead-a', 'lead-b'].map((name) => ({
    cwd: t.dirOf(1),
    session: path.join(t.root, `${name}.jsonl`),
  })) as [Caller, Caller];
  const file = (name: string, text: string) => {
    writeFileSync(path.join(t.root, name), text);
    return path.join(t.root, name);
  };
  await assert.rejects(
    t.ticket(a, 'edit', file('a.md', '- [x] row A\n- [ ] row B\n'), 'ALE-1'),
    /run ticket\.ts show ALE-1 first/,
  );
  assert.equal(job.description, '- [ ] row A\n- [ ] row B\n');
  await t.ticket(a, 'show');
  await t.ticket(b, 'show');
  const [first, second] = await Promise.allSettled([
    t.ticket(a, 'edit', path.join(t.root, 'a.md'), 'ALE-1'),
    t.ticket(b, 'edit', file('b.md', '- [ ] row A\n- [x] row B\n'), 'ALE-1'),
  ]);
  assert.deepEqual(first, { status: 'fulfilled', value: 'Replaced the description of ALE-1.' });
  assert.equal(second.status, 'rejected');
  assert.match(
    String(second.reason),
    /ALE-1's description changed since you last read it, so edit wrote nothing; run ticket\.ts show ALE-1 and edit again/,
  );
  assert.equal(job.description, '- [x] row A\n- [ ] row B\n', 'the second edit did not overwrite the first');
  assert.equal(
    await t.ticket(a, 'edit', file('a.md', '- [x] row A, 3 found\n- [ ] row B\n'), 'ALE-1'),
    'Replaced the description of ALE-1.',
    'its own edit is what it last read',
  );
  await t.ticket(b, 'show');
  assert.equal(
    await t.ticket(b, 'edit', file('b.md', '- [x] row A, 3 found\n- [x] row B\n'), 'ALE-1'),
    'Replaced the description of ALE-1.',
  );
  job.description = '- [x] row A, 3 found\n- [x] row B\n- [ ] row C, added by Alex\n';
  await assert.rejects(
    t.ticket(b, 'edit', file('b.md', '- [x] row A, 3 found\n- [x] row B, 2 found\n'), 'ALE-1'),
    /ALE-1's description changed since you last read it/,
  );
  assert.equal(job.description, '- [x] row A, 3 found\n- [x] row B\n- [ ] row C, added by Alex\n');
});

test('ticket edit waits while another process holds the edit lock, and goes on once that process is killed, with one of two waiting edits landing', async (c) => {
  const job = issue(1, { description: '- [ ] row A\n- [ ] row B\n' });
  const t = setup([job]);
  await t.run('--once');
  const [a, b] = ['lead-a', 'lead-b'].map((name) => ({
    cwd: t.dirOf(1),
    session: path.join(t.root, `${name}.jsonl`),
  })) as [Caller, Caller];
  for (const who of [a, b]) await t.ticket(who, 'show');
  const editBetweenReadAndWrite = spawn(
    process.execPath,
    [
      '-e',
      `const db = new (require('node:sqlite').DatabaseSync)(require('node:path').join(require('node:os').tmpdir(), 'job-runner-edits.sqlite')); db.exec('BEGIN EXCLUSIVE'); console.log('held'); setInterval(() => {}, 1000);`,
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  );
  await new Promise((resolve) => editBetweenReadAndWrite.stdout.once('data', resolve));
  const locks = c.mock.method(DatabaseSync.prototype, 'exec');
  const rows = { a: '- [x] row A\n- [ ] row B\n', b: '- [ ] row A\n- [x] row B\n' };
  const edits = Promise.allSettled(
    Object.entries(rows).map(([name, text]) => {
      writeFileSync(path.join(t.root, `${name}.md`), text);
      return t.ticket(name === 'a' ? a : b, 'edit', path.join(t.root, `${name}.md`), 'ALE-1');
    }),
  );
  try {
    await until(() => locks.mock.callCount() > 4);
    assert.equal(job.description, '- [ ] row A\n- [ ] row B\n', 'no edit writes while the lock is held');
  } finally {
    editBetweenReadAndWrite.kill('SIGKILL');
  }
  const results = await edits;
  const landed = results.findIndex((r) => r.status === 'fulfilled');
  assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
  assert.match(
    String((results[1 - landed] as PromiseRejectedResult).reason),
    /changed since you last read it, so edit wrote nothing/,
  );
  assert.equal(job.description, Object.values(rows)[landed]);
});

test("ticket cancel with no key, or the ticket's own key, comments the reason on the ticket and cancels it", async () => {
  for (const argv of [['-'], ['ALE-1', '-']]) {
    const job = issue(1, { assignee: ALEX });
    const t = setup([job]);
    await t.run('--once');
    assert.equal(await t.ticket(t.dirOf(1), 'cancel', ...argv), 'Commented on ALE-1 and moved it to Canceled.');
    assert.deepEqual(
      [
        job.state,
        job.assignee,
        job.comments.filter((c) => !c.body.startsWith('**Runner:**')).map((c) => [c.body, c.user?.name]),
      ],
      ['Canceled', null, [['From standard input.\n', RUNNER]]],
      argv.join(' '),
    );
  }
});

test("ticket cancel comments the reason on one of the ticket's sub-issues, then cancels and unassigns it", async () => {
  const job = issue(1);
  const t = setup([job, issue(2, { delegate: null })]);
  await t.run('--once');
  const dropped = issue(50, {
    parent: 'id-1',
    assignee: ALEX,
    delegate: null,
    labels: [],
    createdAt: later(),
    history: [],
  });
  t.addIssue(dropped);
  const reason = path.join(t.root, 'reason.md');
  writeFileSync(reason, 'Dropped: ALE-51 covers it.\n');
  assert.equal(await t.ticket(t.dirOf(1), 'cancel', 'ALE-50', reason), 'Commented on ALE-50 and moved it to Canceled.');
  assert.deepEqual(
    [dropped.state, dropped.assignee, dropped.comments.map((c) => [c.body, c.user?.name])],
    ['Canceled', null, [['Dropped: ALE-51 covers it.\n', RUNNER]]],
  );
  await assert.rejects(t.ticket(t.dirOf(1), 'cancel', 'ALE-2', reason), /ALE-2 is not ALE-1 or one of its sub-issues/);
  assert.deepEqual([job.state, t.issue('ALE-2')!.state], ['In Progress', 'Todo'], 'never another ticket');
  await t.run('--once');
  assert.equal(t.leads().length, 1, "a lead's own cancel is no event");
});

test('ticket show prints the ticket, its sub-issues, and its comments oldest first in local time', async () => {
  const job = issue(1, {
    state: 'In Progress',
    comments: [
      { id: 'c2', body: 'Second.', createdAt: '2026-01-02T15:00:00Z', user: { name: ALEX } },
      { id: 'c1', body: 'First.', createdAt: '2026-01-02T14:00:00Z', user: null, botActor: { name: 'GitHub' } },
    ],
  });
  const t = setup([job]);
  await t.run('--once');
  job.assignee = ALEX;
  t.addIssue(issue(50, { parent: 'id-1', assignee: ALEX, delegate: null, labels: [], title: 'Plan A or B?' }));
  const out = await t.ticket(t.dirOf(1), 'show');
  assert.match(
    out,
    /^ALE-1: Job number 1 \(In Progress, assigned to Alex Example\)\nhttps:\/\/linear\.app\/x\/issue\/ALE-1\n\nMake it work\.\n\nSub-issues:\n- ALE-50 \(Todo, Alex Example\): Plan A or B\?\n\nComments, oldest first:\n/,
  );
  const at = (iso: string) =>
    new Date(iso).toLocaleString('en-US', {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      timeZoneName: 'short',
    });
  assert.ok(
    out.includes(
      `\nGitHub, ${at('2026-01-02T14:00:00Z')} (comment c1):\nFirst.\n\n${ALEX}, ${at('2026-01-02T15:00:00Z')} (comment c2):\nSecond.\n`,
    ),
    out,
  );
  assert.match(at('2026-01-02T15:00:00Z'), /^Jan 2, \d+:00 [AP]M \S+$/);
});

test("ticket show KEY prints the ticket, one of its sub-issues or a ticket tied to it, from a sub-lead's worktree too, and refuses any other key", async () => {
  const t = setup([
    issue(1, { description: 'Make it work after ALE-3.' }),
    issue(2, { delegate: null }),
    issue(3, { delegate: null, title: 'The blocker' }),
  ]);
  await t.run('--once');
  t.addIssue(
    issue(50, {
      parent: 'id-1',
      state: 'In Progress',
      delegate: null,
      labels: [],
      title: 'Show one sub-issue',
      description: 'Goal: print it.\n\nDone when: a sub-lead reads it.',
      comments: [{ id: 'c50', body: 'Started.', createdAt: '2026-01-03T14:00:00Z', user: { name: ALEX } }],
    }),
  );
  const subLead = `${t.dirOf(1)}-ALE-50`;
  mkdirSync(subLead);
  const out = await t.ticket(subLead, 'show', 'ALE-50');
  assert.match(
    out,
    /^ALE-50: Show one sub-issue \(In Progress, unassigned\)\nhttps:\/\/linear\.app\/x\/issue\/ALE-50\n\nGoal: print it\.\n\nDone when: a sub-lead reads it\.\n\nSub-issues:\n- none\n\nComments, oldest first:\n\nAlex Example, .* \(comment c50\):\nStarted\.$/,
  );
  assert.match(await t.ticket(subLead, 'show', 'ALE-1'), /^ALE-1: Job number 1 /);
  assert.match(await t.ticket(t.dirOf(1), 'show', 'ALE-3'), /^ALE-3: The blocker \(Todo, unassigned\)\n/);
  const followUp = (await t.ticket(t.dirOf(1), 'follow-up', 'Pack test times out', '-')).split(' ')[0]!;
  assert.match(
    await t.ticket(t.dirOf(1), 'show', followUp),
    new RegExp(`^${followUp}: Pack test times out \\(Todo, unassigned\\)\n`),
  );
  for (const key of ['ALE-2', 'ALE-404'])
    await assert.rejects(
      t.ticket(subLead, 'show', key),
      new RegExp(`${key} is not ALE-1, one of its sub-issues, a ticket linked to it, or a key its description names`),
    );
});

test("ticket checkout gives a sub-lead its own copy of the lead's repo, or a linked worktree while copies are off", async () => {
  const t = setup([issue(1)]);
  await t.run('--once');
  t.addIssue(issue(50, { parent: 'id-1', delegate: null, labels: [] }));
  t.addIssue(issue(51, { parent: 'id-1', delegate: null, labels: [] }));
  const lead = t.dirOf(1);
  writeFileSync(path.join(lead, 'work.txt'), 'lead edit\n');
  git(lead, 'stash', '-q');
  const identity = ['-c', 'user.name=t', '-c', 'user.email=t@e'];
  const unpushed = git(lead, ...identity, 'commit-tree', '-p', 'HEAD', '-m', 'unpushed', 'HEAD^{tree}');
  git(lead, 'branch', 'side', unpushed);
  git(lead, 'worktree', 'add', '-q', '-b', 'in-worktree', path.join(t.root, 'lead-worktree'), 'side');
  const leadBranches = git(lead, 'branch', '--format=%(refname)');
  writeFileSync(path.join(lead, 'work.txt'), 'lead edit in progress\n');
  const sub = `${lead}-ALE-50`;
  assert.equal(
    await t.ticket(lead, 'checkout', 'ALE-50'),
    `Made ${sub} on job/ale-1-job-number-1-ale-50, a copy-on-write copy with its own .git.`,
  );
  assert.equal(git(sub, 'rev-parse', '--git-common-dir'), '.git');
  assert.equal(git(sub, 'branch', '--show-current'), 'job/ale-1-job-number-1-ale-50');
  assert.equal(git(sub, 'rev-parse', 'HEAD'), git(t.repo, 'rev-parse', 'origin/main'));
  assert.equal(git(sub, 'status', '--porcelain'), '', "none of the lead's edits came along");
  assert.equal(git(sub, 'stash', 'list'), '', 'nor its stash');
  assert.equal(
    git(sub, 'branch', '--format=%(refname)'),
    'refs/heads/job/ale-1-job-number-1-ale-50',
    'nor its other branches',
  );
  assert.equal(git(sub, 'worktree', 'list').split('\n').length, 1, 'nor its linked worktrees');
  assert.equal(git(lead, 'branch', '--format=%(refname)'), leadBranches, 'the lead keeps its branches');
  assert.match(leadBranches, /^refs\/heads\/side$/m);
  assert.ok(!existsSync(path.join(sub, '.runner')), 'nor its runner files');
  assert.equal(
    readFileSync(path.join(lead, 'work.txt'), 'utf8'),
    'lead edit in progress\n',
    "the lead's checkout is untouched",
  );
  assert.match(await t.ticket(sub, 'show', 'ALE-50'), /^ALE-50: /, 'the sub-lead finds its ticket from there');
  assert.equal(await t.ticket(lead, 'checkout', 'ALE-50'), `${sub} already exists; use it as it is.`);
  await assert.rejects(t.ticket(lead, 'checkout', 'ALE-404'), /ALE-404 is not one of ALE-1's sub-issues/);

  const why = issue(9, { state: 'In Progress', delegate: null });
  t.addIssue(why);
  writeFileSync(path.join(t.config.worktreeRoot, 'copy-on-write-off'), 'https://linear.app/x/issue/ALE-9\n');
  const off = await t.ticket(lead, 'checkout', 'ALE-51');
  assert.match(off, /as a linked worktree, which shares your stash and branches, since .*copy-on-write-off exists$/);
  assert.notEqual(git(`${lead}-ALE-51`, 'rev-parse', '--git-common-dir'), '.git');
  assert.equal(git(`${lead}-ALE-51`, 'branch', '--show-current'), 'job/ale-1-job-number-1-ale-51');
  why.state = 'Done';
  t.addIssue(issue(52, { parent: 'id-1', delegate: null, labels: [] }));
  assert.match(await t.ticket(lead, 'checkout', 'ALE-52'), /a copy-on-write copy with its own \.git\.$/);
  assert.ok(!existsSync(path.join(t.config.worktreeRoot, 'copy-on-write-off')));
});

test("ticket checkout makes a clean copy while the lead's own rebase or bisect is paused, and leaves it paused", async () => {
  const t = setup([issue(1)]);
  await t.run('--once');
  const lead = t.dirOf(1);
  const identity = ['-c', 'user.name=t', '-c', 'user.email=t@e'];
  const commit = (text: string) => {
    writeFileSync(path.join(lead, 'work.txt'), `${text}\n`);
    git(lead, 'add', 'work.txt');
    git(lead, ...identity, 'commit', '-q', '-m', text);
  };
  const checkoutIsCleanAndLeadUntouched = async (n: number, paused: RegExp) => {
    t.addIssue(issue(n, { parent: 'id-1', delegate: null, labels: [] }));
    const state = () => [git(lead, 'status'), git(lead, 'for-each-ref'), git(lead, 'rev-parse', 'HEAD')];
    const before = state();
    assert.match(before[0]!, paused);
    assert.match(await t.ticket(lead, 'checkout', `ALE-${n}`), /a copy-on-write copy with its own \.git\.$/);
    const sub = `${lead}-ALE-${n}`;
    assert.equal(git(sub, 'branch', '--format=%(refname:short)'), `job/ale-1-job-number-1-ale-${n}`);
    assert.doesNotMatch(git(sub, 'status'), paused);
    assert.deepEqual(state(), before, 'the lead is still paused, on the same branches');
  };

  const own = git(lead, 'branch', '--show-current');
  git(lead, 'checkout', '-q', '-b', 'side');
  commit('side');
  git(lead, 'checkout', '-q', own);
  commit('own');
  assert.throws(() => git(lead, ...identity, 'rebase', '-q', 'side'));
  await checkoutIsCleanAndLeadUntouched(50, /You are currently rebasing/);

  git(lead, 'rebase', '--abort');
  assert.equal(git(lead, 'log', '-1', '--format=%s', own), 'own', 'the paused rebase could still be aborted');
  commit('second');
  commit('third');
  git(lead, 'bisect', 'start', 'HEAD', 'HEAD~3');
  await checkoutIsCleanAndLeadUntouched(51, /You are currently bisecting/);
});

test('ticket checks its arguments and its file before it calls Linear', async () => {
  const t = setup([issue(1)]);
  await t.run('--once');
  const empty = path.join(t.root, 'empty.md');
  writeFileSync(empty, '\n');
  const before = t.ops.length;
  for (const argv of [
    [],
    ['show', 'ALE-50', 'x'],
    ['comment'],
    ['done', 'ALE-50', 'x'],
    ['ask'],
    ['ask', 'a', 'b'],
    ['comment', 'a', 'b', 'c'],
    ['close'],
    ['sub-issue', 'Title'],
    ['sub-issue', ' ', '-'],
    ['cancel'],
    ['cancel', 'ALE-50', 'a', 'b'],
    ['edit', 'a'],
    ['in-review', 'ALE-50'],
  ]) {
    await assert.rejects(t.ticket(t.dirOf(1), ...argv), /^Error: usage: ticket show \[KEY\]\n/, argv.join(' '));
  }
  await assert.rejects(t.ticket(t.dirOf(1), 'comment', empty), /empty\.md is empty/);
  await assert.rejects(t.ticket(t.dirOf(1), 'ask', empty), /empty\.md is empty/, 'an empty ask posts nothing');
  await assert.rejects(t.ticket(t.dirOf(1), 'sub-issue', 'Title', empty), /empty\.md is empty/);
  await assert.rejects(t.ticket(t.dirOf(1), 'cancel', 'ALE-50', empty), /empty\.md is empty/);
  await assert.rejects(t.ticket(t.dirOf(1), 'cancel', empty), /empty\.md is empty/);
  await assert.rejects(t.ticket(t.dirOf(1), 'edit', empty, 'ALE-1'), /empty\.md is empty/);
  await assert.rejects(t.ticket(t.root, 'show'), /no \.runner\/work\.json in .* or above it/);
  assert.equal(t.ops.length, before, 'no Linear call');
});

test('the ticket CLI prints usage with exit 64, and an error with exit 1', () => {
  const cli = path.join(import.meta.dirname, 'ticket.ts');
  const run = (...args: string[]) =>
    spawnSync(cli, args, {
      cwd: os.tmpdir(),
      encoding: 'utf8',
      env: { ...process.env, JOB_RUNNER_CONFIG: '/nonexistent', PI_SESSION_FILE: undefined },
    });
  const usage = run('ask');
  assert.deepEqual([usage.status, usage.stdout], [64, '']);
  assert.match(usage.stderr, /^usage: ticket show \[KEY\]\n/);
  const outside = run('show');
  assert.equal(outside.status, 1);
  assert.match(outside.stderr, /^ticket: no \.runner\/work\.json in /);
});
