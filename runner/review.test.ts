import assert from 'node:assert/strict';
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const REVIEW = path.join(import.meta.dirname, 'review.ts');
const HEAD = 'a'.repeat(40);
const BASE_TIP = 'b'.repeat(40);
const MERGE_BASE = 'c'.repeat(40);
const LEAD = '11111111-2222-3333-4444-555555555555';
const REPRO = '7'.repeat(40);
// Commits GitHub knows outside the PR: one already on the base, behind its tip, and one on a branch that left the base.
const ON_BASE = '5'.repeat(40);
const OFF_BASE = '6'.repeat(40);
const REVIEWED = '2026-12-22T10:00:00Z';
const PR = {
  url: 'https://github.com/owner/repo/pull/7',
  number: 7,
  headRefOid: HEAD,
  baseRefOid: BASE_TIP,
  body: 'Makes the thing.\n\nRepro: none',
  commits: [{ oid: REPRO }, { oid: HEAD }],
};
const SUB_ISSUES = [
  {
    identifier: 'ALE-10',
    title: 'Make the first half',
    url: 'https://linear.app/x/issue/ALE-10',
    description: 'Goal: the first half.',
    state: { name: 'In Progress', type: 'started' },
  },
  {
    identifier: 'ALE-11',
    title: 'Make the second half',
    url: 'https://linear.app/x/issue/ALE-11',
    description: 'Goal: the second half.',
    state: { name: 'Todo', type: 'unstarted' },
  },
  {
    identifier: 'ALE-12',
    title: 'Make a third half',
    url: 'https://linear.app/x/issue/ALE-12',
    description: 'Goal: dropped.',
    state: { name: 'Canceled', type: 'canceled' },
  },
];

/**
 * A fake `gh` that serves one PR and its reviews from files, and a fake `pi` reviewer that posts a record the way
 * prompts/review.md says, built from its own --session-id and the facts in its task. STUB_REVIEW bends that record:
 * `must-fix`, `no-base` (a must-fix that does not say what the base does), `other-head` (it reviewed some other commit), `none` (it posted nothing), or `wait` (it posts only once the
 * test writes the `go` file). Each start appends its session id to pi.log. Linear, reached through a
 * fetch the command loads with --import, serves ALE-9's sub-issues, or a 500 with `linear: 'down'`. `reviews` seeds the PR's earlier reviews,
 * all submitted at REVIEWED, and `edited` is when the PR body was last edited.
 * `slowPs` makes each `ps` take 0.3 s, as on a loaded Mac.
 * `git` makes the lead's worktree a git checkout with `origin` at that url, on the PR's branch, whose two commits are the PR's
 * (`tips`, oldest first), on a base commit that adds `git.base` and that GitHub's compare names as the merge base;
 * GitHub shows the older one as the PR head for the first `lag` reads of the PR, as after a push. The newer commit adds `git.files`. `files` are written under the temp folder. In the body and in both kinds of file,
 * `{dir}` stands for the temp folder, so `{dir}/job-ale-9-thing` is the lead's checkout.
 */
