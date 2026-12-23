import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { copiesOff, copyCheckout, copyOff, refreshSeed } from './checkout.ts';
import {
  ASK_LEAD,
  linearClient,
  message,
  newest,
  type Blocker,
  type Child,
  type Comment,
  type Event,
  type Fetch,
  type Issue,
} from './linear.ts';
import { checkouts, processes, reap, scratch } from './reap.ts';
import { createDueRoutines, parseSchedule, ROUTINE_MARK, startHold, type Routine } from './routines.ts';
import { agentDir, lastMessage, reviewers, sessionFolder } from './sessions.ts';
import { exactSession, shQuote } from './shell.ts';
import { sleep } from './timers.ts';
import {
  excludeRunnerFolder,
  gitAddWorktree,
  gitCheckout,
  gitDiff,
  gitFetch,
  gitGetOrigin,
  gitOnBranch,
  gitPruneWorktrees,
  gitRevParse,
  gitStatus,
  heldPi,
  investigatorPi,
  leadPi,
  makeCheckoutsFolder,
  makeGitInfoFolder,
  makeNoRepoFolder,
  ping,
  removeFailedCopy,
  scriptTokenCommand,
  swapUsage,
  tmuxKillSession,
  tmuxNewSession,
  tmuxRead,
  tmuxSendKeys,
  tmuxSetEnvironment,
  tmuxTagSession,
  tokenCommand,
  webhookServer,
} from './writes.ts';

export { linearClient };

export type Repo = { path: string; base: string; worktreeRoot?: string; merge?: boolean };
export type Config = {
  linearTokenCommand: string;
  ghTokenCommand?: string;
  team: string;
  runnerUser: string;
  askAssignee: string;
  repos: Record<string, Repo>;
  models: { lead: string; review: string };
  thinking: string;
  pollSeconds: number;
  webhookSecretCommand?: string;
  webhookPort: number;
  maxLeads: number;
  maxSwapInsPerMinute: number;
  vmLocalFallbackSlots?: number;
  stallMinutes: number;
  toolQuietMinutes: number;
  host: string;
  worktreeRoot: string;
  routines?: Routine[];
  pingUrl?: string;
};
export type Ticket = {
  id: string;
  state: string;
  priority: number;
  asking: boolean;
  description: string;
  createdAt: string;
  mine: Comment[];
  children: Child[];
  events: Event[];
  blockers: Blocker[] | null;
};
export type Work = {
  id: string;
  key: string;
  title: string;
  url: string;
  description: string;
  repo: string;
  branch: string;
  dir: string;
  models: { lead: string; review: string };
};
type Ctx = {
  config: Config;
  linear: ReturnType<typeof linearClient>;
  quiet: Map<string, { mark: string; mine: Comment[] }>;
  reacted: Set<string>;
  webhook: boolean;
  listeningSince: string;
  handled: Set<string>;
  webhookAt: Map<string, string>;
  typedAt: Map<string, number>;
};
type Move =
  | { kind: 'wait' }
  | { kind: 'start'; events: Event[] }
  | { kind: 'hold'; events: Event[]; reason: string }
  | { kind: 'ask'; why?: string };

const RUNNER = fileURLToPath(new URL('./', import.meta.url));
const PROMPTS = fileURLToPath(new URL('./prompts/', import.meta.url));
const SUBAGENT_DONE = fileURLToPath(
  new URL('../extensions/interactive-subagents/pi-extension/subagents/subagent-done.ts', import.meta.url),
);
const KEEP_ENV = ['PI_AUTH_PROFILE', 'PI_CODING_AGENT_DIR', 'JOB_RUNNER_CONFIG'];
export const repoLabels = (config: Config) =>
  Object.entries(config.repos)
    .map(([label, repo]) => `${label} (${path.basename(repo.path)})`)
    .join(', ');
export const configFile = () =>
  process.env.JOB_RUNNER_CONFIG ?? path.join(os.homedir(), '.config', 'job-runner', 'config.json');
const slowedDown = (f = process.env.JOB_RUNNER_BACKPRESSURE ?? '/tmp/runner-backpressure') =>
  existsSync(f) ? readFileSync(f, 'utf8').split('\n')[0]!.trim() || `${f} exists` : null;

type Defaulted =
  | 'thinking'
  | 'pollSeconds'
  | 'webhookPort'
  | 'maxLeads'
  | 'maxSwapInsPerMinute'
  | 'stallMinutes'
  | 'toolQuietMinutes'
  | 'host';
type ConfigFile = Omit<Config, Defaulted> & Partial<Pick<Config, Defaulted>>;

export function loadConfig(file: string): Config {
  const raw = JSON.parse(readFileSync(file, 'utf8')) as ConfigFile;
  for (const key of [
    'linearTokenCommand',
    'team',
    'runnerUser',
    'askAssignee',
    'repos',
    'models',
    'worktreeRoot',
  ] as const) {
    if (!raw[key]) throw new Error(`${file}: missing "${key}"`);
  }
  if (!raw.models.lead || !raw.models.review) throw new Error(`${file}: "models" needs "lead" and "review"`);
  for (const [label, r] of Object.entries(raw.repos)) {
    if ('merge' in r && typeof r.merge !== 'boolean')
      throw new Error(`${file}: "repos.${label}.merge" must be true or false`);
    if ('worktreeRoot' in r && !(typeof r.worktreeRoot === 'string' && path.isAbsolute(r.worktreeRoot)))
      throw new Error(`${file}: "repos.${label}.worktreeRoot" must be an absolute path`);
  }
  for (const r of raw.routines ?? []) parseSchedule(r.schedule);
  return {
    thinking: 'high',
    pollSeconds: 30,
    webhookPort: 8787,
    maxLeads: 2,
    maxSwapInsPerMinute: 150_000,
    stallMinutes: 5,
    toolQuietMinutes: 60,
    host: os.hostname().replace(/\.local$/, ''),
    ...raw,
  };
}

const tail = (text: string, lines: number) => text.trimEnd().split('\n').slice(-lines).join('\n');

export function put(file: string, content: string) {
  const temp = `${file}.${process.pid}.tmp`;
  const fd = openSync(temp, 'w');
  try {
    writeSync(fd, content);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, file);
}
const readOr = (file: string) => (existsSync(file) ? readFileSync(file, 'utf8') : null);

