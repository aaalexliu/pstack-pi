import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { copiesOff, copyCheckout, refreshSeed } from './checkout.ts';
import { configFile, loadConfig, repoLabels, type Config, type Repo } from './config.ts';
import { saveFires } from './fire-log.ts';
import { linearClient, message, newest, type Blocker, type Event, type Issue, type Ticket } from './linear.ts';
import type { Fetch } from './linear-api.ts';
import { marks } from './marks.ts';
import { newMemory, type Memory } from './memory.ts';
import { checkouts, processes, reap, scratch } from './reap.ts';
import { createDueRoutines } from './routines.ts';
import { startHold } from './schedule.ts';
import { agentDir, compactedSince, lastMessage, reviewers, sessionFolder, subagentActivity } from './sessions.ts';
import { exactSession, shQuote } from './shell.ts';
import { heldByPerson, makeRunnerFolder, runnerFolder, stateFiles } from './state-files.ts';
import { every, sleep, timers } from './timers.ts';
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
type Ctx = { config: Config; linear: ReturnType<typeof linearClient>; webhook: boolean; memory: Memory };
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
const HIGH = [1, 2];
const LOW = 4;
const slowedDown = (f = process.env.JOB_RUNNER_BACKPRESSURE ?? '/tmp/runner-backpressure') =>
  existsSync(f) ? readFileSync(f, 'utf8').split('\n')[0]!.trim() || `${f} exists` : null;

const tail = (text: string, lines: number) => text.trimEnd().split('\n').slice(-lines).join('\n');

export function commands(w: Pick<Work, 'key' | 'dir'>, host: string) {
  const ssh = (...remote: string[]) => `ssh -t ${shQuote(host)} ${shQuote(remote.join(' '))}`;
  return {
    watch: ssh('tmux attach -t', shQuote(exactSession(w.key))),
    takeOver: ssh('touch', shQuote(stateFiles.takeover.path(w)), '&& tmux attach -t', shQuote(exactSession(w.key))),
    stop: ssh('tmux kill-session -t', shQuote(exactSession(w.key))),
  };
}

