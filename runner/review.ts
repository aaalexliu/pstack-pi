#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { configFile, loadConfig } from './config.ts';
import { linearClient } from './linear.ts';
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

function headerFields(body: string) {
  const out: Record<string, string> = {};
  for (const line of body.split('\n')) {
    if (!line.trim()) break;
    const at = line.indexOf(': ');
    if (at > 0) out[line.slice(0, at)] = line.slice(at + 2).trim();
  }
  return out;
}

type Finding = { must_fix?: boolean; caused_by_change?: boolean; where?: string; at_base?: unknown };
function blockersMissingAtBase(body: string): string[] {
  if (headerFields(body).verdict !== 'must-fix') return [];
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

function recordsOldestFirst() {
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

const git = (...args: string[]) => spawnSync('git', args, { encoding: 'utf8' }).stdout?.trim() ?? '';
const origin = git('remote', 'get-url', 'origin').match(/github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?\/?$/)?.[1];
const branchTipHere =
  origin?.toLowerCase() === repo.toLowerCase()
    ? git('rev-parse', '--verify', '--quiet', `refs/heads/${head.headRefName}^{commit}`)
    : '';
const headWaitMs = Number(process.env.JOB_RUNNER_HEAD_WAIT_MS || 60_000);
if (branchTipHere && head.headRefOid !== branchTipHere)
  console.error(
    `review: GitHub shows ${head.headRefOid} as the head of ${head.url}; waiting for ${head.headRefName}'s tip ${branchTipHere}`,
  );
for (const deadline = Date.now() + headWaitMs; branchTipHere && head.headRefOid !== branchTipHere; head = view()) {
  if (Date.now() >= deadline)
    fail(
      `GitHub still shows ${head.headRefOid} as the head of ${head.url} after ${headWaitMs / 1000} s, but ${head.headRefName} here is at ${branchTipHere}. Push the branch, or pull GitHub's head, then ask again.`,
    );
  await sleep(1000);
}

function withoutCodeFences(body: string) {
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
const declared = new Set(
  [...withoutCodeFences(head.body).matchAll(/^Repro: +`?(none|[0-9a-f]{7,40})\b/gim)].map((m) => m[1]!.toLowerCase()),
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
function fullShaIfOnBase(sha: string) {
  const r = spawnSync(
    'gh',
    ['api', `repos/${repo}/compare/${sha}...${head.baseRefOid}`, '--jq', '.status + " " + .merge_base_commit.sha'],
    { encoding: 'utf8' },
  );
  const [status, full] = r.status === 0 ? r.stdout.trim().split(' ') : [];
  return status === 'identical' || status === 'ahead' ? full : undefined;
}
const reproAt = head.commits.findIndex((c) => c.oid.startsWith(reproLine));
const baseRepro = reproLine !== 'none' && reproAt < 0 ? fullShaIfOnBase(reproLine) : undefined;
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

const home = os.homedir();
const inHome = work.dir.startsWith(`${home}/`) ? work.dir.slice(home.length) : undefined;
const forms = [work.dir, ...(inHome ? [`~${inHome}`, `$HOME${inHome}`, `\${HOME}${inHome}`] : [])];
const namesCheckout = (text: string) => forms.some((form) => text.includes(form));
const found: string[] = namesCheckout(head.body) ? ['the PR body'] : [];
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
const bodyWords = [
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
  ...bodyWords.map((word) => path.resolve(root, word)).filter((folder) => stat(folder)?.isDirectory()),
];
for (const word of bodyWords.filter((word) => !namesCheckout(word))) {
  for (const file of new Set(folders.map((folder) => path.resolve(folder, word)))) {
    const it = stat(file);
    if (!it?.isFile() || it.size > 1 << 20 || read.has(file) || file.startsWith(path.join(work.dir, '.runner/')))
      continue;
    read.add(file);
    if (namesCheckout(readFileSync(file, 'utf8')))
      found.push(`${file === path.resolve(root, word) ? word : file}, which the body names`);
  }
}
if (found.length)
  fail(
    `the proof names ${work.dir}, your checkout, in ${found.join('; ')}. The reviewer reruns each pasted command unchanged at the head in its own \`git worktree add --detach <dir> <head>\`, where that path holds your files, not the head's. Use paths relative to the repo root, put any script the proof runs in the PR or inline in its body, rerun the proof from such a worktree, and paste what it printed there.`,
  );
const fullTrigger = trigger === 'rebase' ? `rebase onto ${mergeBase}` : trigger;

const fixedKeys = [...head.body.matchAll(/^Fixes:? +\[?([A-Z][A-Z0-9]*-\d+)\b/gim)]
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
if (fixedKeys.length) {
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
const goals = subIssues.filter((s) => fixedKeys.includes(s.identifier));
const strays = fixedKeys.filter((key) => !goals.some((s) => s.identifier === key));
if (strays.length)
  console.error(
    `review: ${strays.join(', ')} ${strays.length > 1 ? 'are not sub-issues' : 'is not a sub-issue'} of ${work.key}; ${goals.length ? 'leaving it out of the goal' : 'the goal is the ticket'}`,
  );
const siblingsNotCanceled = subIssues.filter((s) => !goals.includes(s) && s.state.type !== 'canceled');
const section = (s: SubIssue) => [`${s.identifier} (${s.state.name}): ${s.title} (${s.url})`, '', s.description ?? ''];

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
  recordsOldestFirst()
    .map((r) => r.body)
    .filter((body) => headerFields(body).session_id === sessionId)
    .at(-1);
const NO_SUCH_PROCESS = '';
const startTime = (pid: number) =>
  spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim();
const running = (r: Round) => r.started !== NO_SUCH_PROCESS && startTime(r.pid) === r.started;
const earlier = existsSync(roundFile) ? (JSON.parse(readFileSync(roundFile, 'utf8')) as Round) : undefined;
const joined = earlier && (running(earlier) || recordOf(earlier.sessionId)) ? earlier : undefined;

const MUST_FIX_ROUNDS = 3;
const all = recordsOldestFirst();
const firstRefused = all.findIndex((r) => blockersMissingAtBase(r.body).length > 0);
const past = all.filter((_, i) => i !== firstRefused).map((r) => headerFields(r.body));
const lastAccepted = all.filter((r) => !blockersMissingAtBase(r.body).length && headerFields(r.body).head).at(-1);
const lastAcceptedFields = lastAccepted && headerFields(lastAccepted.body);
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
    lastAccepted &&
    lastAcceptedFields?.head === head.headRefOid &&
    !bodyEditedSince(lastAccepted.submittedAt)
  )
    fail(
      `nothing was pushed to ${head.url} since its last review: round ${lastAcceptedFields.round} already reviewed its head, ${lastAcceptedFields.head}. Commit, then push, then ask again, each after the one before it has ended, not as parallel tool calls. If the fix changes no code, edit the PR body first, or pass --same-head "<why this head needs a new round>".`,
    );
}

const sessionId = joined?.sessionId ?? randomUUID();
const name = `review ${work.key} PR ${head.number} round ${round}`;
const lastAcceptedHead = round > 1 ? lastAcceptedFields?.head : undefined;
const why =
  sameHead && lastAcceptedHead === head.headRefOid
    ? ` Why the same head gets a new round: ${sameHead.replace(/\.$/, '')}.`
    : '';
const facts = `round ${round}, trigger ${fullTrigger}. Head commit: ${head.headRefOid}. asked_by: ${askedBy}. Base commit: ${head.baseRefOid}.${lastAcceptedHead ? ` Last reviewed head: ${lastAcceptedHead}.` : ''}${why} ${repro}`;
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
        ...(siblingsNotCanceled.length ? siblingsNotCanceled.flatMap((s) => ['', ...section(s)]) : ['', 'none']),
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
      'codemode,pstack_todo,pstack_config,subagent,subagents_list,subagent_resume,subagent_interrupt',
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
const got = headerFields(record);
const want = { head: head.headRefOid, round: reviewer.round, trigger: reviewer.trigger, asked_by: reviewer.askedBy };
const wrong = Object.entries(want).filter(([field, value]) => got[field] !== value);
if (wrong.length) {
  rmSync(roundFile, { force: true });
  fail(
    `the record does not match this round: ${wrong.map(([field, value]) => `${field} is ${got[field] ?? 'missing'}, not ${value}`).join('; ')}. Ask for a new round.\n\n${record}`,
  );
}
const unproven = blockersMissingAtBase(record);
if (unproven.length) {
  rmSync(roundFile, { force: true });
  fail(
    `the review blocks without saying what the base does: ${unproven.join('; ')}. Each blocking finding needs at_base. Do not fix anything for it; run the same command again for a new review.\n\n${record}`,
  );
}
console.log(record);
process.exit(got.verdict === 'clean' ? 0 : 2);