export function commands(w: Pick<Work, 'key' | 'dir'>, host: string) {
  const ssh = (...remote: string[]) => `ssh -t ${shQuote(host)} ${shQuote(remote.join(' '))}`;
  return {
    watch: ssh('tmux attach -t', shQuote(exactSession(w.key))),
    takeOver: ssh(
      'touch',
      shQuote(path.join(w.dir, '.runner', 'takeover')),
      '&& tmux attach -t',
      shQuote(exactSession(w.key)),
    ),
    stop: ssh('tmux kill-session -t', shQuote(exactSession(w.key))),
  };
}

export function renderStatus(w: Pick<Work, 'key' | 'dir' | 'branch'>, sessionId: string, host: string, state: string) {
  const c = commands(w, host);
  return [
    `**Runner:** ${state}`,
    '',
    `- Host: ${host}`,
    `- tmux session: \`${w.key}\``,
    `- Session id: \`${sessionId}\``,
    w.branch
      ? `- Worktree: \`${w.dir}\` on \`${w.branch}\``
      : `- Folder: \`${w.dir}\`, with no repo until the lead adds a repo label`,
    `- Watch or steer: \`${c.watch}\``,
    `- Take over (no stall nudges until you quit Pi): \`${c.takeOver}\``,
  ].join('\n');
}

export function startBlock(o: {
  held: Record<'lead' | 'sub-lead' | 'reviewer', number>;
  maxLeads: number;
  slowed?: string | null;
  swapMB: number;
  started: number;
}): string | null {
  const busy = Object.values(o.held).reduce((sum, n) => sum + n, 0);
  if (busy >= o.maxLeads)
    return `all ${o.maxLeads} lead slots are busy (${Object.entries(o.held)
      .filter(([, n]) => n)
      .map(([what, n]) => `${n} ${what}${n === 1 ? '' : 's'}`)
      .join(', ')})`;
  if (o.slowed) return `the Mac is slowed down: ${o.slowed}`;
  const used = `the Mac uses ${Math.round(o.swapMB).toLocaleString('en-US')} MB of swap`;
  if (o.swapMB > 8192) return `${used}, over the 8,192 MB limit`;
  return o.started && o.swapMB > 4096
    ? `${used}, over 4,096 MB, so the runner starts one lead a pass and started one already`
    : null;
}

const needsScreen = (description: string) => /^Needs:\s*screen\s*$/im.test(description);

const runningEntry = (w: Work) => ({
  key: w.key,
  title: w.title,
  tmux: w.key,
  worktree: w.dir,
  sessionId: sessionId(w),
  needsScreen: needsScreen(w.description),
});
const runningFile = (config: Config) => path.join(config.worktreeRoot, 'running.json');

function writeRunning(config: Config, running: Work[]) {
  mkdirSync(config.worktreeRoot, { recursive: true });
  put(runningFile(config), `${JSON.stringify(running.map(runningEntry), null, 2)}\n`);
}

const rf = (w: Pick<Work, 'dir'>, name: string) => path.join(w.dir, '.runner', name);
const sessionId = (w: Work) => readOr(rf(w, 'session-id'))?.trim() ?? '';
type State = { seen: string; dir?: string; stall?: { nudgedAt: number; investigatedAt?: number } };
const stateFile = (config: Config, key: string) => path.join(config.worktreeRoot, '.state', `${key}.json`);
export function readState(config: Config, w: Pick<Work, 'dir' | 'key'>): State | null {
  const file = stateFile(config, w.key);
  if (!existsSync(file)) {
    if (existsSync(rf(w, 'session-id'))) throw new Error(`${file} is missing`);
    return null;
  }
  let s: State | undefined;
  try {
    s = JSON.parse(readFileSync(file, 'utf8')) as State;
  } catch {
    s = undefined;
  }
  if (
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/.test(String(s?.seen)) ||
    !Number.isFinite(Date.parse(s!.seen)) ||
    (s!.stall && typeof s!.stall.nudgedAt !== 'number')
  )
    throw new Error(`${file} is corrupt`);
  return s!.dir && s!.dir !== w.dir ? null : s!;
}
const writeState = (config: Config, key: string, state: State) => {
  mkdirSync(path.dirname(stateFile(config, key)), { recursive: true });
  put(stateFile(config, key), JSON.stringify(state));
};

function inLog(w: Work, text: string) {
  const id = sessionId(w);
  const needle = `"role":"user","content":[{"type":"text","text":${JSON.stringify(text)}}]`;
  return [...new Set([w.dir, realpathSync(w.dir)])]
    .map(sessionFolder)
    .some(
      (folder) =>
        existsSync(folder) &&
        readdirSync(folder).some(
          (f) => f.endsWith(`_${id}.jsonl`) && readFileSync(path.join(folder, f), 'utf8').includes(needle),
        ),
    );
}