export function renderStatus(w: Pick<Work, 'key' | 'dir' | 'branch'>, sessionId: string, host: string, state: string) {
  const c = commands(w, host);
  return [
    `${marks.statusComment} ${state}`,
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

type Held = Record<'lead' | 'sub-lead' | 'reviewer', number>;
const slotsBusy = (o: { held: Held; maxLeads: number }) =>
  Object.values(o.held).reduce((sum, n) => sum + n, 0) >= o.maxLeads;

type HostLoad = { host: string; slowed?: string | null; swapMB: number; started: number };
function hostBlock(o: HostLoad): string | null {
  if (o.slowed) return `${o.host} is slowed down: ${o.slowed}`;
  const used = `${o.host} uses ${Math.round(o.swapMB).toLocaleString('en-US')} MB of swap`;
  if (o.swapMB > 8192) return `${used}, over the 8,192 MB limit`;
  return o.started && o.swapMB > 4096
    ? `${used}, over 4,096 MB, so the runner starts one lead a pass and started one already`
    : null;
}

export function startBlock(o: HostLoad & { held: Held; maxLeads: number }): string | null {
  if (slotsBusy(o))
    return `all ${o.maxLeads} lead slots are busy (${Object.entries(o.held)
      .filter(([, n]) => n)
      .map(([what, n]) => `${n} ${what}${n === 1 ? '' : 's'}`)
      .join(', ')})`;
  return hostBlock(o);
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
function writeRunning(config: Config, running: Work[]) {
  stateFiles['running.json'].write(`${JSON.stringify(running.map(runningEntry), null, 2)}\n`, config);
}

const sessionId = (w: Work) => stateFiles['session-id'].read(w)?.trim() ?? '';
type Eviction = { for: string; askedAt: number; compactAt?: number; refused?: true };
type State = {
  seen: string;
  dir?: string;
  stall?: { nudgedAt: number; investigatedAt?: number };
  evict?: Eviction | undefined;
};
export function readState(config: Config, w: Pick<Work, 'dir' | 'key'>): State | null {
  const saved = stateFiles['.state/KEY.json'].read(config, w.key);
  const file = stateFiles['.state/KEY.json'].path(config, w.key);
  if (saved === null) {
    if (stateFiles['session-id'].exists(w)) throw new Error(`${file} is missing`);
    return null;
  }
  let s: State | undefined;
  try {
    s = JSON.parse(saved) as State;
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
const writeState = (config: Config, key: string, state: State) =>
  stateFiles['.state/KEY.json'].write(JSON.stringify(state), config, key);

function leadLog(w: Work) {
  const id = sessionId(w);
  return [...new Set([w.dir, realpathSync(w.dir)])]
    .map(sessionFolder)
    .filter((folder) => existsSync(folder))
    .flatMap((folder) =>
      readdirSync(folder)
        .filter((f) => f.endsWith(`_${id}.jsonl`))
        .map((f) => readFileSync(path.join(folder, f), 'utf8')),
    )
    .join('');
}

const inLog = (w: Work, text: string) =>
  leadLog(w).includes(`"role":"user","content":[{"type":"text","text":${JSON.stringify(text)}}]`);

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
  if (!stateFiles.pane.exists(w) || heldByPerson(w) || !(await leadSessions()).some((s) => s.key === w.key)) return;
  let typed = false;
  for (const e of advanceSeen(ctx, w, ticket, events)) {
    const text = eventText(w, ticket, e);
    if (Date.now() - (ctx.memory.typedAt.get(text) ?? 0) < timers.retypeEvent) continue;
    await typeLine(w, text);
    ctx.memory.typedAt.set(text, Date.now());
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
const reopenedAt = (issue: Issue) =>
  issue.stateHistory.nodes.findLast((s) => ['completed', 'canceled', 'duplicate'].includes(s.state?.type ?? ''))
    ?.endedAt ?? '';
const isAsking = (issue: Issue) => {
  const asked = issue.asked.nodes[0]?.createdAt ?? '';
  return asked > (issue.answered.nodes[0]?.createdAt ?? '') && asked > reopenedAt(issue);
};
const touched = (issue: Issue) => [issue, ...issue.children.nodes].map(newest).sort().at(-1)!;

function newEvents(ticket: Ticket, attempted: string | null): Event[] {
  const since = attempted ?? '';
  const filed = since
    ? []
    : [
        {
          at: ticket.createdAt,
          what: ticket.description.includes(marks.routine) ? 'A routine filed this ticket.' : 'The ticket was filed.',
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
  const unasked = canceled.filter(
    (b) => !ticket.mine.some((c) => marks.ask.lead.test(c.body) && c.body.includes(link(b))),
  );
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
  if (ticket.mine.some((c) => c.body.startsWith(marks.seenReply) && c.createdAt > latest.at)) return;
  await ctx.linear.comment(
    latest.comment?.issueId ?? w.id,
    `${marks.seenReply} Waiting to start: ${reason}.`,
    latest.comment?.thread,
  );
}

async function react(ctx: Ctx, events: Event[]) {
  for (const { comment } of events) {
    if (!comment || comment.reacted || ctx.memory.reacted.has(comment.id)) continue;
    ctx.memory.reacted.add(comment.id);
    try {
      await ctx.linear.react(comment.id);
    } catch (error) {
      console.error(`could not react to comment ${comment.id}`, error);
    }
  }
}

function checkout(ctx: Ctx, repo: Repo, w: Work) {
  const { repoLocks } = ctx.memory;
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
  makeRunnerFolder(w);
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
  return (await gitDiff('spawnResult', dir, '--quiet', from, to, '--', 'runner/*.ts', ':!runner/*.test.ts')).code !== 0;
}

async function redeploy(config: Config, stop: () => Promise<unknown>) {
  try {
    if (!(await deploy())) return;
  } catch (error) {
    console.error('moving the runner checkout to origin/main failed; the next poll tries again', error);
    return;
  }
  console.log('The runner code changed, so the runner exits for launchd to start it again');
  await stop();
  saveFires(config);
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
          `File a Linear ticket on team ${ctx.config.team} with this error, write its link into ${stateFiles['copy-on-write-off'].path(ctx.config)} so later starts make worktrees until it is fixed, then go on with your ticket.`,
        ]
      : []),
    '',
    'Events since your last start:',
    ...events.map((e) => `- ${e.at} ${e.what}`),
    '',
    `Other leads running now (the runner keeps the live list in ${stateFiles['running.json'].path(ctx.config)}):`,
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
  if (!sessionId(w)) stateFiles['session-id'].write(randomUUID(), w);
  stateFiles['input.md'].write(startMessage(ctx, w, events, running, fellBack), w);
  stateFiles['work.json'].write(JSON.stringify(w), w);
  for (const file of ['takeover', 'held', 'passed', 'stall.json', 'start-failed'] as const) stateFiles[file].remove(w);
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
  stateFiles['lead.sh'].write(
    [
      ...envScript(ctx, w, w.key, stateFiles['start-failed'].path(w)),
      `PI_SUBAGENT_ID=${shQuote(w.key)} ${leadPi(pi, stateFiles['input.md'].path(w))}`,
      '# A person who touched .runner/takeover keeps the session, with no stall nudges, until they quit Pi.',
      `if [ -f .runner/takeover ]; then mv .runner/takeover .runner/held; ${heldPi(pi)}; rm -f .runner/held; fi`,
      '',
    ].join('\n'),
    w,
  );
  writeState(ctx.config, w.key, { seen, dir: w.dir });
  await tmuxKillSession(w.key, w.dir);
  const pane = await tmuxNewSession({
    name: w.key,
    folder: w.dir,
    script: stateFiles['lead.sh'].path(w),
    cwd: w.dir,
    flags: ['-P', '-F', '#{pane_id}'],
  });
  stateFiles.pane.write(pane, w);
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
  const { out } = await tmuxRead(
    'list-sessions',
    '-F',
    `#{session_name} #{${marks.tmuxTag}} #{session_created} #{session_path}`,
  );
  return out
    .split('\n')
    .map((line) => line.split(' '))
    .filter(([name, tag]) => name && tag === name)
    .map(([key, , created, ...dir]) => ({
      key: key!,
      startedAt: new Date(Number(created) * 1000).toISOString(),
      dir: dir.join(' '),
    }));
}

type LeadSession = Awaited<ReturnType<typeof leadSessions>>[number];

const live = async (w: Pick<Work, 'key'>) => (await tmuxRead('has-session', '-t', exactSession(w.key))).code === 0;

async function subLeads() {
  const { out } = await tmuxRead(
    'list-panes',
    '-a',
    '-F',
    `#{session_name} #{${marks.tmuxTag}} #{session_path} #{pane_current_path}`,
  );
  return new Set(out.split('\n').filter((line) => /^(\S+) \1 (.+) \2-[A-Za-z]+-\d+$/.test(line))).size;
}

function heartbeat(w: Pick<Work, 'dir'>, since: string) {
  let lastWrite = Date.parse(since),
    lastBusyWrite = 0;
  const sessions = path.join(agentDir(), 'sessions');
  const dirs = [...new Set([w.dir, existsSync(w.dir) ? realpathSync(w.dir) : w.dir])];
  const notLead = dirs.map((dir) => path.basename(sessionFolder(runnerFolder({ dir }))));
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
    for (const { at, busy } of subagentActivity(folder)) {
      if (at <= Date.parse(since)) continue;
      lastWrite = Math.max(lastWrite, at);
      if (busy) lastBusyWrite = Math.max(lastBusyWrite, at);
    }
  }
  return { lastWrite, lastBusyWrite };
}

const NUDGE = 'No progress from you or your subagents for';

function stateOrNull(config: Config, w: Work) {
  try {
    return readState(config, w);
  } catch {
    return null;
  }
}

async function checkStall(ctx: Ctx, w: Work) {
  if (heldByPerson(w)) return;
  const state = stateOrNull(ctx.config, w);
  if (!state || state.stall?.investigatedAt || evicting(state)) return;
  const { stall } = state,
    beat = heartbeat(w, state.seen);
  const ago = (at: number) => Date.now() - Math.max(at, stall?.nudgedAt ?? 0);
  const quiet = Math.floor((Date.now() - beat.lastWrite) / 60000),
    busy = beat.lastBusyWrite > 0;
  if (
    ago(beat.lastWrite) < timers.quietWhileIdle(ctx.config) ||
    (busy && ago(beat.lastBusyWrite) < timers.quietWhileBusy(ctx.config))
  )
    return;
  if (!stall) {
    const target = stateFiles.pane.read(w)?.trim() || `${exactSession(w.key)}:`;
    await tmuxSendKeys(target, w.dir, 'Escape');
    await sleep(timers.escapeToNudge);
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
  stateFiles['stall-input.md'].write(
    [
      `Issue ${w.key}: ${w.title}`,
      w.url,
      '',
      `Linear issue id: ${w.id}. Team: ${ctx.config.team}. Alex in Linear: ${ctx.config.askAssignee}.`,
      `The lead went quiet a second time since the runner nudged it: its session logs and its subagents' activity files have had no write for ${quiet} minutes.`,
      `Lead tmux session: ${w.key}. Lead Pi session id: ${sessionId(w)}. Worktree: ${w.dir} on ${w.branch}.`,
      `Session logs of the lead and its subagents: ${sessionFolder(w.dir)}; a subagent that runs in another folder logs under that folder's name. Runner tools: ${RUNNER}. Prompts: ${PROMPTS}.`,
    ].join('\n'),
    w,
  );
  stateFiles['stall-start-failed'].remove(w);
  stateFiles['stall.sh'].write(
    [
      ...envScript(ctx, w, `${w.key}-stall`, stateFiles['stall-start-failed'].path(w)),
      "# Run from .runner so this session logs to its own folder, never the lead's heartbeat.",
      `cd ${shQuote(runnerFolder(w))} || exit 1`,
      investigatorPi(
        [
          '--model',
          w.models.lead,
          '--thinking',
          ctx.config.thinking,
          '--append-system-prompt',
          path.join(PROMPTS, 'stall.md'),
        ],
        stateFiles['stall-input.md'].path(w),
      ),
      '',
    ].join('\n'),
    w,
  );
  await tmuxKillSession(`${w.key}-stall`, w.dir);
  await tmuxNewSession({
    name: `${w.key}-stall`,
    folder: runnerFolder(w),
    script: stateFiles['stall.sh'].path(w),
    cwd: w.dir,
  });
}

const evicting = (state: State | null) => (state?.evict && !state.evict.refused ? state.evict : null);
const evictText = (key: string) =>
  `Runner: ${key} is waiting for a lead slot, and this ticket is Low, so please give yours up. Finish this step and start nothing new. Commit, push, comment on the ticket where you stopped, then end your turn. Do not call subagent_done: the runner compacts this session, and starts it again when the ticket's turn comes.`;
const CARRY_ON = 'Runner: you keep your lead slot after all. Carry on with the ticket.';

function isIdle(config: Config, w: Work, startedAt: string) {
  const { lastWrite, lastBusyWrite } = heartbeat(w, startedAt);
  return Date.now() - lastWrite >= timers.heartbeat && Date.now() - lastBusyWrite >= timers.quietWhileBusy(config);
}

function evictionStep(config: Config, w: Work, evict: Eviction, startedAt: string) {
  const late = Date.now() - (evict.compactAt ?? evict.askedAt) >= timers.evictWait;
  if (inLog(w, evictText(evict.for)) && isIdle(config, w, startedAt)) {
    if (!evict.compactAt) return 'compact';
    if (compactedSince(leadLog(w), evict.compactAt)) return 'requeue';
  }
  return late ? 'refuse' : 'wait';
}

async function typeLine(w: Work, text: string) {
  const target = stateFiles.pane.read(w)!.trim();
  await tmuxSendKeys(target, w.dir, '-l', text);
  await tmuxSendKeys(target, w.dir, 'Enter');
}

const saveEviction = (config: Config, w: Work, evict?: Eviction) =>
  writeState(config, w.key, { ...readState(config, w)!, evict });

async function requeue(ctx: Ctx, w: Work, evict: Eviction) {
  await ctx.linear.setState(w.id, 'Todo');
  await tmuxKillSession(w.key, w.dir);
  saveEviction(ctx.config, w);
  await status(ctx, w, `Lead stopped to give its slot to ${evict.for}. The same session goes on in its turn.`);
}

async function keepLead(ctx: Ctx, w: Work, why: string, evict?: Eviction) {
  saveEviction(ctx.config, w, evict);
  await typeLine(w, CARRY_ON);
  await status(ctx, w, `Lead running. It keeps its slot: ${why}.`);
}

type Running = { w: Work; priority: number; state: State | null; startedAt: string };

async function continueEviction(ctx: Ctx, { w, priority, startedAt }: Running, evict: Eviction, needed: boolean) {
  if (heldByPerson(w)) return saveEviction(ctx.config, w);
  if (priority !== LOW) return keepLead(ctx, w, 'its ticket is no longer Low');
  if (!needed) return keepLead(ctx, w, 'no High ticket can take it now');
  const step = evictionStep(ctx.config, w, evict, startedAt);
  if (step === 'requeue') return requeue(ctx, w, evict);
  if (step === 'refuse')
    return keepLead(ctx, w, `it could not stop in time for ${evict.for}`, { ...evict, refused: true });
  if (step === 'compact') {
    saveEviction(ctx.config, w, { ...evict, compactAt: Date.now() });
    await typeLine(w, '/compact');
  }
}

async function makeRoom(ctx: Ctx, tickets: { w: Work; priority: number }[], waiting: Work[]) {
  const sessions = new Map<string, LeadSession>((await leadSessions()).map((s) => [s.key, s]));
  const running = tickets.flatMap(({ w, priority }): Running[] => {
    const session = sessions.get(w.key);
    return session ? [{ w, priority, state: stateOrNull(ctx.config, w), startedAt: session.startedAt }] : [];
  });
  const going = running.find((r) => evicting(r.state));
  if (going) return continueEviction(ctx, going, going.state!.evict!, waiting.length > 0);
  const refused = running.map((r) => r.state?.evict?.for);
  const high = waiting.find((w) => !refused.includes(w.key));
  const [last] = running
    .filter((r) => r.priority === LOW && r.state && !r.state.evict && stateFiles.pane.exists(r.w) && !heldByPerson(r.w))
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  if (!high || !last) return;
  saveEviction(ctx.config, last.w, { for: high.key, askedAt: Date.now() });
  await typeLine(last.w, evictText(high.key));
  await status(ctx, last.w, `Lead running. Asked to stop and give its slot to ${high.key}.`);
}

function startFailure(w: Work): { why: string; stderr: string } | null {
  const text = stateFiles['start-failed'].read(w);
  if (text === null) return null;
  const [step, ...stderr] = text.split('\n');
  return {
    why: `lead.sh stopped before Pi started: ${step}. Its stderr is in ${stateFiles['start-failed'].path(w)}`,
    stderr: tail(stderr.join('\n'), 20).trim(),
  };
}

async function changedSinceListed(ctx: Ctx, listed: Ticket) {
  const now = await ctx.linear.stillOpen(listed.id);
  return !now || (isAsking(now) && !listed.asking);
}

async function ask(ctx: Ctx, w: Work, listed: Ticket, why: string, detail = '') {
  if (await changedSinceListed(ctx, listed)) return;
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
    if (keys.has(name) || heldByPerson({ dir })) continue;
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
  ].filter(({ key, dir }) => !keys.has(key) && !live.has(key) && !heldByPerson({ dir }));
  const ticket = (key: string) =>
    ctx.linear.ticket(key).catch((error) => {
      console.error(`${key}: could not confirm the ticket is closed, so what its lead left stays`, error);
      return null;
    });
  return reap(left, procs, ticket, say);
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
  const tickets: { w: Work; ticket: Ticket | null; live: boolean; priority: number; lost?: string | undefined }[] = [];
  const waiting: Work[] = [];
  const issues = await linear.issues();
  const deleteClosedFolders = dryRun || opts.only ? null : await reapClosed(ctx, issues, say);
  const only = opts.only ?? [];
  let all = !opts.only;
  const mine = (i: Issue) =>
    all ||
    only.includes(i.id) ||
    i.children.nodes.some((c) => only.includes(c.id)) ||
    !!blockersOf(i)?.some((b) => only.includes(b.id));
  for (const i of issues) all ||= mine(i) && !(await live(workFor(config, i)));
  for (const issue of issues) {
    const w = workFor(config, issue),
      { priority } = issue;
    if (!mine(issue)) {
      if (await live(w)) tickets.push({ w, ticket: null, live: true, priority });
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
    const quiet = ctx.memory.quiet.get(w.key),
      fresh = at > since && quiet?.mark !== mark;
    const seen = fresh
      ? await linear.events(issue, since)
      : { events: [], mine: quiet?.mark === mark ? quiet.mine : [] };
    if (fresh && seen && !seen.events.length) ctx.memory.quiet.set(w.key, { mark, mine: seen.mine });
    const asking = isAsking(issue);
    if (!dryRun && isLive && !asking && issue.assignee?.name === config.askAssignee) await linear.unassign(issue.id);
    const ticket = seen && {
      id: issue.id,
      state: issue.state.type,
      priority,
      asking,
      description: w.description,
      createdAt: issue.createdAt,
      children: issue.children.nodes,
      blockers: blockersOf(issue),
      ...seen,
    };
    if (isLive) tickets.push({ w, priority, live: true, ticket: ticket && ticket.events.length ? ticket : null });
    else if (ticket) tickets.push({ w, priority, live: false, lost, ticket });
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
        e.at >= ctx.memory.listeningSince &&
        !ctx.memory.handled.has(id) &&
        !(e.issue && (ctx.memory.webhookAt.get(e.issue) ?? '') >= e.at)
      )
        console.log(`missed: ${w.key} ${e.at} ${e.what.split('\n')[0]!.slice(0, 120)}`);
      ctx.memory.handled.add(id);
    }
  };
  for (const { w, ticket, live: isLive, priority, lost } of tickets) {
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
      const stopped = evicting(stateOrNull(config, w));
      if (stopped && !dryRun && !ticket.asking) {
        await requeue(ctx, w, stopped);
        continue;
      }
      if (!dryRun && stateFiles.pane.exists(w))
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
        await ask(
          ctx,
          w,
          ticket,
          move.why ?? lost ?? failed?.why ?? 'the lead stopped with nothing handed in',
          failed?.stderr,
        );
        continue;
      }
      markHandled(w, move.events);
      await react(ctx, move.events);
      const load = move.kind === 'start' && {
        host: config.host,
        slowed: slowedDown(),
        swapMB: await swapUsedMB(),
        started,
        maxLeads: config.maxLeads,
        held: {
          lead: running.length,
          'sub-lead': await subLeads(),
          reviewer: reviewers(timers.quietWhileBusy(config)),
        },
      };
      const reason = move.kind === 'hold' ? move.reason : load && startBlock(load);
      if (load && HIGH.includes(priority) && slotsBusy(load) && !hostBlock(load)) waiting.push(w);
      if (reason) {
        say(`Not starting ${w.key} yet: ${reason}`);
        await ack(ctx, w, ticket, move.events, reason);
        continue;
      }
      if (await changedSinceListed(ctx, ticket)) continue;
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
        await ask(ctx, w, ticket, `the runner could not start the lead: ${message(error).split('\n')[0]}`);
        continue;
      }
      running.push({ w, ticket: null, live: true, priority });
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
  if (all && !dryRun)
    await makeRoom(ctx, running, waiting).catch((error) =>
      console.error('freeing a slot failed; the next poll tries again', error),
    );
  if (!dryRun)
    writeRunning(
      config,
      running.map((r) => r.w),
    );
  await deleteClosedFolders?.();
}

const newCtx = (config: Config, fetchFn: Fetch, webhook: boolean): Ctx => {
  const memory = newMemory();
  return { config, linear: linearClient(config, fetchFn, memory), webhook, memory };
};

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
  const { memory } = ctx;
  const say = (line: string) => {
    if (!memory.said.has(line)) console.log(line);
    memory.said.add(line);
  };
  const enqueue = (what: string, work: () => Promise<unknown>) => {
    const done = memory.queue.then(work).then(
      () => true,
      (error) => {
        console.error(`${what} failed`, error);
        return false;
      },
    );
    return (memory.queue = done);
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
    if (!(Math.abs(Date.now() - Number(payload.webhookTimestamp)) <= timers.webhookWindow)) {
      res.writeHead(401).end();
      return;
    }
    res.writeHead(200).end();
    const id = issueOf(payload);
    if (id) {
      memory.webhookAt.set(id, new Date().toISOString());
      void enqueue(`webhook ${payload.type} ${id}`, () => poll(ctx, false, say, { only: [id] }));
    }
  };
  const server = await webhookServer(port, handle);
  return {
    port: (server.address() as { port: number }).port,
    audit: async () => {
      memory.said = new Set();
      if (await enqueue('backup poll', () => poll(ctx, false, say, { audit: true })))
        if (config.pingUrl) await ping(config.pingUrl, fetchFn);
      saveFires(config);
    },
    heartbeat: () =>
      enqueue('heartbeat', async () => {
        const leads: Work[] = [];
        let evictionDue = false;
        for (const { dir, startedAt } of await leadSessions()) {
          const saved = stateFiles['work.json'].read({ dir });
          if (!saved) continue;
          const w = JSON.parse(saved) as Work,
            evict = evicting(stateOrNull(config, w));
          leads.push(w);
          evictionDue ||= !!evict && evictionStep(config, w, evict, startedAt) !== 'wait';
        }
        for (const w of leads) {
          try {
            await checkStall(ctx, w);
          } catch (error) {
            console.error(`${w.key}: stall check failed`, error);
          }
        }
        const gone = (JSON.parse(stateFiles['running.json'].read(config) ?? '[]') as { key: string }[]).some(
          (r) => !leads.some((l) => l.key === r.key),
        );
        writeRunning(config, leads);
        if (gone || evictionDue) await poll(ctx, false, say);
      }),
    idle: () => memory.queue,
    close: () => memory.queue.then(() => new Promise<void>((resolve) => server.close(() => resolve()))),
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
    const stopHeartbeat = every(timers.heartbeat, () => void runner.heartbeat());
    const stop = () => {
      stopHeartbeat();
      return runner.close();
    };
    void (async () => {
      for (;;) {
        await createDueRoutines(config, fetchFn);
        await redeploy(config, stop);
        await sleep(timers.routinesAndUpdate(config));
      }
    })();
    for (;;) {
      await runner.audit();
      await sleep(timers.backupPoll);
    }
  }
  const ctx = newCtx(config, fetchFn, false);
  const { memory } = ctx;
  const say = (line: string) => {
    if (!memory.said.has(line)) console.log(line);
    memory.saidThisPass.add(line);
  };
  if (dryRun) console.log(`Config: ${JSON.stringify(config, null, 2)}`);
  for (;;) {
    try {
      if (!dryRun) await createDueRoutines(config, fetchFn);
      await poll(ctx, dryRun, say);
      if (!dryRun && config.pingUrl) await ping(config.pingUrl, fetchFn);
    } catch (error) {
      console.error('poll failed', error);
    }
    [memory.said, memory.saidThisPass] = [memory.saidThisPass, new Set()];
    if (!dryRun) saveFires(config);
    if (once) return;
    await redeploy(config, async () => {});
    await sleep(timers.poll(config));
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2), loadConfig(configFile()));
}