function setup(
  stub = 'clean',
  o: {
    body?: string;
    linear?: 'down';
    reviews?: string[];
    edited?: string | undefined;
    slowPs?: boolean;
    files?: Record<string, string>;
    git?: { origin: string; lag: number; base?: Record<string, string>; files?: Record<string, string> };
  } = {},
) {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'review-')));
  const file = (name: string) => path.join(dir, name);
  const fill = (text: string) => text.replaceAll('{dir}', dir);
  for (const folder of ['bin', 'job-ale-9-thing/.runner', 'job-ale-9-thing-ALE-10/src'])
    mkdirSync(file(folder), { recursive: true });
  for (const [name, text] of Object.entries(o.files ?? {})) {
    mkdirSync(path.dirname(file(name)), { recursive: true });
    writeFileSync(file(name), fill(text));
  }
  let pr = { ...PR, body: fill(o.body ?? PR.body), headRefName: 'job/ale-9-thing' };
  let tips: string[] = [];
  let mergeBase = MERGE_BASE;
  if (o.git) {
    const git = (...args: string[]) =>
      spawnSync('git', ['-C', file('job-ale-9-thing'), '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
        encoding: 'utf8',
      }).stdout.trim();
    git('init', '-q', '-b', pr.headRefName);
    git('remote', 'add', 'origin', o.git.origin);
    const commits = ['the base', 'before the push', 'the push'].map((message, i) => {
      for (const [name, text] of Object.entries([o.git!.base, {}, o.git!.files][i] ?? {})) {
        mkdirSync(path.dirname(file(`job-ale-9-thing/${name}`)), { recursive: true });
        writeFileSync(file(`job-ale-9-thing/${name}`), fill(text));
        git('add', name);
      }
      git('commit', '-q', '--allow-empty', '-m', message);
      return git('rev-parse', 'HEAD');
    });
    [mergeBase, ...tips] = commits as [string, ...string[]];
    pr = { ...pr, headRefOid: tips[1]!, commits: tips.map((oid) => ({ oid })) };
  }
  writeFileSync(file('pr.json'), JSON.stringify(pr));
  writeFileSync(file('lag.json'), JSON.stringify({ left: o.git?.lag ?? 0, head: tips[0] }));
  writeFileSync(
    file('reviews.json'),
    JSON.stringify((o.reviews ?? []).map((body) => ({ body, submittedAt: REVIEWED }))),
  );
  writeFileSync(
    file('job-ale-9-thing/.runner/work.json'),
    JSON.stringify({
      id: 'ale-9-id',
      key: 'ALE-9',
      title: 'Make the thing',
      url: 'https://linear.app/x/issue/ALE-9',
      description: 'The ticket body.',
      dir: file('job-ale-9-thing'),
      models: { lead: 'lead/model', review: 'review/model' },
    }),
  );
  writeFileSync(
    file('config.json'),
    JSON.stringify({
      linearTokenCommand: 'echo token',
      team: 'ALE',
      runnerUser: 'runner',
      askAssignee: 'Alex',
      repos: {},
      models: { lead: 'lead/model', review: 'review/model' },
      worktreeRoot: dir,
    }),
  );
  writeFileSync(
    file('linear.mjs'),
    `import fs from 'node:fs';
globalThis.fetch = async (url, init) => {
  fs.appendFileSync(${JSON.stringify(file('linear.log'))}, JSON.stringify({ url, variables: JSON.parse(init.body).variables }) + '\\n');
  if (${JSON.stringify(o.linear === 'down')}) return Response.json({ errors: [{ message: 'down' }] }, { status: 500 });
  return Response.json({ data: { issue: { children: { nodes: ${JSON.stringify(SUB_ISSUES)} } } } });
};
`,
  );
  writeFileSync(
    file('bin/gh'),
    `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'pr' && args.includes('reviews')) console.log(JSON.stringify({ reviews: JSON.parse(fs.readFileSync(${JSON.stringify(file('reviews.json'))}, 'utf8')) }));
else if (args[0] === 'pr') {
  const pr = JSON.parse(fs.readFileSync(${JSON.stringify(file('pr.json'))}, 'utf8'));
  const lag = JSON.parse(fs.readFileSync(${JSON.stringify(file('lag.json'))}, 'utf8'));
  fs.writeFileSync(${JSON.stringify(file('lag.json'))}, JSON.stringify({ ...lag, left: lag.left - 1 }));
  console.log(JSON.stringify(lag.left > 0 ? { ...pr, headRefOid: lag.head, commits: pr.commits.slice(0, -1) } : pr));
}
else if (args[0] === 'api' && args[1] === 'graphql' && args.some((arg) => arg.includes('lastEditedAt'))) console.log(${JSON.stringify(JSON.stringify({ data: { repository: { pullRequest: { lastEditedAt: o.edited ?? null } } } }))});
else if (args[0] === 'api' && args[1].startsWith('repos/owner/repo/compare/${BASE_TIP}...') && !args[1].endsWith('...${BASE_TIP}')) console.log('${mergeBase}');
else if (args[0] === 'api' && args[1].startsWith('repos/owner/repo/compare/') && args[1].endsWith('...${BASE_TIP}') && args[2] === '--jq') {
  // GitHub's compare of a commit with the base tip: identical, ahead (the commit is behind the tip), or diverged.
  const sha = args[1].slice('repos/owner/repo/compare/'.length, -'...${BASE_TIP}'.length);
  const status = { '${BASE_TIP}': 'identical ${BASE_TIP}', '${ON_BASE}': 'ahead ${ON_BASE}', '${OFF_BASE}': 'diverged ${MERGE_BASE}' };
  const hit = Object.keys(status).find((full) => full.startsWith(sha));
  if (hit) console.log(status[hit]);
  else { console.error('gh: Not Found (HTTP 404)'); process.exit(1); }
}
else { console.error('fake gh: unexpected ' + args.join(' ')); process.exit(1); }
`,
    { mode: 0o755 },
  );
  if (o.slowPs) writeFileSync(file('bin/ps'), '#!/bin/sh\nsleep 0.3\nexec /bin/ps "$@"\n', { mode: 0o755 });
  writeFileSync(
    file('bin/pi'),
    `#!/usr/bin/env node
const fs = require('node:fs');
process.title = 'pi'; // as Pi does, so ps shows no arguments
const args = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(file('pi.json'))}, JSON.stringify(args));
// What a bare name in a PR's proof finds, through the non-login bash -c that Pi's bash tool runs with Pi's environment.
for (const name of ['vm-slot', 'screen-lock', 'heavy-slot']) fs.appendFileSync(${JSON.stringify(file('which.log'))}, name + ': ' + require('node:child_process').spawnSync('/bin/bash', ['-c', 'command -v ' + name], { encoding: 'utf8' }).stdout);
fs.appendFileSync(${JSON.stringify(file('pi.log'))}, args[args.indexOf('--session-id') + 1] + '\\n');
const task = args.at(-1);
// Like Pi, a session log in the agent folder named for its cwd: the task as it starts, the answer as it ends.
const sessions = require('node:path').join(process.env.PI_CODING_AGENT_DIR, 'sessions', '--' + process.cwd().replace(/^\\//, '').replace(/[/:]/g, '-') + '--');
const sessionLog = require('node:path').join(sessions, new Date().toISOString().replace(/[:.]/g, '-') + '_' + args[args.indexOf('--session-id') + 1] + '.jsonl');
fs.mkdirSync(sessions, { recursive: true });
const say = (message) => fs.appendFileSync(sessionLog, JSON.stringify({ type: 'message', message }) + '\\n');
say({ role: 'user', content: task });
const fact = (re) => task.match(re)[1];
const mode = process.env.STUB_REVIEW;
if (mode === 'none') { console.log('I could not post.'); process.exit(1); }
for (let waited = 0; mode === 'wait' && !fs.existsSync(${JSON.stringify(file('go'))}) && waited < 60000; waited += 50) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
const record = ['runner-review v1', 'verdict: ' + (mode === 'must-fix' || mode === 'no-base' ? 'must-fix' : 'clean'), 'caused_must_fix: ' + (mode === 'must-fix' || mode === 'no-base' ? 1 : 0),
  'head: ' + (mode === 'other-head' ? 'd'.repeat(40) : fact(/Head commit: (\\w+)\\./)), 'round: ' + fact(/round (\\d+),/), 'trigger: ' + fact(/trigger (.+?)\\. Head/),
  'agent: reviewer', 'model: review/model', 'session_id: ' + args[args.indexOf('--session-id') + 1], 'session_path: /tmp/x.jsonl',
  'session_title: ' + args[args.indexOf('--name') + 1], 'asked_by: ' + fact(/asked_by: ([\\w-]+)\\./), '',
  JSON.stringify(mode === 'must-fix' || mode === 'no-base' ? [{ must_fix: true, caused_by_change: true, where: 'a.ts:1', what: 'It breaks.', ...(mode === 'must-fix' ? { at_base: 'It works.' } : {}), done_when: 'It works.' }] : [])].join('\\n');
const file = ${JSON.stringify(file('reviews.json'))};
fs.writeFileSync(file, JSON.stringify([...JSON.parse(fs.readFileSync(file, 'utf8')), { body: record, submittedAt: new Date().toISOString() }]));
say({ role: 'assistant', stopReason: 'stop', content: record });
console.log(record.split('\\n').slice(0, 4).join('\\n'));
`,
    { mode: 0o755 },
  );
  const env = {
    ...process.env,
    PATH: `${file('bin')}:${process.env.PATH}`,
    JOB_RUNNER_PI: file('bin/pi'),
    JOB_RUNNER_CONFIG: file('config.json'),
    NODE_OPTIONS: `--import ${file('linear.mjs')}`,
    PI_SESSION_ID: LEAD,
    PI_SESSION_FILE: undefined as string | undefined,
    STUB_REVIEW: stub,
    TMPDIR: dir,
    PI_CODING_AGENT_DIR: file('agent'),
  };
  /** Runs the command in the lead's worktree, or in `cwd` under the temp folder. */
  const review = (args: string[], extra: Record<string, string | undefined> = {}, cwd = 'job-ale-9-thing') => {
    const r = spawnSync(REVIEW, args, { encoding: 'utf8', cwd: file(cwd), env: { ...env, ...extra } });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  /** Starts a shell command in the lead's worktree in its own process group, as Pi's bash tool does. */
  const shell = (command: string) =>
    spawn('/bin/sh', ['-c', command], {
      cwd: file('job-ale-9-thing'),
      env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  const starts = () => (existsSync(file('pi.log')) ? readFileSync(file('pi.log'), 'utf8').trim().split('\n') : []);
  const go = () => writeFileSync(file('go'), '');
  const pi = () => JSON.parse(readFileSync(file('pi.json'), 'utf8')) as string[];
  const which = () => readFileSync(file('which.log'), 'utf8');
  const records = () =>
    (JSON.parse(readFileSync(file('reviews.json'), 'utf8')) as { body: string }[]).map((r) => r.body);
  const linearReads = () => {
    try {
      return readFileSync(file('linear.log'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { variables: Record<string, unknown> });
    } catch {
      return [];
    }
  };
  return { review, shell, starts, go, pi, records, linearReads, which, tips, fill, env };
}

const field = (body: string, name: string) => body.match(new RegExp(`^${name}: (.*)$`, 'm'))?.[1];

/**
 * Resolves once `child`'s stderr matches `line`, however long that takes, and rejects with its stderr if it exits first.
 * Listen right after the spawn, before any output.
 */
function says(child: ChildProcess, line: RegExp) {
  return new Promise<void>((resolve, reject) => {
    let err = '';
    child.stderr!.on('data', (d) => {
      err += d;
      if (line.test(err)) resolve();
    });
    child.once('close', () => reject(new Error(`exited without saying ${line}; stderr:\n${err}`)));
  });
}

test("a bash timeout that kills review.ts's process group mid-round does not end the round: a rerun for that head waits on the same reviewer and prints its record", async (ctx) => {
  const t = setup('wait', { slowPs: true });
  ctx.after(t.go);
  const killed = t.shell(`${REVIEW} 7 --round 1 --trigger first`);
  // A real bash timeout lands after review.ts says it started the reviewer, by which time it has written the round file.
  await says(killed, /^review: review ALE-9 PR 7 round 1, head /m);
  process.kill(-killed.pid!, 'SIGKILL');
  await new Promise((r) => killed.once('exit', r));

  const rerun = t.shell(`${REVIEW} 7 --round 1 --trigger first`);
  const waiting = says(rerun, /waiting on it/);
  let out = '';
  let err = '';
  rerun.stdout.on('data', (d) => {
    out += d;
  });
  rerun.stderr.on('data', (d) => {
    err += d;
  });
  const code = new Promise((r) => rerun.once('exit', r));
  ctx.after(() => {
    try {
      return process.kill(-rerun.pid!, 'SIGKILL');
    } catch {
      return false;
    }
  });
  await waiting;
  assert.deepEqual(t.records(), [], 'the round has not posted yet');
  t.go();
  assert.equal(await code, 0, err);
  assert.equal(t.starts().length, 1, 'the rerun started no reviewer');
  const [record] = t.records() as [string];
  assert.equal(field(record, 'session_id'), t.starts()[0]);
  assert.equal(out.trim(), record);

  const late = t.review(['7', '--round', '1', '--trigger', 'first']);
  assert.equal(late.code, 0, late.err);
  assert.equal(late.out.trim(), record, 'a call after the round posted prints its record');
  assert.equal(t.starts().length, 1);
});

test('the runner counts a reviewer against lead slots while it runs, and not once it has answered', async (ctx) => {
  const t = setup('wait');
  ctx.after(t.go);
  const saved = { TMPDIR: process.env.TMPDIR, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR };
  ctx.after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  // The runner reads review.ts's files and the reviewer's Pi session log where this review.ts and its reviewer write them.
  Object.assign(process.env, { TMPDIR: t.env.TMPDIR, PI_CODING_AGENT_DIR: t.env.PI_CODING_AGENT_DIR });
  const { reviewers } = await import('./sessions.ts');
  const hour = 3_600_000;
  assert.equal(reviewers(hour), 0);
  const review = t.shell(`${REVIEW} 7 --round 1 --trigger first`);
  await says(review, /^review: review ALE-9 PR 7 round 1, head /m);
  const code = new Promise((r) => review.once('exit', r));
  // The reviewer writes its session log a moment after review.ts says it started.
  for (const until = Date.now() + 10_000; reviewers(hour) === 0 && Date.now() < until;)
    await new Promise((r) => setTimeout(r, 50));
  assert.equal(reviewers(hour), 1, 'the reviewer runs');
  t.go();
  assert.equal(await code, 0);
  assert.equal(reviewers(hour), 0, 'the reviewer answered and ended');
});

test("a fix round on the head the last round reviewed, asked for with --same-head, starts a new reviewer that gets the reason, and prints that reviewer's record", () => {
  const t = setup('must-fix');
  assert.equal(t.review(['7', '--round', '1', '--trigger', 'first']).code, 2);
  const why = 'round 1 could not run the proof: no ffmpeg';
  const r = t.review(['7', '--round', '2', '--trigger', 'fix', '--same-head', why]);
  assert.equal(t.starts().length, 2, 'round 2 started its own reviewer');
  assert.ok(t.pi().at(-1)!.includes(why));
  assert.notEqual(t.starts()[0], t.starts()[1]);
  const [, record] = t.records() as [string, string];
  assert.equal(field(record, 'round'), '2');
  assert.equal(field(record, 'session_id'), t.starts()[1]);
  assert.equal(r.out.trim(), record);
  assert.equal(r.code, 2, r.err);
});

/** A record an earlier reviewer posted on the PR. */
const posted = (
  round: number,
  verdict: 'clean' | 'must-fix',
  trigger = 'fix',
  atBase: string | undefined = 'It works.',
) =>
  [
    'runner-review v1',
    `verdict: ${verdict}`,
    `caused_must_fix: ${verdict === 'clean' ? 0 : 1}`,
    `head: ${'e'.repeat(40)}`,
    `round: ${round}`,
    `trigger: ${trigger}`,
    'session_id: earlier',
    '',
    JSON.stringify(
      verdict === 'clean'
        ? []
        : [
            {
              must_fix: true,
              caused_by_change: true,
              where: 'a.ts:1',
              what: 'It breaks.',
              at_base: atBase,
              done_when: 'It works.',
            },
          ],
    ),
  ].join('\n');
const threeMustFix = [posted(1, 'must-fix', 'first'), posted(2, 'must-fix'), posted(3, 'must-fix')];

const mustFixOnHead = posted(1, 'must-fix', 'first').replace('e'.repeat(40), HEAD);

test('a fix round on the head the last round reviewed, with no PR body edit since, starts no reviewer and names that head', () => {
  for (const edited of [undefined, '2026-12-22T09:59:59Z']) {
    const t = setup('clean', { reviews: [mustFixOnHead], edited });
    const r = t.review(['7', '--round', '2', '--trigger', 'fix']);
    assert.equal(r.code, 1, r.err);
    assert.match(r.err, new RegExp(HEAD));
    assert.deepEqual(t.starts(), []);
  }
});

test('a fix round on the head the last round reviewed starts a reviewer when the PR body was edited after that review', () => {
  const t = setup('clean', { reviews: [mustFixOnHead], edited: '2026-12-22T10:00:01Z' });
  const r = t.review(['7', '--round', '2', '--trigger', 'fix']);
  assert.equal(r.code, 0, r.err);
  assert.equal(t.starts().length, 1);
  const rerun = t.review(['7', '--round', '2', '--trigger', 'fix']);
  assert.equal(rerun.out, r.out, 'the same round again prints its record');
  assert.equal(rerun.code, 0, rerun.err);
  assert.equal(t.starts().length, 1);
});

test('after three must-fix rounds on a PR, a fix or rebase round starts no reviewer and names what to do; one cut round runs', () => {
  const t = setup('clean', { reviews: threeMustFix });
  for (const trigger of ['fix', 'rebase']) {
    const r = t.review(['7', '--round', '4', '--trigger', trigger]);
    assert.equal(r.code, 1);
    assert.match(r.err, /had 3 must-fix rounds.*After the third must-fix round.*judge\.md.*--trigger cut/s);
  }
  assert.equal(t.starts().length, 0);
  assert.equal(t.review(['7', '--round', '4', '--trigger', 'cut']).code, 0);
  assert.equal(field(t.records().at(-1)!, 'trigger'), 'cut');
});

test('a clean cut round leaves room for a rebase round; a failed one ends the rounds', () => {
  const clean = setup('clean', { reviews: [...threeMustFix, posted(4, 'clean', 'cut')] });
  assert.equal(clean.review(['7', '--round', '5', '--trigger', 'cut']).code, 1, 'one cut round per PR');
  assert.equal(clean.review(['7', '--round', '5', '--trigger', 'rebase']).code, 0);
  const failed = setup('clean', { reviews: [...threeMustFix, posted(4, 'must-fix', 'cut')] });
  const r = failed.review(['7', '--round', '5', '--trigger', 'cut']);
  assert.equal(r.code, 1);
  assert.match(
    r.err,
    /already had its one cut round.*judge\.md.*close the PR, file the Fire ticket and cancel this one/s,
  );
  assert.equal(failed.starts().length, 0);
});

test('two must-fix rounds leave room for a third, and a clean round does not count toward the three', () => {
  const t = setup('clean', { reviews: [posted(1, 'must-fix', 'first'), posted(2, 'must-fix'), posted(3, 'clean')] });
  assert.equal(t.review(['7', '--round', '4', '--trigger', 'rebase']).code, 0);
});

test('a must-fix that does not say what the base does is refused, and asking again starts a new reviewer', () => {
  const t = setup('no-base');
  const r = t.review(['7', '--round', '1', '--trigger', 'first']);
  assert.equal(r.code, 1);
  assert.match(r.err, /a\.ts:1.*at_base/s);
  assert.equal(t.review(['7', '--round', '1', '--trigger', 'first'], { STUB_REVIEW: 'must-fix' }).code, 2);
  assert.equal(t.starts().length, 2);
});

test('the first review on a PR refused for a missing at_base does not count toward the three; a second one does', () => {
  const refused = (round: number, trigger = 'fix') => posted(round, 'must-fix', trigger, '');
  const one = setup('clean', { reviews: [refused(1, 'first'), posted(1, 'must-fix', 'first'), posted(2, 'must-fix')] });
  assert.equal(one.review(['7', '--round', '3', '--trigger', 'fix']).code, 0);
  const two = setup('clean', {
    reviews: [refused(1, 'first'), refused(1, 'first'), posted(1, 'must-fix', 'first'), posted(2, 'must-fix')],
  });
  assert.equal(two.review(['7', '--round', '3', '--trigger', 'fix']).code, 1);
});

test('a round after refused reviews still starts from the last head whose review was accepted, so it sees the fix', () => {
  const refused = posted(2, 'must-fix', 'fix', '').replace('e'.repeat(40), 'f'.repeat(40));
  const t = setup('clean', { reviews: [posted(1, 'must-fix', 'first'), refused, refused] });
  assert.equal(t.review(['7', '--round', '2', '--trigger', 'fix']).code, 0);
  assert.match(t.pi().at(-1)!, /Last reviewed head: e{40}\./);
});

test('a cut review refused for a missing at_base does not kill the work: the cut round runs again', () => {
  const t = setup('clean', { reviews: [...threeMustFix, posted(4, 'must-fix', 'cut', '')] });
  assert.equal(t.review(['7', '--round', '4', '--trigger', 'cut']).code, 0);
});

test('a cut round before the third must-fix round is a usage error', () => {
  const t = setup('clean', { reviews: threeMustFix.slice(0, 2) });
  assert.equal(t.review(['7', '--round', '3', '--trigger', 'cut']).code, 64);
  assert.equal(t.starts().length, 0);
});

test('a rerun after a round that posted nothing starts a new reviewer', () => {
  const t = setup('none');
  assert.equal(t.review(['7', '--round', '1', '--trigger', 'first']).code, 1);
  assert.equal(t.review(['7', '--round', '1', '--trigger', 'first']).code, 1);
  assert.equal(t.starts().length, 2);
  assert.notEqual(t.starts()[0], t.starts()[1]);
});

test('the record names the PR head the command read, the new session and the asking lead, and the command prints it', () => {
  const t = setup();
  const r = t.review([PR.url, '--round', '1', '--trigger', 'first']);
  assert.equal(r.code, 0, r.err);
  const [record] = t.records() as [string];
  assert.equal(field(record, 'head'), PR.headRefOid);
  assert.equal(field(record, 'asked_by'), LEAD);
  const args = t.pi();
  const sessionId = args[args.indexOf('--session-id') + 1]!;
  assert.match(sessionId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.notEqual(sessionId, LEAD, 'the reviewer gets a session of its own');
  assert.equal(field(record, 'session_id'), sessionId);
  assert.deepEqual(args.slice(0, -1), [
    '-p',
    '--session-id',
    sessionId,
    '--name',
    'review ALE-9 PR 7 round 1',
    '--model',
    'review/model',
    '--exclude-tools',
    'codemode',
    '--append-system-prompt',
    path.join(import.meta.dirname, 'prompts', 'review.md'),
  ]);
  assert.match(
    args.at(-1)!,
    /^Review PR https:\/\/github.com\/owner\/repo\/pull\/7 for ALE-9, round 1, trigger first\. Head commit: a{40}\. asked_by: 11111111-2222-3333-4444-555555555555\. Base commit: b{40}\. Repro: none\. Goal: Make the thing \(https:\/\/linear.app\/x\/issue\/ALE-9\)\. Follow \S+\/prompts\/review.md\.\n\nThe ticket:\n\nThe ticket body\.$/,
  );
  assert.equal(r.out.trim(), record);
});

test("the reviewer's shell finds a bare vm-slot, screen-lock and heavy-slot as the runner's copies, so it can rerun a PR's proof as written", () => {
  const t = setup();
  const r = t.review(['7', '--round', '1', '--trigger', 'first']);
  assert.equal(r.code, 0, r.err);
  assert.equal(
    t.which(),
    `vm-slot: ${path.join(import.meta.dirname, 'vm-slot')}\nscreen-lock: ${path.join(import.meta.dirname, 'screen-lock')}\n` +
      `heavy-slot: ${path.join(import.meta.dirname, 'heavy-slot')}\n`,
  );
});

test('a PR that fixes a sub-issue gets it as the goal, with the ticket and its open sibling sub-issues as context only', () => {
  const t = setup('clean', {
    body: 'Makes the first half.\n\nRepro: none\n\nFixes [ALE-10](https://linear.app/x/issue/ALE-10)\nPart of [ALE-9](https://linear.app/x/issue/ALE-9)\n',
  });
  const r = t.review([PR.url, '--round', '1', '--trigger', 'first']);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(
    t.linearReads().map((read) => read.variables),
    [{ id: 'ale-9-id' }],
  );
  assert.match(
    t.pi().at(-1)!,
    /^Review PR https:\/\/github.com\/owner\/repo\/pull\/7 for ALE-10, part of ALE-9, round 1, trigger first\. Head commit: a{40}\. asked_by: 11111111-2222-3333-4444-555555555555\. Base commit: b{40}\. Repro: none\. Goal: Make the first half \(https:\/\/linear.app\/x\/issue\/ALE-10\)\. Follow \S+\/prompts\/review.md\.\n\nThe goal, the sub-issue this PR fixes:\n\nALE-10 \(In Progress\): Make the first half \(https:\/\/linear.app\/x\/issue\/ALE-10\)\n\nGoal: the first half\.\n\nThe parent ticket, context only: ALE-9: Make the thing \(https:\/\/linear.app\/x\/issue\/ALE-9\)\n\nThe ticket body\.\n\nALE-9's other sub-issues, whose work belongs to other PRs:\n\nALE-11 \(Todo\): Make the second half \(https:\/\/linear.app\/x\/issue\/ALE-11\)\n\nGoal: the second half\.$/,
  );
});

test('a PR that fixes only the ticket, or no sub-issue of it, is judged against the ticket', () => {
  for (const [body, note, reads] of [
    ['Makes the thing.\nRepro: none', '', 0],
    ['Fixes ALE-9\nRepro: none', '', 0],
    [
      'fixes ALE-99\nPart of ALE-9\nRepro: none',
      'review: ALE-99 is not a sub-issue of ALE-9; the goal is the ticket\n',
      1,
    ],
  ] as const) {
    const t = setup('clean', { body });
    const r = t.review(['7', '--round', '1', '--trigger', 'first']);
    assert.equal(r.code, 0, r.err);
    assert.equal(t.linearReads().length, reads, body);
    assert.match(
      t.pi().at(-1)!,
      /^Review PR \S+ for ALE-9, round 1, trigger first\. .* Goal: Make the thing \(https:\/\/linear.app\/x\/issue\/ALE-9\)\. Follow \S+\n\nThe ticket:\n\nThe ticket body\.$/,
      body,
    );
    assert.equal(r.err.replace(/^review: review ALE-9 PR 7 round 1, .*\n/m, ''), note, body);
  }
});

test('a sub-issue PR whose sub-issues Linear cannot list fails before any reviewer starts', () => {
  const t = setup('clean', { body: 'Fixes ALE-10\nRepro: none', linear: 'down' });
  const r = t.review(['7', '--round', '1', '--trigger', 'first']);
  assert.equal(r.code, 1);
  assert.match(r.err, /^review: could not read ALE-9's sub-issues from Linear: Linear 500/);
  assert.deepEqual(t.records(), []);
});

test('a PR body with no Repro line outside code fences, more than one, or one naming a commit outside the PR or its last commit, is refused before any reviewer starts', () => {
  for (const [body, said] of [
    ['Fixes the parser.', /^review: the PR body has no `Repro:` line\. A PR that fixes a bug says `Repro: <sha>`/],
    [
      'Repro: 1234567',
      /^review: Repro: 1234567 is neither a commit of https:\/\/github.com\/owner\/repo\/pull\/7 nor on its base b{40}\. A rewrite or rebase/,
    ],
    [`Repro: ${OFF_BASE}`, /^review: Repro: 6{40} is neither a commit of \S+ nor on its base b{40}\./],
    [
      `Repro: ${HEAD.slice(0, 7)}`,
      /^review: Repro: aaaaaaa is the last commit of https:\/\/github.com\/owner\/repo\/pull\/7, so no fix follows it\./,
    ],
    [`\`\`\`\nRepro: none    any other PR\n\`\`\`\n\nRepro: ${HEAD}`, /^review: Repro: a{40} is the last commit of /],
    ['```\nRepro: none\n```\n\nFixes the parser.', /^review: the PR body has no `Repro:` line\./],
    ['~~~\nRepro: none\n~~~', /^review: the PR body has no `Repro:` line\./],
    ['   ````md\nRepro: none\n```\nstill fenced\n  ````\r\n', /^review: the PR body has no `Repro:` line\./],
    [`~~~\nRepro: none\n~~~\nRepro: ${HEAD}`, /^review: Repro: a{40} is the last commit of /],
    ['~~~~\nRepro: none\n~~~~\nRepro: 1234567', /^review: Repro: 1234567 is neither a commit of /],
    [
      `Repro: none\nRepro: ${REPRO}`,
      new RegExp(`^review: the PR body has more than one \`Repro:\` line \\(none, ${REPRO}\\)`),
    ],
  ] as const) {
    const t = setup('clean', { body });
    const r = t.review(['7', '--round', '1', '--trigger', 'first']);
    assert.equal(r.code, 1, body);
    assert.match(r.err, said, body);
    assert.deepEqual(t.starts(), [], body);
  }
});

test('a PR body naming an earlier commit of the PR as its Repro, short or full, gives the reviewer that full sha, whatever examples it fences', () => {
  for (const body of [
    `Fixes the parser.\n\nRepro: ${REPRO.slice(0, 7)}`,
    `repro: \`${REPRO}\``,
    `\`\`\`\nRepro: none    any other PR\n\`\`\`\n\nRepro: ${REPRO}`,
    `  ~~~\r\nRepro: none\r\n  ~~~\r\nRepro: ${REPRO}\r\n`,
  ]) {
    const t = setup('clean', { body });
    const r = t.review(['7', '--round', '1', '--trigger', 'first']);
    assert.equal(r.code, 0, r.err);
    assert.match(t.pi().at(-1)!, new RegExp(`Base commit: b{40}\\. Repro commit: ${REPRO}\\. Goal:`), body);
  }
});

test('a PR that fixes a failure already on its base names the base tip or an earlier base commit as its Repro, and the reviewer gets that full sha', () => {
  for (const [body, sha] of [
    [`Repro: ${BASE_TIP.slice(0, 7)}`, BASE_TIP],
    [`Fixes the test main broke.\n\nRepro: ${ON_BASE}`, ON_BASE],
  ] as const) {
    const t = setup('clean', { body });
    const r = t.review(['7', '--round', '1', '--trigger', 'first']);
    assert.equal(r.code, 0, r.err);
    assert.match(
      t.pi().at(-1)!,
      new RegExp(`Base commit: b{40}\\. Repro commit: ${sha}, on the base, so the failure predates this PR\\. Goal:`),
      body,
    );
  }
});

test("a proof that names the lead's checkout, in the PR body, a file committed at the head or a script the body names, is refused before any reviewer starts; one that does not gets its round", () => {
  // A probe that imports the lead's copy of the code it proves, as on ALE-843: at the reviewer's head it runs the lead's files.
  const probe =
    "import { findWork } from '{dir}/job-ale-9-thing/runner/ticket.ts';\nconsole.log(findWork(process.cwd()).key);\n";
  const git = { origin: 'https://github.com/owner/repo', lag: 0 };
  for (const [o, where, extra = {}, cwd = 'job-ale-9-thing'] of [
    [
      { body: 'Repro: none\n\n```\n$ node {dir}/probe.mjs\nALE-9\n```', files: { 'probe.mjs': probe } },
      '{dir}/probe.mjs, which the body names',
    ],
    [
      {
        body: 'Repro: none\n\n`node tests/probe.ts` prints `ALE-9`.',
        git: { ...git, files: { 'tests/probe.ts': probe } },
      },
      'tests/probe.ts at the head',
    ],
    [
      { body: 'Repro: none', git: { ...git, files: { 'tests/probe.ts': probe, 'src/x.ts': '' } } },
      'tests/probe.ts at the head',
      {},
      'job-ale-9-thing/src',
    ],
    [
      { body: 'Repro: none\n\n`node ../probe.mjs` prints `ALE-9`.', files: { 'probe.mjs': probe } },
      '../probe.mjs, which the body names',
    ],
    [
      { body: 'Repro: none\n\n`node probe.mjs` prints `ALE-9`.', files: { 'job-ale-9-thing/probe.mjs': probe } },
      'probe.mjs, which the body names',
    ],
    [
      { body: 'Repro: none\n\n`node "$PWD/probe.mjs"` prints `ALE-9`.', files: { 'job-ale-9-thing/probe.mjs': probe } },
      './probe.mjs, which the body names',
    ],
    [
      {
        body: 'Repro: none\n\n`cd {dir}/scratch && node probe.mjs` prints `ALE-9`.',
        files: { 'scratch/probe.mjs': probe },
      },
      '{dir}/scratch/probe.mjs, which the body names',
    ],
    [{ body: 'Repro: none\n\n```\n$ cd {dir}/job-ale-9-thing && node --test\n```' }, 'the PR body'],
    [{ body: 'Repro: none\n\n`node ~/job-ale-9-thing/runner/ticket.ts show`' }, 'the PR body', { HOME: '{dir}' }],
    [
      { body: 'Repro: none\n\n`node {dir}/job-ale-9-thing-ALE-10/src/probe.ts`' },
      'the PR body',
      {},
      'job-ale-9-thing-ALE-10/src',
    ],
  ] as [o: Parameters<typeof setup>[1], where: string, extra?: Record<string, string>, cwd?: string][]) {
    const t = setup('clean', o);
    const r = t.review(
      ['7', '--round', '1', '--trigger', 'first'],
      Object.fromEntries(Object.entries(extra).map(([k, v]) => [k, t.fill(v)])),
      cwd,
    );
    assert.equal(r.code, 1, r.err);
    assert.ok(
      r.err.startsWith(
        t.fill(
          `review: the proof names {dir}/job-ale-9-thing, your checkout, in ${where}. The reviewer reruns each pasted command unchanged at the head in its own \`git worktree add --detach <dir> <head>\``,
        ),
      ),
      r.err,
    );
    assert.deepEqual(t.starts(), [], where);
  }

  const clean = setup('clean', {
    body: 'Repro: none\n\nThe probe reads `.runner/work.json`, which names the checkout, as the runner wrote it.\n\n```\n$ node {dir}/probe.mjs\nALE-9\n$ node ../probe.mjs\nALE-9\n$ node probe.mjs\nALE-9\n$ cd {dir}/scratch && node probe.mjs\nALE-9\n$ node tests/probe.ts\n```',
    files: {
      'probe.mjs': 'console.log("ALE-9");\n',
      'job-ale-9-thing/probe.mjs': 'console.log("ALE-9");\n',
      'scratch/probe.mjs': 'console.log("ALE-9");\n',
    },
    git: { ...git, files: { 'tests/probe.ts': "import { findWork } from '../runner/ticket.ts';\n" } },
  });
  const r = clean.review(['7', '--round', '1', '--trigger', 'first']);
  assert.equal(r.code, 0, r.err);
  assert.equal(clean.starts().length, 1);
});

test("a file on the base that names the lead's checkout blocks only a PR that changes it", () => {
  // As in accountingsi-wiki, where the collector's upload log on main records each lead's checkout as a session's original_path.
  const log = '{"original_path":"{dir}/job-ale-9-thing"}\n';
  const git = { origin: 'https://github.com/owner/repo', lag: 0, base: { 'uploads/log.jsonl': log } };
  const untouched = setup('clean', { git: { ...git, files: { 'src/x.ts': 'export {};\n' } } });
  const r = untouched.review(['7', '--round', '1', '--trigger', 'first']);
  assert.equal(r.code, 0, r.err);
  assert.equal(untouched.starts().length, 1);

  const changed = setup('clean', { git: { ...git, files: { 'uploads/log.jsonl': `${log}${log}` } } });
  const refused = changed.review(['7', '--round', '1', '--trigger', 'first']);
  assert.equal(refused.code, 1, refused.err);
  assert.ok(
    refused.err.startsWith(
      changed.fill('review: the proof names {dir}/job-ale-9-thing, your checkout, in uploads/log.jsonl at the head.'),
    ),
    refused.err,
  );
  assert.deepEqual(changed.starts(), []);
});

test("a sub-lead's worktree, the lead's path plus -<sub-issue key>, finds the lead's ticket; an unrelated folder does not", () => {
  const t = setup();
  const r = t.review(['7', '--round', '1', '--trigger', 'first'], {}, 'job-ale-9-thing-ALE-10/src');
  assert.equal(r.code, 0, r.err);
  assert.equal(t.pi()[t.pi().indexOf('--name') + 1], 'review ALE-9 PR 7 round 1');
  const lost = t.review(['7', '--round', '1', '--trigger', 'first'], {}, 'bin');
  assert.equal(lost.code, 1);
  assert.match(lost.err, /^review: no \.runner\/work\.json in \S+\/bin or above it/);
  assert.equal(t.records().length, 1, 'no reviewer ran without a ticket');
});

test("a folder outside any checkout, such as a second worktree or /tmp, finds the ticket of the lead's Pi session", () => {
  const t = setup();
  const session = t.fill('{dir}/lead.jsonl');
  writeFileSync(
    session,
    `${JSON.stringify({ type: 'session', version: 3, id: LEAD, timestamp: '2026-01-02T00:00:00Z', cwd: t.fill('{dir}/job-ale-9-thing') })}\n`,
  );
  const r = t.review(['7', '--round', '1', '--trigger', 'first'], { PI_SESSION_FILE: session }, 'bin');
  assert.equal(r.code, 0, r.err);
  assert.equal(t.pi()[t.pi().indexOf('--name') + 1], 'review ALE-9 PR 7 round 1');
});

test("a round asked for right after a push, while GitHub still shows the PR's old head, waits for GitHub to show the pushed branch tip and reviews it", () => {
  for (const origin of ['git@github.com:owner/repo.git', 'https://github.com/Owner/repo']) {
    const t = setup('clean', { git: { origin, lag: 2 } });
    const r = t.review(['7', '--round', '2', '--trigger', 'fix']);
    assert.equal(r.code, 0, r.err);
    assert.equal(t.starts().length, 1, origin);
    assert.match(t.pi().at(-1)!, new RegExp(`Head commit: ${t.tips[1]}\\.`), origin);
    assert.equal(field(t.records()[0]!, 'head'), t.tips[1], origin);
  }
});

test('a round whose branch tip GitHub never shows is refused, naming both commits, before any reviewer starts; a checkout of another repo is not compared', () => {
  const t = setup('clean', { git: { origin: 'https://github.com/owner/repo.git', lag: 1000 } });
  const r = t.review(['7', '--round', '2', '--trigger', 'fix'], { JOB_RUNNER_HEAD_WAIT_MS: '1500' });
  assert.equal(r.code, 1);
  assert.match(
    r.err,
    new RegExp(
      `^review: GitHub still shows ${t.tips[0]} as the head of https://github.com/owner/repo/pull/7 after 1.5 s, but job/ale-9-thing here is at ${t.tips[1]}\\. Push the branch, or pull GitHub's head, then ask again\\.$`,
      'm',
    ),
  );
  assert.deepEqual(t.starts(), []);

  const other = setup('clean', { git: { origin: 'https://github.com/owner/other-repo.git', lag: 1000 } });
  const o = other.review(['7', '--round', '1', '--trigger', 'first'], { JOB_RUNNER_HEAD_WAIT_MS: '1500' });
  assert.equal(o.code, 0, o.err);
  assert.equal(field(other.records()[0]!, 'head'), other.tips[0]);
});

test('a rebase round names the merge base it sits on', () => {
  const t = setup();
  const r = t.review(['7', '--round', '3', '--trigger', 'rebase']);
  assert.equal(r.code, 0, r.err);
  assert.equal(field(t.records()[0]!, 'trigger'), `rebase onto ${MERGE_BASE}`);
});

test('a later round names the head the last runner-review record reviewed, so the reviewer can read what changed since', () => {
  const old = (sha: string) => posted(1, 'must-fix', 'first').replace('e'.repeat(40), sha);
  const t = setup('clean', { reviews: [old('e'.repeat(40)), 'Looks good to me.', old('f'.repeat(40))] });
  const r = t.review(['7', '--round', '2', '--trigger', 'fix']);
  assert.equal(r.code, 0, r.err);
  assert.match(
    t.pi().at(-1)!,
    /^Review PR \S+ for ALE-9, round 2, trigger fix\. Head commit: a{40}\. asked_by: \S+\. Base commit: b{40}\. Last reviewed head: f{40}\. Repro: none\. Goal:/,
  );
});

test('a must-fix verdict exits 2 and still prints the record', () => {
  const t = setup('must-fix');
  const r = t.review(['7', '--round', '1', '--trigger', 'first']);
  assert.equal(r.code, 2);
  assert.match(r.out, /^runner-review v1\nverdict: must-fix\n/);
});

test('a record for another head fails and says to ask again', () => {
  const t = setup('other-head');
  const r = t.review(['7', '--round', '2', '--trigger', 'fix']);
  assert.equal(r.code, 1);
  assert.match(r.err, new RegExp(`head is d{40}, not ${HEAD}\\. Ask for a new round\\.`));
  assert.equal(r.out, '');
  assert.equal(t.review(['7', '--round', '2', '--trigger', 'fix']).code, 1);
  assert.equal(t.starts().length, 2, 'asking again starts a new reviewer');
});

test('no record fails and shows what the reviewer said', () => {
  const t = setup('none');
  const r = t.review(['7', '--round', '1', '--trigger', 'first']);
  assert.equal(r.code, 1);
  assert.match(
    r.err,
    /no runner-review record with session_id [0-9a-f-]{36} on https:\/\/github.com\/owner\/repo\/pull\/7\. The reviewer ended and said:\nI could not post\./,
  );
});

test('bad use prints usage, and a missing PI_SESSION_ID is refused before any reviewer starts', () => {
  const t = setup();
  for (const args of [
    ['7'],
    ['7', '--round', '0', '--trigger', 'first'],
    ['7', '--round', '1', '--trigger', 'later'],
    ['7', '--round', '2', '--trigger', 'fix', '--same-head'],
    ['7', '--round', '2', '--trigger', 'fix', '--same-head', ' '],
  ]) {
    const r = t.review(args);
    assert.equal(r.code, 64, args.join(' '));
    assert.match(r.err, /^review: usage: review.ts <pr url or number> --round <n> --trigger first\|fix\|rebase/);
  }
  const r = t.review(['7', '--round', '1', '--trigger', 'first'], { PI_SESSION_ID: '' });
  assert.equal(r.code, 64);
  assert.match(r.err, /PI_SESSION_ID is not set/);
  assert.deepEqual(t.records(), []);
});