function eventText(w: Work, ticket: Ticket, e: Event) {
  const child = ticket.children.find((c) => c.id === e.issue);
  const where = child ? `on sub-issue ${child.identifier} "${child.title}"` : 'on the ticket';
  let what = e.what
    .replace(/^\S+: /, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (what.length > 1500) what = `${what.slice(0, 1500)}...`;
  return `Linear event on ${w.key} while you run, ${where}: ${what}${e.comment?.url ? ` (${e.comment.url})` : ''}. Read it and act on it.`;
}

function advanceSeen(ctx: Ctx, w: Work, ticket: Ticket, events: Event[]) {
  const done = events.findIndex((e) => !inLog(w, eventText(w, ticket, e)));
  const seen = done === -1 ? events : events.slice(0, done);
  if (seen.length) writeState(ctx.config, w.key, { ...readState(ctx.config, w), seen: seen.at(-1)!.at });
  return done === -1 ? [] : events.slice(done);
}

async function typeIntoLead(ctx: Ctx, w: Work, ticket: Ticket, events: Event[]) {
  if (
    !existsSync(rf(w, 'pane')) ||
    existsSync(rf(w, 'held')) ||
    existsSync(rf(w, 'takeover')) ||
    !(await leadSessions()).some((s) => s.key === w.key)
  )
    return;
  const target = readOr(rf(w, 'pane'))!.trim();
  let typed = false;
  for (const e of advanceSeen(ctx, w, ticket, events)) {
    const text = eventText(w, ticket, e);
    if (Date.now() - (ctx.typedAt.get(text) ?? 0) < 60_000) continue;
    await tmuxSendKeys(target, w.dir, '-l', text);
    await tmuxSendKeys(target, w.dir, 'Enter');
    ctx.typedAt.set(text, Date.now());
    typed = true;
  }
  await react(ctx, events);
  if (typed)
    await status(
      ctx,
      w,
      `Lead running. Passed to the running lead: ${events.at(-1)!.what.split('\n')[0]!.slice(0, 120)}`,
    );
}

const blockersOf = (issue: Issue) =>
  issue.inverseRelations.pageInfo.hasNextPage
    ? null
    : issue.inverseRelations.nodes.filter((r) => r.type === 'blocks').map((r) => r.issue);
const touched = (issue: Issue) => [issue, ...issue.children.nodes].map(newest).sort().at(-1)!;

function newEvents(ticket: Ticket, attempted: string | null): Event[] {
  const since = attempted ?? '';
  const filed = since
    ? []
    : [
        {
          at: ticket.createdAt,
          what: ticket.description.includes(ROUTINE_MARK) ? 'A routine filed this ticket.' : 'The ticket was filed.',
        },
      ];
  const events = [...filed, ...ticket.events.filter((e) => e.at > since)];
  if (events.length || ticket.state !== 'unstarted' || ticket.asking) return events;
  return [{ at: since, issue: ticket.id, what: 'The ticket is back in Todo, and nothing holds it now.' }];
}

export function nextMove(ticket: Ticket, attempted: string | null, now = new Date()): Move {
  const events = newEvents(ticket, attempted);
  if (!events.length) return ticket.asking ? { kind: 'wait' } : { kind: 'ask' };
  if (ticket.state !== 'unstarted') return { kind: 'start', events };
  if (!ticket.blockers)
    return {
      kind: 'hold',
      events,
      reason: 'over 50 issues relate to it, more than the runner reads, so it cannot tell whether a blocker is open',
    };
  const link = (b: Blocker) => `[${b.identifier}](${b.url})`;
  const canceled = ticket.blockers.filter((b) => b.state.type === 'canceled');
  if (canceled.length && ticket.asking) return { kind: 'wait' };
  const unasked = canceled.filter((b) => !ticket.mine.some((c) => ASK_LEAD.test(c.body) && c.body.includes(link(b))));
  if (unasked.length) {
    const many = unasked.length > 1;
    return {
      kind: 'ask',
      why: `${many ? 'blockers' : 'blocker'} ${unasked.map(link).join(', ')} ${many ? 'were' : 'was'} canceled, so this work may no longer make sense`,
    };
  }
  const open = ticket.blockers.filter((b) => !['completed', 'canceled'].includes(b.state.type));
  const reason = [open.length ? `blocked by ${open.map(link).join(', ')}` : null, startHold(ticket.description, now)]
    .filter(Boolean)
    .join(', and ');
  return reason ? { kind: 'hold', events, reason } : { kind: 'start', events };
}

async function ack(ctx: Ctx, w: Work, ticket: Ticket, events: Event[], reason: string) {
  const latest = events.at(-1)!;
  if (ticket.mine.some((c) => c.body.startsWith('Seen.') && c.createdAt > latest.at)) return;
  await ctx.linear.comment(
    latest.comment?.issueId ?? w.id,
    `Seen. Waiting to start: ${reason}.`,
    latest.comment?.thread,
  );
}

async function react(ctx: Ctx, events: Event[]) {
  for (const { comment } of events) {
    if (!comment || comment.reacted || ctx.reacted.has(comment.id)) continue;
    ctx.reacted.add(comment.id);
    try {
      await ctx.linear.react(comment.id);
    } catch (error) {
      console.error(`could not react to comment ${comment.id}`, error);
    }
  }
}

const repoLocks = new Map<string, Promise<unknown>>();
function checkout(ctx: Ctx, repo: Repo, w: Work) {
  const next = (repoLocks.get(repo.path) ?? Promise.resolve()).catch(() => {}).then(() => makeCheckout(ctx, repo, w));
  repoLocks.set(repo.path, next);
  return next;
}

async function makeCheckout({ config, linear }: Ctx, repo: Repo, w: Work): Promise<string | undefined> {
  let fellBack: string | undefined;
  if (existsSync(w.dir)) {
    const origin = async (dir: string) => (await gitGetOrigin('spawnResult', dir)).out.trim();
    const top = await gitRevParse('spawnResult', w.dir, '--show-toplevel');
    const ours =
      top.code === 0 &&
      realpathSync(top.out.trim()) === realpathSync(w.dir) &&
      (await origin(w.dir)) === (await origin(repo.path));
    if (!ours)
      throw new Error(`${w.dir} exists but is not a worktree or copy of ${repo.path}, so the runner left it alone.`);
  } else if (!(await copiesOff(config, async (key) => (await linear.ticket(key)).closed))) {
    try {
      const seed = path.join(path.dirname(w.dir), '.seeds', encodeURIComponent(w.repo));
      await refreshSeed(repo, seed);
      await copyCheckout(seed, w.dir, w.branch, repo.base);
    } catch (error) {
      removeFailedCopy(w.dir);
      fellBack = message(error);
    }
  }
  if (!existsSync(w.dir)) {
    await gitFetch('spawn', repo.path, 'origin', repo.base);
    await gitPruneWorktrees('spawn', repo.path);
    makeCheckoutsFolder(w.dir);
    const known =
      (await gitRevParse('spawnResult', repo.path, '--verify', '--quiet', `refs/heads/${w.branch}`)).code === 0;
    await gitAddWorktree(repo.path, ...(known ? [w.dir, w.branch] : ['-b', w.branch, w.dir, `origin/${repo.base}`]));
  }
  const exclude = path.join(
    path.resolve(w.dir, await gitRevParse('spawn', w.dir, '--git-common-dir')),
    'info',
    'exclude',
  );
  if (!existsSync(exclude) || !readFileSync(exclude, 'utf8').split('\n').includes('.runner/')) {
    makeGitInfoFolder(exclude);
    excludeRunnerFolder(exclude);
  }
  mkdirSync(path.join(w.dir, '.runner'), { recursive: true });
  return fellBack;
}

const CHECKOUT = fileURLToPath(new URL('..', import.meta.url));

export async function deploy(dir = CHECKOUT): Promise<boolean> {
  if (await gitOnBranch(dir)) return false;
  await gitFetch('spawn', dir, '--quiet', 'origin', 'main');
  const [from, to] = [await gitRevParse('spawn', dir, 'HEAD'), await gitRevParse('spawn', dir, 'origin/main')];
  if (from === to) return false;
  const edits = await gitStatus('spawn', dir, '--untracked-files=no');
  if (edits)
    throw new Error(
      `The runner checkout ${dir} has local edits, so it stays at ${from.slice(0, 7)}, not origin/main ${to.slice(0, 7)}:\n${edits}`,
    );
  await gitCheckout('spawn', dir, '--quiet', '--detach', to);
  console.log(`Moved the runner checkout ${dir} from ${from.slice(0, 7)} to origin/main ${to.slice(0, 7)}`);
  return (await gitDiff('spawnResult', dir, from, to, 'runner/*.ts', ':!runner/*.test.ts')).code !== 0;
}

async function redeploy(stop: () => Promise<unknown>) {
  try {
    if (!(await deploy())) return;
  } catch (error) {
    console.error('moving the runner checkout to origin/main failed; the next poll tries again', error);
    return;
  }
  console.log('The runner code changed, so the runner exits for launchd to start it again');
  await stop();
  process.exit(0);
}

async function status(ctx: Ctx, w: Work, state: string) {
  const body = renderStatus(w, sessionId(w), ctx.config.host, state);
  const mine = await ctx.linear.statusComment(w.id);
  if (mine) await ctx.linear.editComment(mine.id, body);
  else await ctx.linear.comment(w.id, body);
}

const alexMerges = (config: Config, w: Pick<Work, 'repo'>) => !!w.repo && config.repos[w.repo]!.merge === false;

function startMessage(ctx: Ctx, w: Work, events: Event[], running: Work[], fellBack?: string) {
  return [
    `Issue ${w.key}: ${w.title}`,
    w.url,
    '',
    w.description,
    '',
    `Linear issue id: ${w.id}. Team: ${ctx.config.team}. Alex in Linear: ${ctx.config.askAssignee}.`,
    `${w.repo ? `Branch: ${w.branch}. Base: ${ctx.config.repos[w.repo]!.base}.` : `No repo label yet, so you run in a folder with no repo. Repo labels, each with its folder: ${repoLabels(ctx.config)}.`} Review model: ${w.models.review}. Runner tools: ${RUNNER}. Prompts: ${PROMPTS}.`,
    ...(alexMerges(ctx.config, w)
      ? [
          'Alex merges in this repo, never you; `gh pr merge` is blocked. Once every check on the head passed and the latest review names it with `verdict: clean`, ' +
            'ask him to merge with `ticket.ts ask`: the PR link, the review verdict, and "comment here once merged", since a merge on GitHub does not wake you. Leave the ticket In Review and end.',
        ]
      : []),
    ...(fellBack
      ? [
          '',
          `The runner could not make your checkout a copy-on-write copy, so it is a linked worktree of ${ctx.config.repos[w.repo]!.path} and shares its stash and branches. The error:`,
          tail(fellBack, 20),
          `File a Linear ticket on team ${ctx.config.team} with this error, write its link into ${copyOff(ctx.config)} so later starts make worktrees until it is fixed, then go on with your ticket.`,
        ]
      : []),
    '',
    'Events since your last start:',
    ...events.map((e) => `- ${e.at} ${e.what}`),
    '',
    `Other leads running now (the runner keeps the live list in ${runningFile(ctx.config)}):`,
    ...(running.length
      ? running.map(
          (r) =>
            `- ${r.key}: ${r.title} (tmux ${r.key}, worktree ${r.dir}${needsScreen(r.description) ? ', Needs: screen' : ''})`,
        )
      : ['- none']),
  ].join('\n');
}

const REDACT =
  's/(gh[pousr]_|github_pat_|lin_[a-z]+_)[A-Za-z0-9_]+/\\1[redacted]/g; s/[A-Za-z0-9_+=]{32,}/[redacted]/g';

function envScript(ctx: Ctx, w: Work, name: string, failed: string) {
  const keep = KEEP_ENV.filter((env) => process.env[env]);
  const tmuxEnv = tmuxSetEnvironment(name);
  const tokens: [env: string, command: string][] = [
    ['LINEAR_TOKEN', ctx.config.linearTokenCommand],
    ...(ctx.config.ghTokenCommand ? [['GH_TOKEN', ctx.config.ghTokenCommand] satisfies [string, string]] : []),
  ];
  const stderr = `${failed}.stderr`;
  return [
    '#!/bin/sh',
    `cd ${shQuote(w.dir)} || exit 1`,
    `export PATH=${shQuote(process.env.PATH ?? '')}`,
    '# The tmux server keeps the environment of whoever started it. Drop Pi and cmux variables from another session.',
    `for v in $(env | sed -n 's/^\\(PI_[A-Za-z0-9_]*\\)=.*/\\1/p; s/^\\(PSTACK_[A-Za-z0-9_]*\\)=.*/\\1/p; s/^\\(CMUX_[A-Za-z0-9_]*\\)=.*/\\1/p'); do unset "$v"; ${tmuxEnv} -r "$v"; done`,
    ...keep.map((env) => `export ${env}=${shQuote(process.env[env]!)}`),
    `failed() { s=$?; { printf '%s exited %s\\n' "$1" "$s"; sed -E ${shQuote(REDACT)} ${shQuote(stderr)} | tail -c 4000; } > ${shQuote(failed)}; rm -f ${shQuote(stderr)}; exit 1; }`,
    ...tokens.flatMap(([env, command]) => scriptTokenCommand(env, command, stderr)),
    `rm -f ${shQuote(stderr)}`,
    ...[...keep, ...tokens.map(([env]) => env)].map((env) => `${tmuxEnv} ${env} "$${env}"`),
    alexMerges(ctx.config, w)
      ? `export JOB_RUNNER_NO_MERGE=1; ${tmuxEnv} JOB_RUNNER_NO_MERGE 1`
      : `unset JOB_RUNNER_NO_MERGE; ${tmuxEnv} -r JOB_RUNNER_NO_MERGE`,
    `export JOB_RUNNER_HEAVY_SLOT=${shQuote(`${shQuote(path.join(RUNNER, 'heavy-slot'))} run ${shQuote(w.key)}`)}; ${tmuxEnv} JOB_RUNNER_HEAVY_SLOT "$JOB_RUNNER_HEAVY_SLOT"`,
  ];
}

async function launch(ctx: Ctx, w: Work, events: Event[], running: Work[], seen: string) {
  let fellBack: string | undefined;
  if (w.repo) fellBack = await checkout(ctx, ctx.config.repos[w.repo]!, w);
  else makeNoRepoFolder(w.dir);
  if (!sessionId(w)) put(rf(w, 'session-id'), randomUUID());
  put(rf(w, 'input.md'), startMessage(ctx, w, events, running, fellBack));
  put(rf(w, 'work.json'), JSON.stringify(w));
  for (const file of ['takeover', 'held', 'passed', 'stall.json', START_FAILED]) rmSync(rf(w, file), { force: true });
  const pi = [
    '--session-id',
    sessionId(w),
    '-e',
    SUBAGENT_DONE,
    '--model',
    w.models.lead,
    '--thinking',
    ctx.config.thinking,
    '--append-system-prompt',
    path.join(PROMPTS, 'lead.md'),
  ];
  put(
    rf(w, 'lead.sh'),
    [
      ...envScript(ctx, w, w.key, rf(w, START_FAILED)),
      `PI_SUBAGENT_ID=${shQuote(w.key)} ${leadPi(pi, rf(w, 'input.md'))}`,
      '# A person who touched .runner/takeover keeps the session, with no stall nudges, until they quit Pi.',
      `if [ -f .runner/takeover ]; then mv .runner/takeover .runner/held; ${heldPi(pi)}; rm -f .runner/held; fi`,
      '',
    ].join('\n'),
  );
  writeState(ctx.config, w.key, { seen, dir: w.dir });
  await tmuxKillSession(w.key, w.dir);
  const pane = await tmuxNewSession({
    name: w.key,
    folder: w.dir,
    script: rf(w, 'lead.sh'),
    cwd: w.dir,
    flags: ['-P', '-F', '#{pane_id}'],
  });
  put(rf(w, 'pane'), pane);
  const tagged = await tmuxTagSession(w.key, w.dir);
  if (tagged.code !== 0) {
    const stopped = (await tmuxKillSession(w.key, w.dir)).code === 0;
    throw new Error(
      stopped
        ? `could not tag the tmux session, so it was stopped: ${tagged.out.trim()}`
        : `could not tag the tmux session or stop it; stop it by hand with tmux kill-session -t '${exactSession(w.key)}': ${tagged.out.trim()}`,
    );
  }
}

async function leadSessions() {
  const { out } = await tmuxRead('list-sessions', '-F', '#{session_name} #{@job-runner} #{session_path}');
  return out
    .split('\n')
    .map((line) => line.split(' '))
    .filter(([name, tag]) => name && tag === name)
    .map(([key, , ...dir]) => ({ key: key!, dir: dir.join(' ') }));
}

const live = async (w: Pick<Work, 'key'>) => (await tmuxRead('has-session', '-t', exactSession(w.key))).code === 0;

async function subLeads() {
  const { out } = await tmuxRead(
    'list-panes',
    '-a',
    '-F',
    '#{session_name} #{@job-runner} #{session_path} #{pane_current_path}',
  );
  return new Set(out.split('\n').filter((line) => /^(\S+) \1 (.+) \2-[A-Za-z]+-\d+$/.test(line))).size;
}

function heartbeat(w: Pick<Work, 'dir'>, since: string) {
  let lastWrite = Date.parse(since),
    lastBusyWrite = 0;
  const sessions = path.join(agentDir(), 'sessions');
  const dirs = [...new Set([w.dir, existsSync(w.dir) ? realpathSync(w.dir) : w.dir])];
  const notLead = dirs.map((dir) => path.basename(sessionFolder(path.join(dir, '.runner'))));
  const folders = existsSync(sessions)
    ? readdirSync(sessions).filter(
        (f) => dirs.some((d) => f.startsWith(path.basename(sessionFolder(d)).slice(0, -1))) && !notLead.includes(f),
      )
    : [];
  for (const folder of folders.map((f) => path.join(sessions, f))) {
    for (const name of readdirSync(folder).filter((f) => f.endsWith('.jsonl'))) {
      const file = path.join(folder, name),
        written = statSync(file).mtimeMs;
      if (written <= Date.parse(since)) continue;
      lastWrite = Math.max(lastWrite, written);
      const last = lastMessage(file);
      const nudge = last?.role === 'user' && last.text?.startsWith(NUDGE);
      if (
        last &&
        !nudge &&
        (last.unknown ||
          (last.role === 'assistant' && last.stopReason === 'toolUse') ||
          last.role === 'user' ||
          last.role === 'toolResult')
      )
        lastBusyWrite = Math.max(lastBusyWrite, written);
    }
  }
  return { lastWrite, lastBusyWrite };
}

const NUDGE = 'No progress from you or your subagents for';

async function checkStall(ctx: Ctx, w: Work) {
  if (existsSync(rf(w, 'held')) || existsSync(rf(w, 'takeover'))) return;
  const state = (() => {
    try {
      return readState(ctx.config, w);
    } catch {
      return null;
    }
  })();
  if (!state || state.stall?.investigatedAt) return;
  const { stall } = state,
    beat = heartbeat(w, state.seen);
  const ago = (at: number) => Date.now() - Math.max(at, stall?.nudgedAt ?? 0);
  const quiet = Math.floor((Date.now() - beat.lastWrite) / 60000),
    busy = beat.lastBusyWrite > 0;
  if (
    ago(beat.lastWrite) < ctx.config.stallMinutes * 60000 ||
    (busy && ago(beat.lastBusyWrite) < ctx.config.toolQuietMinutes * 60000)
  )
    return;
  if (!stall) {
    const target = readOr(rf(w, 'pane'))?.trim() || `${exactSession(w.key)}:`;
    await tmuxSendKeys(target, w.dir, 'Escape');
    await sleep(500);
    await tmuxSendKeys(
      target,
      w.dir,
      '-l',
      `${NUDGE} ${quiet} minutes${busy ? ', so the runner pressed Escape to stop your tool or wait' : ''}. Check each subagent, take any finished result (from its pane, its session or the PR), close the ones that are done, then continue or end.`,
    );
    await tmuxSendKeys(target, w.dir, 'Enter');
    writeState(ctx.config, w.key, { ...state, stall: { nudgedAt: Date.now() } });
    await status(
      ctx,
      w,
      `Lead running. No heartbeat for ${quiet} minutes${busy ? ' with a step in flight' : ''}, so the runner nudged it.`,
    );
  } else {
    await investigate(ctx, w, quiet);
    writeState(ctx.config, w.key, { ...state, stall: { ...stall, investigatedAt: Date.now() } });
    await status(
      ctx,
      w,
      `Lead running. Quiet again after the nudge, so an investigator (tmux session \`${w.key}-stall\`) is looking into it.`,
    );
  }
}

async function investigate(ctx: Ctx, w: Work, quiet: number) {
  put(
    rf(w, 'stall-input.md'),
    [
      `Issue ${w.key}: ${w.title}`,
      w.url,
      '',
      `Linear issue id: ${w.id}. Team: ${ctx.config.team}. Alex in Linear: ${ctx.config.askAssignee}.`,
      `The lead went quiet a second time since the runner nudged it: its session logs have had no write for ${quiet} minutes.`,
      `Lead tmux session: ${w.key}. Lead Pi session id: ${sessionId(w)}. Worktree: ${w.dir} on ${w.branch}.`,
      `Session logs of the lead and its subagents: ${sessionFolder(w.dir)}. Runner tools: ${RUNNER}. Prompts: ${PROMPTS}.`,
    ].join('\n'),
  );
  const script = rf(w, 'stall.sh');
  rmSync(rf(w, 'stall-start-failed'), { force: true });
  put(
    script,
    [
      ...envScript(ctx, w, `${w.key}-stall`, rf(w, 'stall-start-failed')),
      "# Run from .runner so this session logs to its own folder, never the lead's heartbeat.",
      `cd ${shQuote(rf(w, ''))} || exit 1`,
      investigatorPi(
        [
          '--model',
          w.models.lead,
          '--thinking',
          ctx.config.thinking,
          '--append-system-prompt',
          path.join(PROMPTS, 'stall.md'),
        ],
        rf(w, 'stall-input.md'),
      ),
      '',
    ].join('\n'),
  );
  await tmuxKillSession(`${w.key}-stall`, w.dir);
  await tmuxNewSession({ name: `${w.key}-stall`, folder: rf(w, ''), script, cwd: w.dir });
}

const START_FAILED = 'start-failed';

function startFailure(w: Work): { why: string; stderr: string } | null {
  const text = readOr(rf(w, START_FAILED));
  if (text === null) return null;
  const [step, ...stderr] = text.split('\n');
  return {
    why: `lead.sh stopped before Pi started: ${step}. Its stderr is in ${rf(w, START_FAILED)}`,
    stderr: tail(stderr.join('\n'), 20).trim(),
  };
}

async function ask(ctx: Ctx, w: Work, why: string, detail = '') {
  await ctx.linear.ask(
    w.id,
    [
      `${why}. The ticket is still open and delegated to the runner.`,
      ...(detail ? [`\`\`\`text\n${detail}\n\`\`\``] : []),
      `Read the ticket and its PRs. Comment what it should do; your comment starts the lead again.`,
      `To stop the work instead, mark ${w.key} Done or Canceled, or clear its delegate.`,
    ].join('\n\n'),
  );
  await status(ctx, w, 'Waiting on Alex. The lead holds no slot.');
}

function workFor(config: Config, issue: Issue): Work {
  const repo = issue.labels.nodes.map((l) => l.name).find((name) => Object.hasOwn(config.repos, name)) ?? '';
  const description = issue.description ?? '';
  const line = (key: string) => new RegExp(`^${key}:\\s*(\\S+)`, 'im').exec(description)?.[1];
  const prefix = `job-${issue.identifier.toLowerCase()}-`;
  const root = (repo && config.repos[repo]!.worktreeRoot) || config.worktreeRoot;
  const existing = existsSync(root)
    ? readdirSync(root)
        .filter((name) => name.startsWith(prefix))
        .sort((a, b) => a.length - b.length)[0]
    : undefined;
  const slug = issue.title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, 40)
    .replace(/^-+|-+$/g, '');
  const folder = existing ?? `${prefix}${slug}`;
  return {
    id: issue.id,
    key: issue.identifier,
    title: issue.title,
    url: issue.url,
    description,
    repo,
    branch: repo && `job/${folder.slice(4)}`,
    dir: path.join(root, repo ? folder : prefix.slice(0, -1)),
    models: {
      lead: line('(?:Lead|Implement) model') ?? config.models.lead,
      review: line('Review model') ?? config.models.review,
    },
  };
}

