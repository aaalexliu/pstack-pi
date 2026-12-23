#!/usr/bin/env node
// review.ts <pr> --round <n> --trigger first|fix|rebase|cut [--same-head <why>]
// Runs one review round of the lead prompt's merge gate. It reads the PR head and base (and, for a rebase, the merge base
// it sits on; for a later round, the head the last record reviewed). When this checkout's origin is the PR's repo and it
// holds the PR's branch, it first waits up to a minute for GitHub to show that branch's tip as the head. It takes asked_by from $PI_SESSION_ID, gives the reviewer a new session id, runs it with `pi -p` and prompts/review.md,
// and waits. The reviewer runs in its own process session with its output in a log file, so a caller killed by a bash
// timeout leaves it running. A file per PR head and round in the temp folder names that reviewer: a later call for the
// same head and round waits on it, or reads its record if it already posted, and starts a new reviewer only when it
// ended with no record. It refuses a new `fix` round on the head of the last record, since the lead's push has not landed, unless the PR body
// was edited after that record or --same-head says why; the reviewer gets that reason. The runner reads these files too: a running reviewer holds a lead slot.
// Then it finds that session's record on the PR, checks the record names the same head, session, round and
// asker, and prints it. Exit 0 on `verdict: clean`, 2 on `must-fix`, 1 when the record is missing or wrong, 64 on bad use.
// Before any reviewer starts, the PR body must say, once and outside code fences, `Repro: <sha>`, naming a commit of the PR before its last
// or, for a failure already on the base, the base tip or an ancestor of it; or `Repro: none`; it exits 1 otherwise, so a bug fix's missing red commit costs no round. It also exits 1 when the body, a file
// the PR changes, or a local file a word of the body names holds the lead's checkout path, since the reviewer reruns the proof elsewhere.
// The ticket's key, title, description and review model come from the .runner/work.json the runner writes, found as
// `ticket.ts` finds it, so it works in a sub-lead's worktree, and in any folder from a session the runner started, too. When a `Fixes` line in the PR body names a sub-issue
// of the ticket, that sub-issue is the reviewer's goal, and the ticket and its other sub-issues are context only.
// It refuses a must-fix record whose blocking findings do not say, in `at_base`, what the same input did on the base commit.
// After three must-fix rounds on a PR it starts no reviewer, except one `cut` round once the lead has taken the failing part out,
// and a round on a PR whose latest record is clean, such as after a rebase.
// The reviewer runs with this folder first on PATH, so a PR's proof that calls `vm-slot`, `screen-lock` or `heavy-slot` by bare name
// runs as written. JOB_RUNNER_PI replaces the pi binary, and JOB_RUNNER_HEAD_WAIT_MS the minute, for tests.
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { configFile, linearClient, loadConfig } from './runner.ts';
import { reviewsDir } from './sessions.ts';
import { findWork } from './ticket.ts';

const REVIEW_PROMPT = path.join(import.meta.dirname, 'prompts', 'review.md');
const USAGE = 'usage: review.ts <pr url or number> --round <n> --trigger first|fix|rebase|cut [--same-head "<why>"]';

function fail(message: string, code = 1): never {
  console.error(`review: ${message}`);
  process.exit(code);
}

function run(cmd: string, args: string[]) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'pipe'] });
  if (r.status !== 0) fail(`${cmd} ${args.join(' ')} failed: ${(r.stderr || r.stdout || String(r.error)).trim()}`);
  return r.stdout;
}

function parseArgs(argv: string[]) {
  const opts: Record<string, string> = {};
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (['--round', '--trigger', '--same-head'].includes(argv[i]!)) opts[argv[i]!.slice(2)] = argv[++i] ?? '';
    else rest.push(argv[i]!);
  }
  const round = Number(opts.round);
  const sameHead = opts['same-head']?.trim();
  if (
    rest.length !== 1 ||
    !Number.isInteger(round) ||
    round < 1 ||
    !['first', 'fix', 'rebase', 'cut'].includes(opts.trigger!) ||
    sameHead === ''
  )
    fail(USAGE, 64);
  return { pr: rest[0]!, round, trigger: opts.trigger!, sameHead };
}