async function swapUsedMB(): Promise<number> {
  if (process.platform !== 'darwin' && !process.env.JOB_RUNNER_SYSCTL) return 0;
  const out = await swapUsage(),
    used = /used = ([\d.]+)M/.exec(out);
  if (!used) throw new Error(`sysctl -n vm.swapusage printed no swap used: ${out.trim()}`);
  return Number(used[1]);
}

async function reapClosed(ctx: Ctx, open: Issue[], say: (line: string) => void) {
  const keys = new Set(open.map((i) => i.identifier));
  for (const { key: name, dir } of await leadSessions()) {
    if (keys.has(name) || ['takeover', 'held'].some((m) => existsSync(path.join(dir, '.runner', m)))) continue;
    try {
      const ticket = await ctx.linear.ticket(name);
      if (ticket.closed || !ticket.delegated) await tmuxKillSession(name, process.cwd());
    } catch (error) {
      console.error(`${name}: could not confirm the ticket is closed, so its session stays`, error);
    }
  }
  const live = new Set((await leadSessions()).map((s) => s.key)),
    procs = await processes();
  const left = [
    ...checkouts(
      [
        ctx.config.worktreeRoot,
        ...Object.values(ctx.config.repos).map((r) => r.worktreeRoot ?? ctx.config.worktreeRoot),
      ],
      procs,
    ),
    ...scratch(ctx.config.team, procs),
  ].filter(
    ({ key, dir }) =>
      !keys.has(key) && !live.has(key) && !['takeover', 'held'].some((m) => existsSync(path.join(dir, '.runner', m))),
  );
  const ticket = (key: string) =>
    ctx.linear.ticket(key).catch((error) => {
      console.error(`${key}: could not confirm the ticket is closed, so what its lead left stays`, error);
      return null;
    });
  await reap(left, procs, ticket, say);
}

async function poll(
  ctx: Ctx,
  dryRun: boolean,
  say: (line: string) => void,
  opts: { only?: string[]; audit?: boolean } = {},
) {
  const { config, linear } = ctx,
    passBegan = new Date().toISOString();
  let started = 0;
  const tickets: { w: Work; ticket: Ticket | null; live: boolean; lost?: string | undefined }[] = [];
  const issues = await linear.issues();
  if (!dryRun && !opts.only) await reapClosed(ctx, issues, say);
  const only = opts.only ?? [];
  let all = !opts.only;
  const mine = (i: Issue) =>
    all ||
    only.includes(i.id) ||
    i.children.nodes.some((c) => only.includes(c.id)) ||
    !!blockersOf(i)?.some((b) => only.includes(b.id));
  for (const i of issues) all ||= mine(i) && !(await live(workFor(config, i)));
  for (const issue of issues) {
    const w = workFor(config, issue);
    if (!mine(issue)) {
      if (await live(w)) tickets.push({ w, ticket: null, live: true });
      continue;
    }
    const isLive = await live(w);
    let state: State | null, lost: string | undefined;
    try {
      state = readState(config, w);
    } catch (error) {
      lost = `the runner lost its state (${message(error)}), so it counts only events from now`;
      state = { seen: new Date().toISOString() };
    }
    if (lost && !dryRun) writeState(config, w.key, state!);
    const since = state?.seen ?? '',
      at = touched(issue),
      mark = `${since} ${at}`;
    const quiet = ctx.quiet.get(w.key),
      fresh = at > since && quiet?.mark !== mark;
    const seen = fresh
      ? await linear.events(issue, since)
      : { events: [], mine: quiet?.mark === mark ? quiet.mine : [] };
    if (fresh && seen && !seen.events.length) ctx.quiet.set(w.key, { mark, mine: seen.mine });
    const asking = (issue.asked.nodes[0]?.createdAt ?? '') > (issue.answered.nodes[0]?.createdAt ?? '');
    if (!dryRun && isLive && !asking && issue.assignee?.name === config.askAssignee) await linear.unassign(issue.id);
    const ticket = seen && {
      id: issue.id,
      state: issue.state.type,
      priority: issue.priority,
      asking,
      description: w.description,
      createdAt: issue.createdAt,
      children: issue.children.nodes,
      blockers: blockersOf(issue),
      ...seen,
    };
    if (isLive) tickets.push({ w, live: true, ticket: ticket && ticket.events.length ? ticket : null });
    else if (ticket) tickets.push({ w, live: false, lost, ticket });
  }
  const turn = (t: (typeof tickets)[number]) =>
    [
      t.ticket?.priority || 3,
      (t.ticket && newEvents(t.ticket, readState(config, t.w)?.seen ?? null)[0]?.at) || '~',
    ] as const;
  tickets.sort((a, b) => {
    const [x, y] = [turn(a), turn(b)];
    return x[0] - y[0] || (x[1] < y[1] ? -1 : x[1] > y[1] ? 1 : 0);
  });
  const running = tickets.filter((t) => t.live);
  const markHandled = (w: Work, events: Event[]) => {
    for (const e of events) {
      const id = `${w.key} ${e.at} ${e.what}`;
      if (
        opts.audit &&
        ctx.webhook &&
        e.at >= ctx.listeningSince &&
        !ctx.handled.has(id) &&
        !(e.issue && (ctx.webhookAt.get(e.issue) ?? '') >= e.at)
      )
        console.log(`missed: ${w.key} ${e.at} ${e.what.split('\n')[0]!.slice(0, 120)}`);
      ctx.handled.add(id);
    }
  };
  for (const { w, ticket, live: isLive, lost } of tickets) {
    try {
      if (isLive) {
        if (dryRun) {
          console.log(`${w.key}: lead running`);
          continue;
        }
        if (ticket) {
          markHandled(w, ticket.events);
          await typeIntoLead(ctx, w, ticket, ticket.events);
        }
        if (!ctx.webhook) await checkStall(ctx, w);
        continue;
      }
      if (!ticket) continue;
      if (!dryRun && existsSync(rf(w, 'pane')))
        advanceSeen(ctx, w, ticket, newEvents(ticket, readState(config, w)?.seen ?? null));
      const move = nextMove(ticket, readState(config, w)?.seen ?? null);
      if (dryRun) {
        console.log(`${w.key}: ${move.kind}`);
        continue;
      }
      if (move.kind === 'wait') continue;
      if (move.kind === 'ask') {
        const failed = lost || move.why ? null : startFailure(w);
        if (failed) console.error(`${w.key}: ${failed.why}\n${failed.stderr}`);
        await ask(ctx, w, move.why ?? lost ?? failed?.why ?? 'the lead stopped with nothing handed in', failed?.stderr);
        continue;
      }
      markHandled(w, move.events);
      await react(ctx, move.events);
      const reason =
        move.kind === 'hold'
          ? move.reason
          : startBlock({
              held: {
                lead: running.length,
                'sub-lead': await subLeads(),
                reviewer: reviewers(config.toolQuietMinutes * 60_000),
              },
              maxLeads: config.maxLeads,
              slowed: slowedDown(),
              swapMB: await swapUsedMB(),
              started,
            });
      if (reason) {
        say(`Not starting ${w.key} yet: ${reason}`);
        await ack(ctx, w, ticket, move.events, reason);
        continue;
      }
      if (ticket.state === 'unstarted') await linear.setState(w.id, 'In Progress');
      const seen = [passBegan, move.events.at(-1)!.at].sort().at(-1)!;
      try {
        await launch(
          ctx,
          w,
          move.events,
          running.map((r) => r.w),
          seen,
        );
      } catch (error) {
        writeState(config, w.key, { ...readState(config, w), seen });
        await ask(ctx, w, `the runner could not start the lead: ${message(error).split('\n')[0]}`);
        continue;
      }
      running.push({ w, ticket: null, live: true });
      started++;
      writeRunning(
        config,
        running.map((r) => r.w),
      );
      await status(ctx, w, 'Lead running');
    } catch (error) {
      console.error(`${w.key}: failed; the next poll tries again`, error);
    }
  }
  if (!dryRun)
    writeRunning(
      config,
      running.map((r) => r.w),
    );
}