/** The record's header lines, up to the first blank line, as fields. */
function fields(body: string) {
  const out: Record<string, string> = {};
  for (const line of body.split('\n')) {
    if (!line.trim()) break;
    const at = line.indexOf(': ');
    if (at > 0) out[line.slice(0, at)] = line.slice(at + 2).trim();
  }
  return out;
}

type Finding = { must_fix?: boolean; caused_by_change?: boolean; where?: string; at_base?: unknown };
/** The blocking findings of a must-fix record that do not say what the same input did on the base commit, by place. */
function withoutBase(body: string): string[] {
  if (fields(body).verdict !== 'must-fix') return [];
  try {
    const json = body.slice(body.indexOf('\n\n'));
    const findings = JSON.parse(json.slice(json.indexOf('['), json.lastIndexOf(']') + 1)) as Finding[];
    const blocking = findings.filter((f) => f.must_fix && f.caused_by_change);
    if (!blocking.length) return ['no blocking finding in its JSON'];
    return blocking
      .filter((f) => typeof f.at_base !== 'string' || !f.at_base.trim())
      .map((f) => f.where ?? 'a finding with no place');
  } catch {
    return ['its findings are not a JSON array'];
  }
}

const { pr, round, trigger, sameHead } = parseArgs(process.argv.slice(2));
const askedBy = process.env.PI_SESSION_ID;
if (!askedBy)
  fail('PI_SESSION_ID is not set; run this from the lead or sub-lead Pi session that asks for the review', 64);

let work: ReturnType<typeof findWork>;
try {
  work = findWork(process.cwd(), process.env.PI_SESSION_FILE);
} catch (error) {
  fail((error as Error).message);
}

/** The runner-review records on the PR, oldest first. */
function records() {
  const { reviews } = JSON.parse(run('gh', ['pr', 'view', pr, '--json', 'reviews'])) as {
    reviews: { body: string; submittedAt: string }[];
  };
  return reviews.filter((r) => r.body.startsWith('runner-review v1'));
}

type Head = {
  url: string;
  number: number;
  headRefName: string;
  headRefOid: string;
  baseRefOid: string;
  body: string;
  commits: { oid: string }[];
};
const view = () =>
  JSON.parse(
    run('gh', ['pr', 'view', pr, '--json', 'url,number,headRefName,headRefOid,baseRefOid,body,commits']),
  ) as Head;