const newCtx = (config: Config, fetchFn: Fetch, webhook: boolean): Ctx => ({
  config,
  linear: linearClient(config, fetchFn),
  quiet: new Map(),
  reacted: new Set(),
  webhook,
  listeningSince: new Date().toISOString(),
  handled: new Set(),
  webhookAt: new Map(),
  typedAt: new Map(),
});

export function signed(secret: string, raw: Buffer, signature: string | undefined) {
  const want = Buffer.from(createHmac('sha256', secret).update(raw).digest('hex'));
  const got = Buffer.from(signature ?? '');
  return got.length === want.length && timingSafeEqual(got, want);
}

type Delivery = { type?: string; data?: { id?: string; issueId?: string }; webhookTimestamp?: number };
function issueOf(payload: Delivery) {
  return payload.type === 'Issue' ? payload.data?.id : payload.data?.issueId;
}

export async function serve(config: Config, fetchFn: Fetch, secret: string, port = config.webhookPort) {
  const ctx = newCtx(config, fetchFn, true);
  let said = new Set<string>();
  const say = (line: string) => {
    if (!said.has(line)) console.log(line);
    said.add(line);
  };
  let queue: Promise<unknown> = Promise.resolve();
  const enqueue = (what: string, work: () => Promise<unknown>) => {
    const done = queue.then(work).then(
      () => true,
      (error) => {
        console.error(`${what} failed`, error);
        return false;
      },
    );
    return (queue = done);
  };
  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    if (req.method !== 'POST' || req.url !== '/linear') {
      res.writeHead(404).end();
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > 1 << 20) {
        res.writeHead(413).end();
        return;
      }
      chunks.push(chunk);
    }
    const raw = Buffer.concat(chunks);
    if (!signed(secret, raw, req.headers['linear-signature'] as string | undefined)) {
      res.writeHead(401).end();
      return;
    }
    let payload: Delivery;
    try {
      payload = JSON.parse(raw.toString('utf8')) as Delivery;
    } catch {
      res.writeHead(400).end();
      return;
    }
    if (!(Math.abs(Date.now() - Number(payload.webhookTimestamp)) <= 60_000)) {
      res.writeHead(401).end();
      return;
    }
    res.writeHead(200).end();
    const id = issueOf(payload);
    if (id) {
      ctx.webhookAt.set(id, new Date().toISOString());
      void enqueue(`webhook ${payload.type} ${id}`, () => poll(ctx, false, say, { only: [id] }));
    }
  };
  const server = await webhookServer(port, handle);
  return {
    port: (server.address() as { port: number }).port,
    audit: async () => {
      said = new Set();
      if (await enqueue('backup poll', () => poll(ctx, false, say, { audit: true })))
        if (config.pingUrl) await ping(config.pingUrl, fetchFn);
    },
    heartbeat: () =>
      enqueue('heartbeat', async () => {
        const leads: Work[] = [];
        for (const { dir } of await leadSessions()) {
          const saved = readOr(rf({ dir }, 'work.json'));
          if (saved) leads.push(JSON.parse(saved) as Work);
        }
        for (const w of leads) {
          try {
            await checkStall(ctx, w);
          } catch (error) {
            console.error(`${w.key}: stall check failed`, error);
          }
        }
        const gone = (JSON.parse(readOr(runningFile(config)) ?? '[]') as { key: string }[]).some(
          (r) => !leads.some((l) => l.key === r.key),
        );
        writeRunning(config, leads);
        if (gone) await poll(ctx, false, say);
      }),
    idle: () => queue,
    close: () => queue.then(() => new Promise<void>((resolve) => server.close(() => resolve()))),
  };
}