let head = view();
const repo = head.url.match(/github\.com\/([^/]+\/[^/]+)\/pull\//)?.[1] ?? fail(`not a GitHub PR url: ${head.url}`);

// GitHub's PR shows a push seconds after `git push` returns, so a round asked for right after a push would review the old
// head. A checkout of the PR's repo that holds its branch says which head the caller means.
const git = (...args: string[]) => spawnSync('git', args, { encoding: 'utf8' }).stdout?.trim() ?? '';
const origin = git('remote', 'get-url', 'origin').match(/github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?\/?$/)?.[1];
const tip =
  origin?.toLowerCase() === repo.toLowerCase()
    ? git('rev-parse', '--verify', '--quiet', `refs/heads/${head.headRefName}^{commit}`)
    : '';
const wait = Number(process.env.JOB_RUNNER_HEAD_WAIT_MS || 60_000);
if (tip && head.headRefOid !== tip)
  console.error(
    `review: GitHub shows ${head.headRefOid} as the head of ${head.url}; waiting for ${head.headRefName}'s tip ${tip}`,
  );
for (const deadline = Date.now() + wait; tip && head.headRefOid !== tip; head = view()) {
  if (Date.now() >= deadline)
    fail(
      `GitHub still shows ${head.headRefOid} as the head of ${head.url} after ${wait / 1000} s, but ${head.headRefName} here is at ${tip}. Push the branch, or pull GitHub's head, then ask again.`,
    );
  await sleep(1000);
}

/** The body without its Markdown code fences, whose `Repro:` lines are examples, not the PR's own. */
function unfenced(body: string) {
  const out: string[] = [];
  let close: RegExp | undefined;
  for (const line of body.split('\n')) {
    const open = line.match(/^ {0,3}(`{3,}|~{3,})/)?.[1];
    if (close) close = close.test(line) ? undefined : close;
    else if (open) close = new RegExp(`^ {0,3}\\${open[0]}{${open.length},}\\s*$`);
    else out.push(line);
  }
  return out.join('\n');
}
// A PR that fixes a bug names the commit with that bug's failing repro, which the fix must follow; any other PR says none.
const declared = new Set(
  [...unfenced(head.body).matchAll(/^Repro: +`?(none|[0-9a-f]{7,40})\b/gim)].map((m) => m[1]!.toLowerCase()),
);
if (declared.size > 1)
  fail(
    `the PR body has more than one \`Repro:\` line (${[...declared].join(', ')}); keep the one that names this PR's repro commit, or \`Repro: none\`.`,
  );
const reproLine =
  [...declared][0] ??
  fail(
    "the PR body has no `Repro:` line. A PR that fixes a bug says `Repro: <sha>`, the commit with that bug's failing repro, before the fix, or a base commit where it already fails; any other PR says `Repro: none`. A fix for a review finding needs no repro commit of its own.",
  );
/** The full sha of `sha` when it is the base tip or an ancestor of it: a failure already on the base needs no repro commit. */
function onBase(sha: string) {
  const r = spawnSync(
    'gh',
    ['api', `repos/${repo}/compare/${sha}...${head.baseRefOid}`, '--jq', '.status + " " + .merge_base_commit.sha'],
    { encoding: 'utf8' },
  );
  const [status, full] = r.status === 0 ? r.stdout.trim().split(' ') : [];
  return status === 'identical' || status === 'ahead' ? full : undefined;
}
const reproAt = head.commits.findIndex((c) => c.oid.startsWith(reproLine));
const baseRepro = reproLine !== 'none' && reproAt < 0 ? onBase(reproLine) : undefined;
if (reproLine !== 'none' && reproAt < 0 && !baseRepro)
  fail(
    `Repro: ${reproLine} is neither a commit of ${head.url} nor on its base ${head.baseRefOid}. A rewrite or rebase gives the repro commit a new sha; name it as it is now.`,
  );
if (reproLine !== 'none' && reproAt === head.commits.length - 1)
  fail(
    `Repro: ${reproLine} is the last commit of ${head.url}, so no fix follows it. Commit the failing repro first, then the fix.`,
  );
const repro =
  reproLine === 'none'
    ? 'Repro: none.'
    : baseRepro
      ? `Repro commit: ${baseRepro}, on the base, so the failure predates this PR.`
      : `Repro commit: ${head.commits[reproAt]!.oid}.`;

// The reviewer reruns the proof unchanged at the head in a detached worktree of its own, where a path into the lead's
// checkout reads the lead's files, not the head's (ALE-849). The lead's path is a prefix of each sub-lead's, so one
// search finds both, in the body, in the files the PR changes as they are at the head, and in local files the body names,
// such as a /tmp script. A file the PR leaves alone, such as a log on the base that records a lead's checkout, is not the proof's (ALE-897).
const home = os.homedir();
const inHome = work.dir.startsWith(`${home}/`) ? work.dir.slice(home.length) : undefined;
const forms = [work.dir, ...(inHome ? [`~${inHome}`, `$HOME${inHome}`, `\${HOME}${inHome}`] : [])];
const names = (text: string) => forms.some((form) => text.includes(form));
const found: string[] = names(head.body) ? ['the PR body'] : [];
const root = git('rev-parse', '--show-toplevel') || process.cwd();
const read = new Set<string>();
const mergeBase = run('gh', [
  'api',
  `repos/${repo}/compare/${head.baseRefOid}...${head.headRefOid}`,
  '--jq',
  '.merge_base_commit.sha',
]).trim();
const changed = spawnSync('git', ['diff', '--name-only', '-z', mergeBase, head.headRefOid], {
  cwd: root,
  encoding: 'utf8',
});
const files = changed.status === 0 ? changed.stdout.split('\0').filter(Boolean) : [];
const grep = files.length
  ? spawnSync(
      'git',
      [
        '--literal-pathspecs',
        'grep',
        '-l',
        '-F',
        ...forms.flatMap((form) => ['-e', form]),
        head.headRefOid,
        '--',
        ...files,
      ],
      { cwd: root, encoding: 'utf8' },
    )
  : undefined;
for (const line of grep?.status === 0 ? grep.stdout.trim().split('\n') : []) {
  read.add(path.join(root, line.slice(head.headRefOid.length + 1)));
  found.push(`${line.slice(head.headRefOid.length + 1)} at the head`);
}
// Each word of the body that is a file: an absolute, ~/ or relative path. A relative one is read from the root of the
// caller's checkout, where the lead runs its proof, and from each folder the body names, as after `cd /tmp/x`. The
// runner's own files in `.runner` name the checkout, and a body may mention them without running them.
const words = [
  ...new Set(
    head.body
      .replace(/\$\{?HOME\}?\//g, '~/')
      .replace(/(?:\$\{?PWD\}?|\$\(pwd\))\//g, './')
      .split(/[\s`'"()<>|;&=,[\]{}*]+/)
      .map((word) => word.replace(/[.:]+$/, '').replace(/^~(?=\/)/, home))
      .filter(Boolean),
  ),
];
const stat = (file: string) => {
  try {
    return statSync(file);
  } catch {
    return undefined;
  }
};
const folders = [
  root,
  ...words.map((word) => path.resolve(root, word)).filter((folder) => stat(folder)?.isDirectory()),
];
for (const word of words.filter((word) => !names(word))) {
  for (const file of new Set(folders.map((folder) => path.resolve(folder, word)))) {
    const it = stat(file);
    if (!it?.isFile() || it.size > 1 << 20 || read.has(file) || file.startsWith(path.join(work.dir, '.runner/')))
      continue;
    read.add(file);
    if (names(readFileSync(file, 'utf8')))
      found.push(`${file === path.resolve(root, word) ? word : file}, which the body names`);
  }
}
if (found.length)
  fail(
    `the proof names ${work.dir}, your checkout, in ${found.join('; ')}. The reviewer reruns each pasted command unchanged at the head in its own \`git worktree add --detach <dir> <head>\`, where that path holds your files, not the head's. Use paths relative to the repo root, put any script the proof runs in the PR or inline in its body, rerun the proof from such a worktree, and paste what it printed there.`,
  );
const fullTrigger = trigger === 'rebase' ? `rebase onto ${mergeBase}` : trigger;

// A lead's PR says `Fixes <sub-issue key>`, plain or as a Markdown link, and the last one also `Fixes <ticket key>`.
const fixed = [...head.body.matchAll(/^Fixes:? +\[?([A-Z][A-Z0-9]*-\d+)\b/gim)]
  .map((m) => m[1]!.toUpperCase())
  .filter((key) => key !== work.key);
type SubIssue = {
  identifier: string;
  title: string;
  url: string;
  description: string | null;
  state: { name: string; type: string };
};
let subIssues: SubIssue[] = [];
if (fixed.length) {
  try {
    const { issue } = await linearClient(loadConfig(configFile()), fetch).gql<{
      issue: { children: { nodes: SubIssue[] } };
    }>(
      'query SubIssues($id: String!) { issue(id: $id) { children(first: 100) { nodes { identifier title url description state { name type } } } } }',
      { id: work.id },
    );
    subIssues = issue.children.nodes;
  } catch (error) {
    fail(`could not read ${work.key}'s sub-issues from Linear: ${(error as Error).message}`);
  }
}
const goals = subIssues.filter((s) => fixed.includes(s.identifier));
const strays = fixed.filter((key) => !goals.some((s) => s.identifier === key));
if (strays.length)
  console.error(
    `review: ${strays.join(', ')} ${strays.length > 1 ? 'are not sub-issues' : 'is not a sub-issue'} of ${work.key}; ${goals.length ? 'leaving it out of the goal' : 'the goal is the ticket'}`,
  );
// A canceled sub-issue owns no work, so it is not a sibling the reviewer must leave alone.
const siblings = subIssues.filter((s) => !goals.includes(s) && s.state.type !== 'canceled');
const section = (s: SubIssue) => [`${s.identifier} (${s.state.name}): ${s.title} (${s.url})`, '', s.description ?? ''];

// `cwd` finds the reviewer's Pi session log, so the runner can count it against lead slots.
type Round = {
  sessionId: string;
  pid: number;
  started: string;
  name: string;
  round: string;
  trigger: string;
  askedBy: string;
  log: string;
  cwd: string;
};
const roundFile = path.join(reviewsDir(), `${repo.replace('/', '-')}-${head.number}-${head.headRefOid}-r${round}.json`);
const recordOf = (sessionId: string) =>
  records()
    .map((r) => r.body)
    .filter((body) => fields(body).session_id === sessionId)
    .at(-1);
// Pi renames its process, so ps shows no session id; a process with the reviewer's pid and start time is the reviewer,
// not a later process that reused its pid.
const startTime = (pid: number) =>
  spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim();
// A reviewer gone before its start time was read has no start time, and is not running.
const running = (r: Round) => r.started !== '' && startTime(r.pid) === r.started;
const earlier = existsSync(roundFile) ? (JSON.parse(readFileSync(roundFile, 'utf8')) as Round) : undefined;
const joined = earlier && (running(earlier) || recordOf(earlier.sessionId)) ? earlier : undefined;

const MUST_FIX_ROUNDS = 3;
// The first record refused for a missing at_base is left out, so one careless review costs no round; a second one counts, so asking again cannot loop.
const all = records();
const refused = all.findIndex((r) => withoutBase(r.body).length > 0);
const past = all.filter((_, i) => i !== refused).map((r) => fields(r.body));
// A refused review is not the last one, or the next round would see an empty diff and pass a fix nobody read.
const last = all.filter((r) => !withoutBase(r.body).length && fields(r.body).head).at(-1);
const lastFields = last && fields(last.body);
/** Whether the PR body was edited after `time`. `gh pr view` has no field for it. */
function bodyEditedSince(time: string) {
  const [owner, name] = repo.split('/');
  const query = `{ repository(owner: "${owner}", name: "${name}") { pullRequest(number: ${head.number}) { lastEditedAt } } }`;
  const { data } = JSON.parse(run('gh', ['api', 'graphql', '-f', `query=${query}`])) as {
    data: { repository: { pullRequest: { lastEditedAt: string | null } } };
  };
  const edited = data.repository.pullRequest.lastEditedAt;
  return edited !== null && Date.parse(edited) > Date.parse(time);
}
if (!joined) {
  const failed = past.filter((r) => r.verdict === 'must-fix').length;
  if (trigger === 'cut' && failed < MUST_FIX_ROUNDS)
    fail(`a cut round comes after ${MUST_FIX_ROUNDS} must-fix rounds; ${head.url} had ${failed}`, 64);
  const judge = path.join(import.meta.dirname, 'prompts', 'judge.md');
  const cut = past.some((r) => r.trigger === 'cut');
  if (cut && (trigger === 'cut' || past.at(-1)?.verdict !== 'clean'))
    fail(
      `${head.url} already had its one cut round, so it gets no more. Follow the end of "After the third must-fix round" in ${judge}: close the PR, file the Fire ticket and cancel this one.`,
    );
  if (failed >= MUST_FIX_ROUNDS && past.at(-1)?.verdict !== 'clean') {
    if (trigger !== 'cut')
      fail(
        `${head.url} had ${failed} must-fix rounds, so it gets no more fix rounds. Follow "After the third must-fix round" in ${judge}: cut the failing part out and ask for one round with --trigger cut, or redo the piece in a new PR.`,
      );
  }
  if (
    trigger === 'fix' &&
    !sameHead &&
    last &&
    lastFields?.head === head.headRefOid &&
    !bodyEditedSince(last.submittedAt)
  )
    fail(
      `nothing was pushed to ${head.url} since its last review: round ${lastFields.round} already reviewed its head, ${lastFields.head}. Commit, then push, then ask again, each after the one before it has ended, not as parallel tool calls. If the fix changes no code, edit the PR body first, or pass --same-head "<why this head needs a new round>".`,
    );
}

const sessionId = joined?.sessionId ?? randomUUID();
const name = `review ${work.key} PR ${head.number} round ${round}`;
// The reviewer reads the diff file by file against the base, and a later round starts from the last head reviewed.
const lastHead = round > 1 ? lastFields?.head : undefined;
const why =
  sameHead && lastHead === head.headRefOid
    ? ` Why the same head gets a new round: ${sameHead.replace(/\.$/, '')}.`
    : '';
const facts = `round ${round}, trigger ${fullTrigger}. Head commit: ${head.headRefOid}. asked_by: ${askedBy}. Base commit: ${head.baseRefOid}.${lastHead ? ` Last reviewed head: ${lastHead}.` : ''}${why} ${repro}`;
const task = (
  goals.length
    ? [
        `Review PR ${head.url} for ${goals.map((s) => s.identifier).join(' and ')}, part of ${work.key}, ${facts} Goal: ${goals.map((s) => `${s.title} (${s.url})`).join('; ')}. Follow ${REVIEW_PROMPT}.`,
        '',
        `The goal, the sub-issue${goals.length > 1 ? 's' : ''} this PR fixes:`,
        ...goals.flatMap((s) => ['', ...section(s)]),
        '',
        `The parent ticket, context only: ${work.key}: ${work.title} (${work.url})`,
        '',
        work.description,
        '',
        `${work.key}'s other sub-issues, whose work belongs to other PRs:`,
        ...(siblings.length ? siblings.flatMap((s) => ['', ...section(s)]) : ['', 'none']),
      ]
    : [
        `Review PR ${head.url} for ${work.key}, ${facts} Goal: ${work.title} (${work.url}). Follow ${REVIEW_PROMPT}.`,
        '',
        'The ticket:',
        '',
        work.description,
      ]
).join('\n');
let reviewer: Round;
if (joined) {
  reviewer = joined;
  console.error(
    `review: ${joined.name} already ran or runs on head ${head.headRefOid}, session ${joined.sessionId}, log ${joined.log}; waiting on it`,
  );
} else {
  const log = roundFile.replace(/\.json$/, `-${sessionId}.log`);
  mkdirSync(path.dirname(roundFile), { recursive: true });
  const out = openSync(log, 'w');
  // No codemode: the reviewer reads every line of each diff, so a script saves it nothing, and
  // batching diffs into one script result passed the output cap and lost its middle (ALE-265).
  const child = spawn(
    process.env.JOB_RUNNER_PI || 'pi',
    [
      '-p',
      '--session-id',
      sessionId,
      '--name',
      name,
      '--model',
      work.models.review,
      '--exclude-tools',
      'codemode',
      '--append-system-prompt',
      REVIEW_PROMPT,
      task,
    ],
    {
      detached: true,
      stdio: ['ignore', out, out],
      env: { ...process.env, PATH: `${import.meta.dirname}:${process.env.PATH}` },
    },
  );
  reviewer = {
    sessionId,
    pid: child.pid!,
    started: startTime(child.pid!),
    name,
    round: String(round),
    trigger: fullTrigger,
    askedBy,
    log,
    cwd: process.cwd(),
  };
  writeFileSync(roundFile, JSON.stringify(reviewer));
  console.error(
    `review: ${name}, head ${head.headRefOid}, session ${sessionId}, model ${work.models.review}, log ${log}`,
  );
}
while (running(reviewer)) await sleep(1000);
const said = () => `The reviewer ended and said:\n${readFileSync(reviewer.log, 'utf8')}`;

const record = recordOf(sessionId);
if (!record) fail(`no runner-review record with session_id ${sessionId} on ${head.url}. ${said()}`);
const got = fields(record);
const want = { head: head.headRefOid, round: reviewer.round, trigger: reviewer.trigger, asked_by: reviewer.askedBy };
const wrong = Object.entries(want).filter(([field, value]) => got[field] !== value);
if (wrong.length) {
  // A wrong record ends this reviewer's claim on the head, so asking again starts a new one.
  rmSync(roundFile, { force: true });
  fail(
    `the record does not match this round: ${wrong.map(([field, value]) => `${field} is ${got[field] ?? 'missing'}, not ${value}`).join('; ')}. Ask for a new round.\n\n${record}`,
  );
}
const unproven = withoutBase(record);
if (unproven.length) {
  rmSync(roundFile, { force: true });
  fail(
    `the review blocks without saying what the base does: ${unproven.join('; ')}. Each blocking finding needs at_base. Do not fix anything for it; run the same command again for a new review.\n\n${record}`,
  );
}
console.log(record);
process.exit(got.verdict === 'clean' ? 0 : 2);