// eslint-disable-next-line no-restricted-globals
export async function main(argv: string[], config: Config, fetchFn: Fetch = fetch) {
  const dryRun = argv.includes('--dry-run');
  const once = dryRun || argv.includes('--once');
  if (!once && config.webhookSecretCommand) {
    const secret = await tokenCommand(config.webhookSecretCommand);
    if (!secret) throw new Error('webhookSecretCommand printed nothing');
    const runner = await serve(config, fetchFn, secret);
    console.log(`Listening for Linear webhooks on 127.0.0.1:${runner.port}/linear; backup poll every 10m`);
    const beat = setInterval(() => void runner.heartbeat(), 30_000);
    const stop = () => {
      clearInterval(beat);
      return runner.close();
    };
    void (async () => {
      for (;;) {
        await createDueRoutines(config, fetchFn);
        await redeploy(stop);
        await sleep(config.pollSeconds * 1000);
      }
    })();
    for (;;) {
      await runner.audit();
      await sleep(600_000);
    }
  }
  let said = new Set<string>();
  let next = new Set<string>();
  const say = (line: string) => {
    if (!said.has(line)) console.log(line);
    next.add(line);
  };
  const ctx = newCtx(config, fetchFn, false);
  if (dryRun) console.log(`Config: ${JSON.stringify(config, null, 2)}`);
  for (;;) {
    try {
      if (!dryRun) await createDueRoutines(config, fetchFn);
      await poll(ctx, dryRun, say);
      if (!dryRun && config.pingUrl) await ping(config.pingUrl, fetchFn);
    } catch (error) {
      console.error('poll failed', error);
    }
    [said, next] = [next, new Set()];
    if (once) return;
    await redeploy(async () => {});
    await sleep(config.pollSeconds * 1000);
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2), loadConfig(configFile()));
}
