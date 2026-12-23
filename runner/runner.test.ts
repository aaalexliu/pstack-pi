import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { format } from 'node:util';
import { createHmac } from 'node:crypto';
import {
  commands,
  deploy,
  loadConfig,
  main,
  nextMove,
  put,
  readState,
  renderStatus,
  serve,
  signed,
  startBlock,
  type Config,
  type Ticket,
} from './runner.ts';
import { ticket as ticketCommand } from './ticket.ts';
import { copiesOff } from './checkout.ts';

type FakeComment = {
  id: string;
  body: string;
  url?: string;
  createdAt: string;
  user: { name: string } | null;
  botActor?: { name: string } | null;
  parentId?: string | undefined;
  reactions?: { emoji: string; user: { name: string } }[];
};
/** A history entry: who changed what. Linear returns every field the query names, null when unset. */
type FakeChange = {
  createdAt: string;
  actor?: { name: string } | null;
  botActor?: { name: string } | null;
  attachment?: { sourceType: string };
  toState?: { name: string };
  toDelegate?: { name: string };
  toAssignee?: { name: string };
  updatedDescription?: boolean;
  fromAssignee?: { name: string };
  addedLabelIds?: string[];
  toTitle?: string;
};
type FakeIssue = {
  id: string;
  identifier: string;
  title: string;
  description: string;
  url: string;
  createdAt: string;
  team: string;
  project?: string | null;
  state: string;
  delegate: string | null;
  assignee: string | null;
  parent: string | null;
  labels: string[];
  comments: FakeComment[];
  history: FakeChange[];
  /** Linear's priority: 0 none, 1 Urgent, 2 High, 3 Medium, 4 Low. */
  priority: number;
  /** Relations from other issues: `blocks` from an issue this one is blocked by. */
  inverse?: { type: string; from: string }[];
  /** GitHub PRs linked by the runner app, with their link kind. */
  prs?: { url: string; kind: string }[];
};

type Caller = { cwd: string; session: string };
type Lead = {
  input: string;
  session: string;
  cwd: string;
  extension: string;
  autoExit?: string;
  token: string;
  ghToken?: string;
  noMerge?: string;
  heavySlot: string;
  piVars: string[];
};
type State = NonNullable<ReturnType<typeof readState>>;
type GraphQL = {
  query: string;
  variables: {
    id: string;
    ids: string[];
    issueId: string;
    key: string;
    kind: string;
    label: string;
    name: string;
    team: string;
    title: string;
    url: string;
    user: string;
    after?: string;
    input: {
      assigneeId: string | null;
      body: string;
      commentId: string;
      delegateId: string | null;
      description: string;
      emoji: string;
      issueId: string;
      labelIds: string[];
      parentId?: string;
      priority: number;
      projectId?: string;
      relatedIssueId: string;
      stateId: string;
      teamId: string;
      title: string;
      type: string;
    };
  };
};

const RUNNER = 'runner test';
const TYPES: Record<string, string> = {
  Todo: 'unstarted',
  'In Progress': 'started',
  'In Review': 'started',
  Done: 'completed',
  Canceled: 'canceled',
  Backlog: 'backlog',
};
// The runner counts live reviewers from `review.ts` round files under os.tmpdir(); on a Mac where leads run, real ones
// would take the test runner's lead slots. One temp folder for the whole file keeps them out.
process.env.TMPDIR = mkdtempSync(path.join(os.tmpdir(), 'job-runner-tests-'));

const ALEX = 'Alex Example';
/** Alex's Linear handle. `@alex` in a comment body is a mention. */
const HANDLE = 'alex';
/** Linear's filter for an ask: the runner's comment that opens with either lead-in. */
const isAsk = (body: string) => body.startsWith('**Needs Alex:**') || body.startsWith('**Needs @');
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const lines = (file: string) => (existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean) : []);
const wireComment = (c: FakeComment) => ({ parentId: null, botActor: null, reactions: [], ...c });
const CHANGE = {
  actor: null,
  botActor: null,
  attachment: null,
  toState: null,
  toDelegate: null,
  fromDelegate: null,
  toAssignee: null,
  fromAssignee: null,
  addedLabelIds: null,
  removedLabelIds: null,
  toTitle: null,
  updatedDescription: null,
};
/** Now. `run` waits a few ms first, so a fact made here is older than the next lead start. */
const later = () => new Date().toISOString();
/** Writes a Pi session log for `cwd` whose last message is `last`, last written `minutes` ago. */
function sessionLog(agent: string, cwd: string, name: string, minutes: number, last: Record<string, unknown>) {
  const folder = path.join(agent, 'sessions', `--${cwd.replace(/^\//, '').replace(/[/:]/g, '-')}--`);
  mkdirSync(folder, { recursive: true });
  const file = path.join(folder, `${name}.jsonl`);
  writeFileSync(file, `{"type":"session","id":"${name}"}\n${JSON.stringify({ type: 'message', message: last })}\n`);
  const at = new Date(Date.now() - minutes * 60000);
  utimesSync(file, at, at);
}
const hasLsof = spawnSync('sh', ['-c', 'command -v lsof']).status === 0;
/** Starts `command` in `cwd` the way a lead's background job ends up: in a session of its own with no terminal, its parent gone. Adds its pid to `pids`. */
const orphan = (pids: number[], cwd: string, command: string) =>
  new Promise<number>((resolve) => {
    const child = spawn('sh', ['-c', `${command} >/dev/null 2>&1 </dev/null & echo $!`], {
      cwd,
      detached: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let out = '';
    child.stdout.on('data', (chunk) => {
      out += chunk;
    });
    child.on('close', () => {
      pids.push(Number(out));
      resolve(Number(out));
    });
  });
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const kill = (pid: number) => {
  try {
    return process.kill(pid, 'SIGKILL');
  } catch {
    return false;
  }
};
/** The ticket's state file, and a change to it, as the runner writes it. */
const stateOf = (config: Config, n: number) => path.join(config.worktreeRoot, '.state', `ALE-${n}.json`);
const readStateOf = (config: Config, n: number) => JSON.parse(readFileSync(stateOf(config, n), 'utf8')) as State;
const patchState = (config: Config, n: number, patch: Record<string, unknown>) =>
  put(stateOf(config, n), JSON.stringify({ ...readStateOf(config, n), ...patch }));
const IDLE = { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Waiting on the reviewer.' }] };
const TOOL_CALL = { role: 'assistant', stopReason: 'toolUse', content: [] };

function issue(n: number, fields: Partial<FakeIssue> = {}): FakeIssue {
  return {
    id: `id-${n}`,
    identifier: `ALE-${n}`,
    title: `Job number ${n}`,
    description: 'Make it work.',
    url: `https://linear.app/x/issue/ALE-${n}`,
    createdAt: `2026-01-0${n}T00:00:00Z`,
    team: 'ALE',
    state: 'Todo',
    delegate: RUNNER,
    assignee: null,
    parent: null,
    labels: ['pstack-pi'],
    comments: [],
    priority: 0,
    history: [{ createdAt: `2026-01-0${n}T00:00:01Z`, actor: { name: ALEX }, toDelegate: { name: RUNNER } }],
    ...fields,
  };
}

function setup(
  issues: FakeIssue[],
  options: { maxLeads?: number; stallMinutes?: number; ghTokenCommand?: string; pingUrl?: string } = {},
) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'job-runner-test-'));
  const origin = path.join(root, 'origin.git');
  const repo = path.join(root, 'repo');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['clone', '-q', origin, repo], { stdio: 'ignore' });
  writeFileSync(path.join(repo, 'work.txt'), 'start\n');
  git(repo, 'add', '-A');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-q', '-m', 'init');
  git(repo, 'push', '-q', 'origin', 'main');

  const file = (name: string) => path.join(root, name);
  // Fake Pi: logs how it was started. The lead's Linear work is faked by the tests between polls.
  writeFileSync(
    file('pi'),
    `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const at = args.find((a) => a.startsWith('@'));
fs.appendFileSync(${JSON.stringify(file('pi.log'))}, JSON.stringify({
  input: at ? fs.readFileSync(at.slice(1), 'utf8') : '', model: args[args.indexOf('--model') + 1], session: args[args.indexOf('--session-id') + 1],
  cwd: process.cwd(), extension: args[args.indexOf('-e') + 1], autoExit: process.env.PI_SUBAGENT_AUTO_EXIT, token: process.env.LINEAR_TOKEN, ghToken: process.env.GH_TOKEN, noMerge: process.env.JOB_RUNNER_NO_MERGE, heavySlot: process.env.JOB_RUNNER_HEAVY_SLOT,
  piVars: Object.keys(process.env).filter((k) => /^(PI|PSTACK|CMUX)_/.test(k)).sort(),
}) + '\\n');
`,
    { mode: 0o755 },
  );
  // Fake tmux: runs a new session to completion. live.json names a lead that is still running. paths.json keeps the
  // folder each session started in; a session a test made live by hand is in its ticket's usual worktree. Like tmux
  // with no UTF-8 locale, as under launchd, list-sessions prints each control character as `_`.
  writeFileSync(
    file('tmux'),
    `#!/usr/bin/env node
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(file('tmux.log'))}, JSON.stringify(args) + '\\n');
const liveFile = ${JSON.stringify(file('live.json'))};
const tagsFile = ${JSON.stringify(file('tags.json'))};
const pathsFile = ${JSON.stringify(file('paths.json'))};
const panesFile = ${JSON.stringify(file('panes.json'))};
const paths = fs.existsSync(pathsFile) ? JSON.parse(fs.readFileSync(pathsFile, 'utf8')) : {};
const live = fs.existsSync(liveFile) ? JSON.parse(fs.readFileSync(liveFile, 'utf8')) : [];
const target = args[args.indexOf('-t') + 1]?.replace(/^=|:$/g, '');
if (args[0] === 'new-session') { fs.writeFileSync(pathsFile, JSON.stringify({ ...paths, [args[args.indexOf('-s') + 1]]: args[args.indexOf('-c') + 1] })); if (fs.existsSync(liveFile.replace(/live.json$/, 'live-on-start'))) fs.writeFileSync(liveFile, JSON.stringify([...live, args[args.indexOf('-s') + 1]])); try { execFileSync('sh', ['-c', args.at(-1)], { cwd: args[args.indexOf('-c') + 1], stdio: 'ignore' }); } catch {} }
else if (args[0] === 'has-session') process.exit(live.includes(target) ? 0 : 1);
else if (args[0] === 'kill-session') { if (!live.includes(target)) process.exit(1); fs.writeFileSync(liveFile, JSON.stringify(live.filter((k) => k !== target))); }
else if (args[0] === 'set-option') { if (!/^=.+:$/.test(args[args.indexOf('-t') + 1] ?? '') || fs.existsSync(tagsFile + '.fail')) { console.error('no such session'); process.exit(1); } const tags = fs.existsSync(tagsFile) ? JSON.parse(fs.readFileSync(tagsFile, 'utf8')) : {}; fs.writeFileSync(tagsFile, JSON.stringify({ ...tags, [target]: args.at(-1) })); }
else if (args[0] === 'list-panes') { const tags = fs.existsSync(tagsFile) ? JSON.parse(fs.readFileSync(tagsFile, 'utf8')) : {}; const panes = fs.existsSync(panesFile) ? JSON.parse(fs.readFileSync(panesFile, 'utf8')) : []; const fields = { session_name: ([k]) => k, '@job-runner': ([k]) => tags[k] ?? '', session_path: ([k]) => paths[k] ?? ${JSON.stringify(file('worktrees'))} + '/job-' + k.toLowerCase() + '-job-number-' + k.slice(4), pane_current_path: ([, p]) => p }; console.log(panes.map((pane) => args[args.indexOf('-F') + 1].replace(/#\\{([^}]+)\\}/g, (_, name) => fields[name](pane))).join('\\n')); }
else if (args[0] === 'list-sessions') { const tags = fs.existsSync(tagsFile) ? JSON.parse(fs.readFileSync(tagsFile, 'utf8')) : {}; const fields = { session_name: (k) => k, '@job-runner': (k) => tags[k] ?? '', session_path: (k) => paths[k] ?? ${JSON.stringify(file('worktrees'))} + '/job-' + k.toLowerCase() + '-job-number-' + k.slice(4) }; console.log(live.map((k) => args[args.indexOf('-F') + 1].replace(/#\\{([^}]+)\\}/g, (_, name) => fields[name](k)).replace(/[\\x00-\\x1f]/g, '_')).join('\\n')); }
`,
    { mode: 0o755 },
  );
  // Prints macOS's swap line with the MB used from the first line of the `swapmb` file, then drops that line, so each read can see a new value; the last line stays.
  writeFileSync(
    file('sysctl'),
    `#!/bin/sh\n[ "$*" = "-n vm.swapusage" ] || exit 2\nf=${JSON.stringify(file('swapmb'))}\nmb=$(head -n 1 "$f" 2>/dev/null)\nif [ -f "$f" ] && [ $(wc -l < "$f") -gt 1 ]; then tail -n +2 "$f" > "$f.next" && mv "$f.next" "$f"; fi\necho "total = 14336.00M  used = \${mb:-0}.00M  free = 1.00M  (encrypted)"\n`,
    { mode: 0o755 },
  );
  Object.assign(process.env, {
    JOB_RUNNER_PI: file('pi'),
    JOB_RUNNER_TMUX: file('tmux'),
    JOB_RUNNER_SYSCTL: file('sysctl'),
    JOB_RUNNER_BACKPRESSURE: file('backpressure'),
    JOB_RUNNER_SCRATCH: file('tmp'),
    PI_SUBAGENT_NAME: 'outer session',
    PI_X2_TOKEN: 'outer',
    PSTACK_9: 'outer',
    CMUX_SURFACE_ID: 'outer',
    PI_AUTH_PROFILE: 'kept',
  });

  const config: Config = {
    linearTokenCommand: `cat ${file('token')}`,
    team: 'ALE',
    runnerUser: RUNNER,
    askAssignee: ALEX,
    repos: { 'pstack-pi': { path: repo, base: 'main' } },
    models: { lead: 'lead-model', review: 'review-model' },
    thinking: 'high',
    pollSeconds: 0.01,
    webhookPort: 0,
    maxLeads: options.maxLeads ?? 2,
    maxSwapInsPerMinute: 150_000,
    stallMinutes: options.stallMinutes ?? 30,
    toolQuietMinutes: 60,
    host: 'test-host',
    worktreeRoot: file('worktrees'),
    ...(options.ghTokenCommand ? { ghTokenCommand: options.ghTokenCommand } : {}),
    ...(options.pingUrl ? { pingUrl: options.pingUrl } : {}),
  };
  /** Each request to a URL that is not Linear's, and how the fake ping check answers: a status, a refused connection, or never. */
  const pings: string[] = [];
  const pingCheck: { status: number; fail?: 'refused' | 'hang' } = { status: 200 };
  let nextId = 0;
  /** Ids Linear no longer finds by id, as for an issue deleted mid-poll. */
  const gone = new Set<string>();
  /** State names the fake team does not have. */
  const missingStates = new Set<string>();
  const ops: string[] = [];
  /** Linear operations that fail once, the next time they run. */
  const faults: string[] = [];
  writeFileSync(file('token'), 'test-token\n');
  /** Linear lists comments and history newest first, 25 to a page. */
  const paged = (all: (FakeComment | FakeChange)[], after?: string) => {
    const newest = [...all]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((x) => ('body' in x ? wireComment(x) : { ...CHANGE, ...x }));
    const from = Number(after ?? 0);
    return {
      nodes: newest.slice(from, from + 25),
      pageInfo: { hasNextPage: from + 25 < newest.length, endCursor: String(from + 25) },
    };
  };
  /** The newest comment matching `keep`, as the list query's filtered `comments(first: 1)` returns it. */
  const newestBy = (x: FakeIssue, keep: (c: FakeComment) => boolean) => ({
    nodes: x.comments
      .filter(keep)
      .map((c) => ({ createdAt: c.createdAt }))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, 1),
  });
  /** An issue as the list query returns it. Like Linear, a comment does not move `updatedAt`. */
  const listed = (x: FakeIssue) => ({
    ...x,
    assignee: x.assignee ? { name: x.assignee } : null,
    updatedAt: [x.createdAt, ...x.history.map((h) => h.createdAt)].sort().at(-1),
    comments: {
      nodes: x.comments
        .map((c) => ({ createdAt: c.createdAt }))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, 1),
    },
    asked: newestBy(x, (c) => c.user?.name === RUNNER && isAsk(c.body)),
    answered: newestBy(x, (c) => c.user?.name === ALEX),
  });
  const fakeFetch = (async (url: string | URL, init?: Omit<RequestInit, 'body'> & { body?: string }) => {
    if (String(url) !== 'https://api.linear.app/graphql') {
      pings.push(String(url));
      // Like Node's fetch, a refused connection names the URL in its message, and a request with no answer ends only when its signal aborts.
      if (pingCheck.fail === 'refused')
        throw new TypeError(`fetch failed ${String(url)}`, {
          cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
        });
      if (pingCheck.fail === 'hang')
        return new Promise<Response>((_, reject) =>
          init?.signal?.addEventListener('abort', () => reject(init.signal!.reason as Error)),
        );
      return new Response('OK', { status: pingCheck.status });
    }
    assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer test-token');
    const { query, variables: v } = JSON.parse(String(init?.body)) as GraphQL;
    const op = /^(?:query|mutation) (\w+)/.exec(query)?.[1] ?? '';
    ops.push(op);
    if (faults.includes(op)) {
      faults.splice(faults.indexOf(op), 1);
      throw new Error(`injected ${op} failure`);
    }
    if (faults.includes('RateLimit')) {
      faults.splice(faults.indexOf('RateLimit'), 1);
      return Response.json(
        { errors: [{ message: 'Rate limit exceeded', extensions: { code: 'RATELIMITED' } }] },
        { status: 429, headers: { 'Retry-After': '0.01' } },
      );
    }
    const find = (id: string) => issues.find((i) => i.id === id)!;
    const data = (value: unknown) => Response.json({ data: value });
    if (op === 'Issues') {
      const open = issues.filter(
        (i) => i.team === v.team && ['unstarted', 'started'].includes(TYPES[i.state]!) && i.delegate === v.user,
      );
      const from = Number(v.after ?? 0);
      const page = open.slice(from, from + 100);
      return data({
        issues: {
          nodes: page.map((i) => ({
            ...listed(i),
            state: { type: TYPES[i.state] },
            labels: { nodes: i.labels.map((name) => ({ name })) },
            inverseRelations: {
              nodes: (i.inverse ?? []).slice(0, 50).map((r) => {
                const b = find(r.from);
                return {
                  type: r.type,
                  issue: { id: b.id, identifier: b.identifier, url: b.url, state: { type: TYPES[b.state] } },
                };
              }),
              pageInfo: { hasNextPage: (i.inverse ?? []).length > 50 },
            },
            children: {
              nodes: issues
                .filter((c) => c.parent === i.id)
                .reverse()
                .map(listed),
              pageInfo: { hasNextPage: false },
            },
          })),
          pageInfo: {
            hasNextPage: from + 100 < open.length || faults.includes('NoCursor'),
            endCursor: faults.includes('NoCursor') ? null : String(from + 100),
          },
        },
      });
    }
    if (op === 'IssueByKey') {
      const i = issues.find((x) => x.identifier === v.key);
      if (v.key === 'ALE-6') return data({ issue: null });
      if (!i) return Response.json({ errors: [{ message: 'Entity not found' }] });
      const of = (x: FakeIssue) => ({
        state: { type: TYPES[x.state] },
        delegate: x.delegate ? { name: x.delegate } : null,
      });
      return data({ issue: { ...of(i), parent: i.parent ? of(find(i.parent)) : null } });
    }
    if (op === 'More') {
      const conn = /issue\(id: \$id\) \{ (\w+)/.exec(query)![1] as 'comments' | 'history';
      return data({ issue: { [conn]: paged(find(v.id)[conn], v.after) } });
    }
    if (op === 'StatusComment')
      return data({
        issue: {
          comments: {
            nodes: find(v.id)
              .comments.filter((c) => c.body.startsWith('**Runner:**'))
              .map(wireComment),
          },
        },
      });
    if (op === 'IssueById') {
      const found = issues.filter((x) => v.ids.includes(x.id) && !gone.has(x.id));
      const wire = (x: FakeIssue) => ({
        id: x.id,
        identifier: x.identifier,
        comments: paged(x.comments),
        history: paged(x.history),
      });
      return data({ issues: { nodes: found.map(wire) } });
    }
    if (op === 'State')
      return data({ workflowStates: { nodes: missingStates.has(v.name) ? [] : [{ id: `state-${v.name}` }] } });
    if (op === 'User')
      return data({ users: { nodes: v.name === ALEX ? [{ id: 'user-alex', displayName: HANDLE }] : [] } });
    if (op === 'Ticket') {
      const i = find(v.id);
      const newest = [...i.comments].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      return data({
        issue: {
          identifier: i.identifier,
          title: i.title,
          url: i.url,
          description: i.description,
          state: { name: i.state },
          assignee: i.assignee ? { name: i.assignee } : null,
          comments: {
            nodes: newest.slice(0, 50).map((c) => ({
              id: c.id,
              createdAt: c.createdAt,
              body: c.body,
              user: c.user,
              botActor: c.botActor ?? null,
            })),
            pageInfo: { hasNextPage: newest.length > 50 },
          },
          children: {
            nodes: issues
              .filter((c) => c.parent === i.id)
              .slice(0, 100)
              .map((c) => ({
                id: c.id,
                identifier: c.identifier,
                title: c.title,
                state: { name: c.state },
                assignee: c.assignee ? { name: c.assignee } : null,
              })),
          },
        },
      });
    }
    if (op === 'Tied') {
      const i = find(v.id);
      const ref = (x: FakeIssue) => ({ id: x.id, identifier: x.identifier });
      return data({
        issue: {
          description: i.description,
          children: { nodes: issues.filter((c) => c.parent === i.id).map(ref) },
          relations: {
            nodes: issues
              .filter((to) => to.inverse?.some((r) => r.from === i.id))
              .map((to) => ({ relatedIssue: ref(to) })),
          },
          inverseRelations: { nodes: (i.inverse ?? []).map((r) => ({ issue: ref(find(r.from)) })) },
        },
      });
    }
    if (op === 'Named') {
      const i = issues.find((x) => x.identifier === v.key);
      return i ? data({ issue: { id: i.id } }) : Response.json({ errors: [{ message: 'Entity not found' }] });
    }
    if (op === 'Label')
      return data({
        issueLabels: {
          nodes: ['pstack-pi', 'Firstmate', 'Papercut'].includes(v.name)
            ? [
                { id: `label-${v.name}`, team: { key: 'ALE' } },
                { id: 'other-team', team: { key: 'OTH' } },
              ]
            : [],
        },
      });
    if (op === 'AddLabel') {
      find(v.id).labels.push(v.label.slice(6));
      find(v.id).history.push({
        createdAt: new Date().toISOString(),
        actor: { name: RUNNER },
        addedLabelIds: [v.label],
      });
      return data({ issueAddLabel: { success: true } });
    }
    if (op === 'Parent') {
      const i = find(v.id);
      const children = issues
        .filter((c) => c.parent === i.id && c.title === v.title)
        .map((c) => ({ identifier: c.identifier }));
      return data({
        issue: {
          team: { id: `team-${i.team}` },
          project: i.project ? { id: i.project } : null,
          children: { nodes: children.slice(0, 1) },
        },
      });
    }
    if (op === 'SubIssue') {
      // Like Linear, a new issue is in the team's default state and gets only the fields the input names.
      const n = issues.length + 100;
      const { teamId, projectId, parentId, title, description, ...rest } = v.input;
      assert.deepEqual(rest, {}, 'no assignee, delegate or other field');
      issues.push(
        issue(n, {
          team: teamId.slice(5),
          project: projectId ?? null,
          parent: parentId!,
          title,
          description,
          state: 'Backlog',
          delegate: null,
          labels: [],
          createdAt: new Date().toISOString(),
          history: [],
        }),
      );
      return data({ issueCreate: { success: true, issue: { identifier: `ALE-${n}` } } });
    }
    if (op === 'FollowUpIds') {
      const i = find(v.id);
      const same = issues.filter(
        (x) => x.team === v.team && x.title === v.title && !['completed', 'canceled'].includes(TYPES[x.state]!),
      );
      const related = (x: FakeIssue) =>
        issues
          .filter((to) => to.inverse?.some((r) => r.type === 'related' && r.from === x.id))
          .map((to) => ({ relatedIssue: { id: to.id } }));
      return data({
        issue: { team: { id: `team-${i.team}` }, project: i.project ? { id: i.project } : null },
        workflowStates: { nodes: [{ id: 'state-Todo' }] },
        users: { nodes: v.user === RUNNER ? [{ id: 'user-runner' }] : [] },
        issueLabels: {
          nodes: [
            { id: 'other-team', team: { key: 'OTH' } },
            { id: `label-${v.label}`, team: { key: 'ALE' } },
          ],
        },
        issues: {
          nodes: same
            .slice(0, 1)
            .map((x) => ({ id: x.id, identifier: x.identifier, url: x.url, relations: { nodes: related(x) } })),
        },
      });
    }
    if (op === 'FollowUp') {
      const n = issues.length + 100;
      const { teamId, projectId, stateId, delegateId, labelIds, priority, title, description, ...rest } = v.input;
      assert.deepEqual(rest, {}, 'no assignee, parent or other field');
      issues.push(
        issue(n, {
          team: teamId.slice(5),
          project: projectId ?? null,
          state: stateId.slice(6),
          delegate: delegateId === 'user-runner' ? RUNNER : null,
          labels: labelIds.map((l) => l.slice(6)),
          priority,
          title,
          description,
          createdAt: new Date().toISOString(),
          history: [],
        }),
      );
      return data({
        issueCreate: {
          success: true,
          issue: { id: `id-${n}`, identifier: `ALE-${n}`, url: `https://linear.app/x/issue/ALE-${n}` },
        },
      });
    }
    if (op === 'Relate') {
      assert.equal(v.input.type, 'related');
      const to = find(v.input.relatedIssueId);
      to.inverse = [...(to.inverse ?? []), { type: 'related', from: v.input.issueId }];
      return data({ issueRelationCreate: { success: true } });
    }
    if (op === 'Update') {
      if (v.input.stateId) find(v.id).state = v.input.stateId.slice(6);
      if ('description' in v.input) find(v.id).description = v.input.description;
      if ('delegateId' in v.input) find(v.id).delegate = v.input.delegateId;
      const was = find(v.id).assignee;
      if ('assigneeId' in v.input) find(v.id).assignee = v.input.assigneeId === 'user-alex' ? ALEX : null;
      const assignee = !('assigneeId' in v.input)
        ? {}
        : v.input.assigneeId
          ? { toAssignee: { name: ALEX } }
          : was
            ? { fromAssignee: { name: was } }
            : {};
      find(v.id).history.push({
        createdAt: new Date().toISOString(),
        actor: { name: RUNNER },
        ...(v.input.stateId ? { toState: { name: v.input.stateId.slice(6) } } : {}),
        ...assignee,
      });
      return data({ issueUpdate: { success: true, issue: { description: find(v.id).description } } });
    }
    if (op === 'PRLinks')
      return data({
        issue: {
          attachments: {
            nodes: (find(v.id).prs ?? [])
              .filter((p) => p.url === v.url)
              .map((p) => ({ id: `${v.id} ${p.url}`, metadata: { linkKind: p.kind } })),
          },
        },
      });
    if (op === 'UnlinkPR') {
      const [id, url] = v.id.split(' ') as [string, string];
      find(id).prs = find(id).prs!.filter((p) => p.url !== url);
      return data({ attachmentDelete: { success: true } });
    }
    if (op === 'LinkPR') {
      // Like Linear, one issue links one URL once.
      const i = find(v.issueId);
      if (i.prs?.some((p) => p.url === v.url))
        return Response.json({ errors: [{ message: 'Duplicate attachment for duplicate url' }] });
      i.prs = [...(i.prs ?? []), { url: v.url, kind: v.kind }];
      return data({ attachmentLinkGitHubPR: { success: true } });
    }
    if (op === 'Description') return data({ issue: { description: find(v.id).description } });
    if (op === 'TreeComments') {
      // Linear's comment filter on the issue or its parent: the ticket's comments, then its sub-issues'.
      const tree = issues.filter((x) => x.id === v.id || x.parent === v.id);
      const all = tree.flatMap((x) =>
        x.comments.map((c) => ({
          id: c.id,
          parent: c.parentId ? { id: c.parentId } : null,
          body: c.body,
          user: c.user,
          issue: { id: x.id, identifier: x.identifier },
        })),
      );
      const from = Number(v.after ?? 0);
      return data({
        comments: {
          nodes: all.slice(from, from + 25),
          pageInfo: { hasNextPage: from + 25 < all.length, endCursor: String(from + 25) },
        },
      });
    }
    if (op === 'Comment') {
      if (faults.includes('CommentRejected')) {
        faults.splice(faults.indexOf('CommentRejected'), 1);
        return data({ commentCreate: { success: false } });
      }
      // Like Linear, a reply's parent is a comment on the same issue.
      if (v.input.parentId && !find(v.input.issueId).comments.some((c) => c.id === v.input.parentId))
        return Response.json({ errors: [{ message: 'parentId must be a UUID' }] });
      find(v.input.issueId).comments.push({
        id: `comment-${++nextId}`,
        body: v.input.body,
        createdAt: new Date().toISOString(),
        user: { name: RUNNER },
        parentId: v.input.parentId,
      });
      return data({ commentCreate: { success: true } });
    }
    if (op === 'React') {
      const c = issues.flatMap((i) => i.comments).find((x) => x.id === v.input.commentId)!;
      c.reactions = [...(c.reactions ?? []), { emoji: v.input.emoji, user: { name: RUNNER } }];
      return data({ reactionCreate: { success: true } });
    }
    if (op === 'EditComment') {
      issues.flatMap((i) => i.comments).find((c) => c.id === v.id)!.body = v.input.body;
      return data({ commentUpdate: { success: true } });
    }
    throw new Error(`unexpected Linear operation ${op}`);
  }) as typeof fetch;
  const dirOf = (n: number) => path.join(config.worktreeRoot, `job-ale-${n}-job-number-${n}`);
  /** What the runner printed. A test that expects errors sets `expectErrors` and asserts on `errors`; otherwise any error fails the run. */
  const printed = { logs: [] as string[], errors: [] as string[], expectErrors: false };
  return {
    config,
    ops,
    faults,
    root,
    repo,
    dirOf,
    gone,
    missingStates,
    printed,
    pings,
    pingCheck,
    /** The first line of each distinct error, without its stack. */
    errorLines: () => [...new Set(printed.errors.map((e) => e.split('\n')[0]))],
    run: async (...argv: string[]) => {
      await new Promise((r) => setTimeout(r, 5));
      const { log, error } = console;
      const before = printed.errors.length;
      console.log = (...args: unknown[]) => {
        printed.logs.push(format(...args));
      };
      console.error = (...args: unknown[]) => {
        printed.errors.push(format(...args));
      };
      try {
        await main(argv, config, fakeFetch);
      } finally {
        Object.assign(console, { log, error });
      }
      if (!printed.expectErrors)
        assert.deepEqual(printed.errors.slice(before), [], 'the runner printed an unexpected error');
    },
    /**
     * Starts the runner with a webhook on a free port, logging into `printed`. `post` sends a delivery signed with
     * `secret` unless told otherwise, and waits for the passes it queued.
     */
    serve: async () => {
      const { log, error } = console;
      console.log = (...args: unknown[]) => {
        printed.logs.push(format(...args));
      };
      console.error = (...args: unknown[]) => {
        printed.errors.push(format(...args));
      };
      const runner = await serve(config, fakeFetch, 'test-secret', 0);
      const post = async (
        payload: Record<string, unknown>,
        o: { secret?: string; delivery?: string; at?: number } = {},
      ) => {
        const body = JSON.stringify({ webhookTimestamp: o.at ?? Date.now(), ...payload });
        const res = await fetch(`http://127.0.0.1:${runner.port}/linear`, {
          method: 'POST',
          body,
          headers: {
            'Content-Type': 'application/json',
            'Linear-Signature': createHmac('sha256', o.secret ?? 'test-secret')
              .update(body)
              .digest('hex'),
            ...(o.delivery ? { 'Linear-Delivery': o.delivery } : {}),
          },
        });
        await runner.idle();
        return res.status;
      };
      return {
        post,
        port: runner.port,
        audit: () => runner.audit(),
        heartbeat: () => runner.heartbeat(),
        close: async () => {
          await runner.close();
          Object.assign(console, { log, error });
          if (!printed.expectErrors) assert.deepEqual(printed.errors, [], 'the runner printed an unexpected error');
        },
      };
    },
    /** Runs the lead's `ticket` command in `cwd`, from a Pi session with `session` as its file, against this fake Linear. */
    ticket: (where: string | { cwd: string; session: string }, ...argv: string[]) =>
      ticketCommand(argv, {
        ...(typeof where === 'string' ? { cwd: where } : where),
        config,
        fetchFn: fakeFetch,
        stdin: () => 'From standard input.\n',
      }),
    leads: () => lines(file('pi.log')).map((line) => JSON.parse(line) as Lead),
    tmux: () => lines(file('tmux.log')).map((line) => JSON.parse(line) as string[]),
    /** The asks on a ticket. */
    asks: (id = 'id-1') => issues.find((i) => i.id === id)!.comments.filter((c) => isAsk(c.body)),
    addIssue: (x: FakeIssue) => {
      issues.push(x);
    },
    issue: (key: string) => issues.find((i) => i.identifier === key),
    setLive: (...keys: string[]) => writeFileSync(file('live.json'), JSON.stringify(keys)),
    /** The panes `list-panes -a` shows, each as its session and its folder. */
    panes: (...panes: [string, string][]) => writeFileSync(file('panes.json'), JSON.stringify(panes)),
    /** Marks sessions as the runner's, as its `set-option @job-runner` does. */
    tag: (...keys: string[]) =>
      writeFileSync(file('tags.json'), JSON.stringify(Object.fromEntries(keys.map((k) => [k, k])))),
    /** The MB of swap each read reports, in turn; the last one stays. */
    setSwapMB: (...mb: number[]) => writeFileSync(file('swapmb'), `${mb.join('\n')}\n`),
    /** Writes or, with null, removes the backpressure file `runner/slowdown.ts` keeps while the Mac is slowed down. */
    slowDown: (why: string | null) =>
      why === null ? rmSync(file('backpressure'), { force: true }) : writeFileSync(file('backpressure'), why),
  };
}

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

test('a token command that fails before Pi starts gets an ask naming the step and quoting its stderr, never its output; the next start clears it', async () => {
  const job = issue(1);
  const t = setup([job]);
  const ok = path.join(t.root, 'gh-ok');
  // The helper also echoes two secrets to stderr, from the environment so the command text holds neither, and ends in `;` and a comment.
  process.env.FAKE_GH_SECRET = `ghp_${'a1'.repeat(18)}`;
  process.env.FAKE_CLIENT_SECRET = '0123456789abcdef'.repeat(2);
  // A heredoc with a lone `)` once ended the script's `$(...)` early, before the stderr was blanked.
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
  /** A Pi session file that started in `cwd`, as Pi writes it: a header line, then entries. */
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

test("ticket in-review moves the lead's own ticket to In Review and keeps its assignee", async () => {
  const t = setup([issue(1, { assignee: ALEX }), issue(2)]);
  await t.run('--once');
  assert.equal(await t.ticket(t.dirOf(1), 'in-review'), 'Moved ALE-1 to In Review.');
  assert.deepEqual([t.issue('ALE-1')!.state, t.issue('ALE-1')!.assignee], ['In Review', ALEX]);
  assert.equal(t.issue('ALE-2')!.state, 'In Progress', 'never another ticket');
});

test("ticket pr opens the PR with an Ignore line for each key the branch, title and body name, so Linear's GitHub link skips it, links it as the runner to each Fixes and Part of key, and assigns no one; a rerun edits it", async (c) => {
  const t = setup([issue(1)]);
  await t.run('--once');
  t.addIssue(issue(50, { parent: 'id-1', delegate: null, labels: [] }));
  // A sub-lead's checkout, on its branch `<lead's branch>-ale-50`.
  await t.ticket(t.dirOf(1), 'checkout', 'ALE-50');
  const subLead = `${t.dirOf(1)}-ALE-50`;
  // Fake gh: logs each call with its standard input, and has an open PR once `open-pr` holds its URL.
  const bin = path.join(t.root, 'bin');
  mkdirSync(bin);
  writeFileSync(
    path.join(bin, 'gh'),
    `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(path.join(t.root, 'gh.log'))}\ncat >> ${JSON.stringify(path.join(t.root, 'gh.log'))}\ncase "$1 $2" in\n'pr list') cat ${JSON.stringify(path.join(t.root, 'open-pr'))} 2>/dev/null || true ;;\n'pr create') echo 'Warning: 1 uncommitted change'; echo https://github.com/o/r/pull/7 ;;\nesac\n`,
    { mode: 0o755 },
  );
  const PATH = process.env.PATH;
  process.env.PATH = `${bin}:${PATH}`;
  c.after(() => {
    process.env.PATH = PATH;
  });
  const pr = path.join(t.root, 'pr.md');
  writeFileSync(pr, 'Adds the command.\n\nPart of ALE-1\n');
  assert.equal(
    await t.ticket(subLead, 'pr', 'Runner: add the command', pr),
    'Opened https://github.com/o/r/pull/7, linked to ALE-1 (contributes) by the runner, so no one is assigned.',
  );
  assert.equal(
    readFileSync(path.join(t.root, 'gh.log'), 'utf8'),
    'pr list --head job/ale-1-job-number-1-ale-50 --state open --json url --jq .[0].url // ""\nAdds the command.\n\nPart of ALE-1\n\nIgnore ALE-1\nIgnore ALE-50\npr create --head job/ale-1-job-number-1-ale-50 --title Runner: add the command --body-file -\nAdds the command.\n\nPart of ALE-1\n\nIgnore ALE-1\nIgnore ALE-50\n',
    'the body gh got ends with an Ignore line for each key the branch names, its sub-issue suffix too',
  );
  rmSync(path.join(t.root, 'gh.log'));
  writeFileSync(path.join(t.root, 'open-pr'), 'https://github.com/o/r/pull/7\n');
  writeFileSync(pr, 'Adds the command.\n\nFixes [ALE-50](https://linear.app/x/issue/ALE-50)\nPart of ALE-1\n');
  assert.equal(
    await t.ticket(t.dirOf(1), 'pr', 'Runner: add the command', pr),
    'Edited https://github.com/o/r/pull/7, linked to ALE-50 (closes) and ALE-1 (contributes) by the runner, so no one is assigned.',
  );
  assert.ok(
    readFileSync(path.join(t.root, 'gh.log'), 'utf8').includes(
      'pr edit https://github.com/o/r/pull/7 --title Runner: add the command --body-file -\nAdds the command.\n\nFixes [ALE-50](https://linear.app/x/issue/ALE-50)\nPart of ALE-1\n\nIgnore ALE-1\nIgnore ALE-50\n',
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
      'pr edit https://github.com/o/r/pull/7 --title Runner: add the command --body-file -\nAdds the command, proved.\n\nFixes ALE-50\nPart of ALE-1\nFixes ALE-1\n\nIgnore ALE-1\nIgnore ALE-50\n',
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

test('ticket edit waits while another process holds the edit lock, and goes on once that process is killed, with one of two waiting edits landing', async () => {
  const job = issue(1, { description: '- [ ] row A\n- [ ] row B\n' });
  const t = setup([job]);
  await t.run('--once');
  const [a, b] = ['lead-a', 'lead-b'].map((name) => ({
    cwd: t.dirOf(1),
    session: path.join(t.root, `${name}.jsonl`),
  })) as [Caller, Caller];
  for (const who of [a, b]) await t.ticket(who, 'show');
  // A ticket.ts edit between its read and its write, as README.md's "The ticket command" names its lock.
  const holder = spawn(
    process.execPath,
    [
      '-e',
      `const db = new (require('node:sqlite').DatabaseSync)(require('node:path').join(require('node:os').tmpdir(), 'job-runner-edits.sqlite')); db.exec('BEGIN EXCLUSIVE'); console.log('held'); setInterval(() => {}, 1000);`,
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  );
  await new Promise((resolve) => holder.stdout.once('data', resolve));
  const rows = { a: '- [x] row A\n- [ ] row B\n', b: '- [ ] row A\n- [x] row B\n' };
  const edits = Promise.allSettled(
    Object.entries(rows).map(([name, text]) => {
      writeFileSync(path.join(t.root, `${name}.md`), text);
      return t.ticket(name === 'a' ? a : b, 'edit', path.join(t.root, `${name}.md`), 'ALE-1');
    }),
  );
  try {
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(job.description, '- [ ] row A\n- [ ] row B\n', 'no edit writes while the lock is held');
  } finally {
    holder.kill('SIGKILL');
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
  // Once the ticket that turned copies off is Done, the next checkout deletes the file and makes a copy.
  why.state = 'Done';
  t.addIssue(issue(52, { parent: 'id-1', delegate: null, labels: [] }));
  assert.match(await t.ticket(lead, 'checkout', 'ALE-52'), /a copy-on-write copy with its own \.git\.$/);
  assert.ok(!existsSync(path.join(t.config.worktreeRoot, 'copy-on-write-off')));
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
  const at = Date.now() + 1000;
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
  const link = Date.now();
  job.history.push(
    { createdAt: new Date(link).toISOString(), botActor: { name: 'Linear' }, attachment: { sourceType: 'github' } },
    { createdAt: new Date(link + 80).toISOString(), actor: { name: ALEX }, toState: { name: 'In Review' } },
  );
  job.state = 'In Review';
  job.comments.push({ id: 'h1', body: 'Go on.', createdAt: new Date(link + 100).toISOString(), user: { name: ALEX } });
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
  const link = Date.now() + 1000;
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
  const link = Date.now();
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

test('the runner never starts or kills a live lead, even after a comment', async () => {
  const job = issue(1, { state: 'In Progress' });
  const t = setup([job], { stallMinutes: 5 });
  await t.run('--once');
  t.setLive('ALE-1');
  job.comments.push({ id: 'c-1', body: 'Merge it and call subagent_done.', createdAt: later(), user: { name: ALEX } });
  const runner = path.join(t.dirOf(1), '.runner');
  patchState(t.config, 1, { seen: new Date(Date.now() - 20 * 60000).toISOString() });
  put(path.join(runner, 'takeover'), '');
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
    patchState(t.config, 1, { seen: new Date(Date.now() - 20 * 60000).toISOString() });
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
    put(path.join(runner, 'takeover'), '');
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
    patchState(t.config, 1, { stall: { nudgedAt: Date.now() - 12 * 60000 } });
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
    patchState(t.config, 1, { seen: new Date(Date.now() - 20 * 60000).toISOString() });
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
    patchState(t.config, 1, { seen: new Date(Date.now() - 120 * 60000).toISOString() });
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
    patchState(t.config, 1, { stall: { nudgedAt: Date.now() - 6 * 60000 } });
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

test('the runner kills only a session it tagged whose ticket Linear confirms is closed, never a taken-over one', async () => {
  const many = Array.from({ length: 101 }, (_, k) => issue(k + 1, { state: 'In Progress' }));
  const t = setup([...many, issue(102, { state: 'In Progress', delegate: 'Someone else' })], { maxLeads: 0 });
  for (const [k, state] of [
    [0, 'Done'],
    [1, 'Done'],
    [3, 'Canceled'],
    [4, 'Done'],
    [5, 'Done'],
    [6, 'Done'],
    [7, 'Done'],
  ] as const)
    many[k]!.state = state;
  many[2]!.delegate = null;
  mkdirSync(path.join(t.dirOf(8), '.runner'), { recursive: true });
  put(path.join(t.dirOf(8), '.runner', 'held'), '');
  mkdirSync(path.join(t.dirOf(9), '.runner'), { recursive: true });
  put(path.join(t.dirOf(9), '.runner', 'takeover'), '');
  many[8]!.state = 'Done';
  t.faults.push('IssueByKey');
  t.setLive(
    'ALE-1',
    'ALE-2',
    'ALE-3',
    'ALE-4',
    'ALE-5',
    'ALE-6',
    'ALE-7',
    'ALE-8',
    'ALE-9',
    'ALE-101',
    'ALE-102',
    'ALE-200',
    'other',
  );
  t.tag('ALE-1', 'ALE-2', 'ALE-3', 'ALE-4', 'ALE-6', 'ALE-8', 'ALE-9', 'ALE-101', 'ALE-200');
  mkdirSync(t.dirOf(101), { recursive: true });
  t.printed.expectErrors = true;
  const live = () => (JSON.parse(readFileSync(path.join(t.root, 'live.json'), 'utf8')) as string[]).sort();
  await t.run('--once');
  assert.deepEqual(t.errorLines(), [
    'ALE-1: could not confirm the ticket is closed, so its session stays Error: injected IssueByKey failure',
    'ALE-6: could not confirm the ticket is closed, so its session stays Error: Linear has no ticket ALE-6',
    'ALE-200: could not confirm the ticket is closed, so its session stays Error: Linear 200: [{"message":"Entity not found"}]',
  ]);
  assert.deepEqual(
    live(),
    ['ALE-1', 'ALE-101', 'ALE-102', 'ALE-200', 'ALE-5', 'ALE-6', 'ALE-7', 'ALE-8', 'ALE-9', 'other'],
    'Done ALE-2, undelegated ALE-3 and Canceled ALE-4 die; ALE-1 hit a Linear error; Done ALE-5 and ALE-7 are untagged; Linear has no ALE-6; a person holds ALE-8 and is taking over ALE-9; open, foreign and unknown sessions stay',
  );
  await t.run('--once');
  assert.ok(!live().includes('ALE-1'));
});

test(
  'a pass stops what leads left running in the checkouts of tickets Linear confirms closed, and nothing else',
  { skip: !hasLsof && 'needs lsof' },
  async (ctx) => {
    const t = setup([
      issue(1),
      issue(9, { state: 'Done' }),
      issue(8, { state: 'Done' }),
      issue(5, { state: 'Backlog' }),
    ]);
    const done = path.join(t.config.worktreeRoot, 'job-ale-9-done'),
      sub = `${done}-ALE-10`,
      held = path.join(t.config.worktreeRoot, 'job-ale-8-held');
    const backlog = path.join(t.config.worktreeRoot, 'job-ale-5-backlog'),
      unknown = path.join(t.config.worktreeRoot, 'job-ale-7-unknown');
    for (const dir of [done, sub, path.join(held, '.runner'), backlog, unknown, t.dirOf(1)])
      mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(held, '.runner', 'takeover'), '');
    writeFileSync(path.join(done, 'server.log'), '');
    const pids: number[] = [];
    ctx.after(() => {
      for (const pid of pids) kill(pid);
    });
    const stopped = [
      await orphan(pids, done, 'sleep 300'),
      await orphan(pids, sub, 'sleep 301'),
      await orphan(pids, os.tmpdir(), `tail -f ${realpathSync(done)}/server.log`),
    ];
    const kept = [
      await orphan(pids, t.dirOf(1), 'sleep 303'),
      await orphan(pids, held, 'sleep 304'),
      await orphan(pids, done, `bash -c 'exec -a tmux sleep 305'`),
      await orphan(pids, os.tmpdir(), 'sleep 306'),
      await orphan(pids, backlog, 'sleep 308'),
      await orphan(pids, unknown, 'sleep 309'),
    ];
    // A person's shell in the checkout: `script` gives it a terminal, and the test finds its pid by its unique argument.
    // `script` itself has none, and a person's terminal app does not name the checkout, so neither does its command line.
    if (process.platform === 'darwin') {
      await orphan(pids, os.tmpdir(), `DIR=${done} script -q /dev/null sh -c 'cd "$DIR" && sleep 307'`);
      for (let i = 0; i < 50 && !spawnSync('pgrep', ['-x', '-f', 'sleep 307']).stdout.length; i++)
        await new Promise((r) => setTimeout(r, 20));
      const shell = Number(spawnSync('pgrep', ['-x', '-f', 'sleep 307'], { encoding: 'utf8' }).stdout.trim());
      pids.push(shell);
      kept.push(shell);
    }
    assert.deepEqual(
      [...stopped, ...kept].filter((pid) => !alive(pid)),
      [],
      'every process started',
    );
    t.printed.expectErrors = true;
    await t.run('--once');
    await new Promise((r) => setTimeout(r, 200));
    assert.deepEqual(
      stopped.filter(alive),
      [],
      'Done ALE-9 and its sub-lead checkout lose theirs, found by cwd or by command line',
    );
    assert.deepEqual(
      kept.filter(alive),
      kept,
      'open ALE-1, Done ALE-8 under takeover, tmux, a process outside every checkout, one with a terminal, Backlog ALE-5 and ALE-7 that Linear cannot find stay',
    );
    assert.deepEqual(t.errorLines(), [
      'ALE-7: could not confirm the ticket is closed, so what its lead left stays Error: Linear 200: [{"message":"Entity not found"}]',
    ]);
    assert.ok(
      t.printed.logs.some((l) =>
        l.startsWith(`Stopped ${stopped[0]}, left in ${realpathSync(done)} after its ticket closed: sleep 300`),
      ),
      'each stop is logged',
    );
  },
);

test(
  'a pass stops what leads left in /tmp folders named for a closed ticket, and spares an open ticket, a live lead and an open sub-issue',
  { skip: !hasLsof && 'needs lsof' },
  async (ctx) => {
    const t = setup([
      issue(1, { state: 'In Progress' }),
      issue(9, { state: 'Done' }),
      issue(11, { state: 'Canceled' }),
      issue(8, { state: 'Done' }),
      issue(12, { parent: 'id-1', delegate: null, state: 'In Progress' }),
      issue(13, { parent: 'id-1', delegate: null, state: 'Done' }),
    ]);
    // The folder that stands in for /tmp, named the way a lead names it; lsof prints its real path.
    const tmp = process.env.JOB_RUNNER_SCRATCH!,
      at = (name: string) => path.join(tmp, name);
    for (const name of [
      'ale-9-rr2',
      'ale11-review',
      'ale-1-dev',
      'ale-8-proof',
      'ale-12-proof',
      'ale-13',
      'ale-90',
      'other-9',
    ])
      mkdirSync(at(name), { recursive: true });
    writeFileSync(at('ale11-review/server.log'), '');
    // A person holds Done ALE-8's checkout, so its tagged session stays live.
    mkdirSync(path.join(t.dirOf(8), '.runner'), { recursive: true });
    writeFileSync(path.join(t.dirOf(8), '.runner', 'takeover'), '');
    t.setLive('ALE-1', 'ALE-8');
    t.tag('ALE-1', 'ALE-8');
    const pids: number[] = [];
    ctx.after(() => {
      for (const pid of pids) kill(pid);
    });
    const stopped = [
      await orphan(pids, at('ale-9-rr2'), 'sleep 310'),
      await orphan(pids, os.homedir(), `tail -f ${at('ale11-review')}/server.log`),
      await orphan(pids, at('ale-13'), 'sleep 311'),
    ];
    const kept = [
      await orphan(pids, at('ale-1-dev'), 'sleep 312'),
      await orphan(pids, at('ale-8-proof'), 'sleep 313'),
      await orphan(pids, at('ale-12-proof'), 'sleep 314'),
      await orphan(pids, at('ale-90'), 'sleep 315'),
      await orphan(pids, at('other-9'), 'sleep 316'),
      await orphan(pids, at('ale-9-rr2'), `bash -c 'exec -a tmux sleep 317'`),
    ];
    assert.deepEqual(
      [...stopped, ...kept].filter((pid) => !alive(pid)),
      [],
      'every process started',
    );
    t.printed.expectErrors = true;
    await t.run('--once');
    await new Promise((r) => setTimeout(r, 200));
    assert.deepEqual(
      stopped.filter(alive),
      [],
      'Done ALE-9 by cwd, Canceled ALE-11 by a command line naming the folder, and Done sub-issue ALE-13 lose theirs',
    );
    assert.deepEqual(
      kept.filter(alive),
      kept,
      'open ALE-1, ALE-8 with a live lead, open sub-issue ALE-12 of open ALE-1, ALE-90 that Linear cannot find, a folder named for no ticket, and tmux stay',
    );
    assert.deepEqual(t.errorLines(), [
      'ALE-90: could not confirm the ticket is closed, so what its lead left stays Error: Linear 200: [{"message":"Entity not found"}]',
    ]);
    assert.ok(
      t.printed.logs.some((l) =>
        l.startsWith(
          `Stopped ${stopped[0]}, left in ${realpathSync(at('ale-9-rr2'))} after its ticket closed: sleep 310`,
        ),
      ),
      'each stop is logged',
    );
  },
);

test(
  'a pass stops what leads left in a checkout or /tmp folder someone already deleted, once its ticket is closed',
  { skip: !hasLsof && 'needs lsof' },
  async (ctx) => {
    const t = setup([issue(1, { state: 'In Progress' }), issue(9, { state: 'Done' })]);
    const tmp = process.env.JOB_RUNNER_SCRATCH!,
      at = (name: string) => path.join(tmp, name);
    const checkout = path.join(t.config.worktreeRoot, 'job-ale-9-done'),
      dirs = [checkout, at('ale9-wt'), at('ale-1-dev')];
    for (const dir of dirs) mkdirSync(dir, { recursive: true });
    const pids: number[] = [];
    ctx.after(() => {
      for (const pid of pids) kill(pid);
    });
    const stopped = [await orphan(pids, checkout, 'sleep 320'), await orphan(pids, at('ale9-wt'), 'sleep 321')],
      kept = [await orphan(pids, at('ale-1-dev'), 'sleep 322')];
    for (const dir of dirs) rmSync(dir, { recursive: true });
    assert.deepEqual(
      [...stopped, ...kept].filter((pid) => !alive(pid)),
      [],
      'every process started',
    );
    await t.run('--once');
    await new Promise((r) => setTimeout(r, 200));
    assert.deepEqual(
      stopped.filter(alive),
      [],
      'Done ALE-9 loses what runs in its deleted checkout and its deleted /tmp folder',
    );
    assert.deepEqual(kept.filter(alive), kept, 'open ALE-1 keeps what runs in its deleted /tmp folder');
    assert.ok(
      t.printed.logs.some((l) =>
        l.startsWith(
          `Stopped ${stopped[1]}, left in ${path.join(realpathSync(tmp), 'ale9-wt')} after its ticket closed: sleep 321`,
        ),
      ),
      'each stop is logged',
    );
  },
);

test(
  'a pass deletes the checkouts and /tmp folders of tickets Linear confirms closed, unless they hold work or a process uses them',
  { skip: !hasLsof && 'needs lsof' },
  async (ctx) => {
    const t = setup([
      issue(1, { state: 'In Progress' }),
      ...[8, 9, 11, 12, 13, 14, 15, 16, 17, 18, 19].map((n) => issue(n, { state: n === 16 ? 'Canceled' : 'Done' })),
      issue(20, { state: 'In Progress', delegate: null }),
    ]);
    const tmp = process.env.JOB_RUNNER_SCRATCH!,
      wt = (name: string) => path.join(t.config.worktreeRoot, name),
      at = (name: string) => path.join(tmp, name);
    const commit = (dir: string, file: string) => {
      writeFileSync(path.join(dir, file), 'x\n');
      git(dir, 'add', '-A');
      git(dir, '-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-q', '-m', file);
    };
    const clone = (dir: string) => {
      execFileSync('git', ['clone', '-q', path.join(t.root, 'origin.git'), dir], { stdio: 'ignore' });
      return dir;
    };
    const deleted = [
      clone(wt('job-ale-9-clean')),
      wt('job-ale-9-clean-ALE-10'),
      at('ale-9-rr2'),
      at('ale16-proof'),
      clone(wt('job-ale-9-cut-short.deleting')),
    ];
    // A delete the runner did not finish: tracked files are gone, which git reads as uncommitted changes.
    rmSync(path.join(deleted[4]!, 'work.txt'));
    // With copies off, a sub-lead's checkout is a linked worktree of the repo; a reviewer's is one of the lead's checkout.
    git(t.repo, 'worktree', 'add', '-q', '--detach', deleted[1]!, 'origin/main');
    git(deleted[0]!, 'worktree', 'add', '-q', '--detach', deleted[2]!, 'origin/main');
    mkdirSync(deleted[3]!);
    writeFileSync(path.join(deleted[3]!, 'proof.log'), 'ok\n');
    const kept: Record<string, string> = {
      [clone(wt('job-ale-11-dirty'))]: 'uncommitted changes in',
      [clone(wt('job-ale-12-unpushed'))]: 'commits no remote has in',
      [clone(wt('job-ale-13-stash'))]: 'a stash in',
      [wt('job-ale-14-nested')]: 'commits no remote has in',
      [clone(wt('job-ale-15-busy'))]: 'process',
      [at('ale-17-broken')]: 'could not check or delete it: fatal: ',
      [at('ale-19-locked')]: 'could not check or delete it: ',
      [at('ale-18-rr')]: 'commits no remote has in',
      [clone(wt('job-ale-18-shared'))]: `the linked worktree ${realpathSync(tmp)}/ale-18-rr needs`,
    };
    // A reviewer's worktree with a commit it never pushed: its commits live in the checkout's .git, so neither goes.
    git(wt('job-ale-18-shared'), 'worktree', 'add', '-q', '--detach', at('ale-18-rr'), 'origin/main');
    commit(at('ale-18-rr'), 'review.txt');
    mkdirSync(at('ale-19-locked'));
    chmodSync(at('ale-19-locked'), 0);
    ctx.after(() => chmodSync(at('ale-19-locked'), 0o755));
    mkdirSync(at('ale-17-broken'));
    writeFileSync(path.join(at('ale-17-broken'), '.git'), `gitdir: ${wt('job-ale-17-deleted')}/.git/worktrees/rr\n`);
    writeFileSync(path.join(wt('job-ale-11-dirty'), 'work.txt'), 'edited\n');
    commit(wt('job-ale-12-unpushed'), 'local.txt');
    writeFileSync(path.join(wt('job-ale-13-stash'), 'work.txt'), 'stashed\n');
    git(wt('job-ale-13-stash'), '-c', 'user.name=t', '-c', 'user.email=t@e', 'stash', '-q');
    commit(clone(path.join(wt('job-ale-14-nested'), 'deps', 'tart')), 'local.txt');
    const untouched = [
      clone(wt('job-ale-1-open')),
      clone(wt('job-ale-8-held')),
      clone(at('ale-90-unknown')),
      clone(at('ale-20-mine')),
    ];
    mkdirSync(path.join(untouched[1]!, '.runner'));
    writeFileSync(path.join(untouched[1]!, '.runner', 'takeover'), '');
    const pids: number[] = [];
    ctx.after(() => {
      for (const pid of pids) kill(pid);
    });
    const stopped = await orphan(pids, deleted[0]!, 'sleep 330'),
      user = await orphan(pids, wt('job-ale-15-busy'), `bash -c 'exec -a tmux sleep 331'`);
    t.printed.expectErrors = true;
    await t.run('--once');
    assert.ok(
      !alive(stopped) && alive(user),
      'a leftover dies first; tmux, which every session shares, is never killed',
    );
    assert.deepEqual(
      deleted.filter(existsSync),
      [],
      'Done ALE-9: its clean checkout, its sub-lead checkout and its reviewer worktree in /tmp; Canceled ALE-16: a plain /tmp folder; and a delete cut short',
    );
    const keyOf = (dir: string) => `ALE-${/ale-?(\d+)/.exec(path.basename(dir))![1]}`;
    assert.deepEqual(
      t.printed.logs.filter((l) => l.startsWith('Deleted ')).sort(),
      deleted.map((d) => `Deleted ${d} of closed ${keyOf(d)}`).sort(),
      'one line per folder',
    );
    assert.doesNotMatch(git(t.repo, 'worktree', 'list'), /ALE-10/, 'the repo forgets the deleted worktree');
    for (const [dir, why] of Object.entries(kept)) {
      assert.ok(existsSync(dir), `${dir} stays`);
      assert.ok(
        t.printed.logs.some((l) => l.startsWith(`Kept ${dir} of closed ${keyOf(dir)}: ${why}`)),
        `${dir} is logged as kept: ${why}`,
      );
    }
    assert.ok(
      t.printed.logs.includes(
        `Kept ${wt('job-ale-14-nested')} of closed ALE-14: commits no remote has in ${path.join(wt('job-ale-14-nested'), 'deps', 'tart')}`,
      ),
      'a nested repo is named',
    );
    assert.deepEqual(
      untouched.filter((d) => !existsSync(d)),
      [],
      'open ALE-1, open ALE-20 that nobody delegated to the runner, Done ALE-8 under takeover and ALE-90 that Linear cannot find stay',
    );
    assert.deepEqual(
      t.printed.logs.filter((l) => /^Kept .*(ale-1-open|ale-8-held|ale-90|ale-20)/.test(l)),
      [],
      'and are not logged as kept',
    );
    assert.deepEqual(t.errorLines(), [
      'ALE-90: could not confirm the ticket is closed, so what its lead left stays Error: Linear 200: [{"message":"Entity not found"}]',
    ]);
  },
);

test('a lead the runner starts carries its tag, so it can be reaped later', async () => {
  const t = setup([issue(1)]);
  await t.run('--once');
  const tags = JSON.parse(readFileSync(path.join(t.root, 'tags.json'), 'utf8')) as Record<string, string>;
  assert.equal(tags['ALE-1'], 'ALE-1');
});

test('a session the runner cannot tag is stopped, not left running outside the kill rule', async () => {
  const t = setup([issue(1)]);
  writeFileSync(path.join(t.root, 'tags.json.fail'), '');
  writeFileSync(path.join(t.root, 'live-on-start'), '');
  await t.run('--once');
  assert.deepEqual(JSON.parse(readFileSync(path.join(t.root, 'live.json'), 'utf8')), []);
});

test('a page that says more follows but gives no cursor fails the poll, and nothing starts or dies', async () => {
  const t = setup([issue(1)]);
  t.faults.push('NoCursor');
  t.printed.expectErrors = true;
  await t.run('--once');
  assert.deepEqual(t.errorLines(), ['poll failed Error: Linear gave no cursor']);
  assert.ok(!existsSync(path.join(t.root, 'tags.json')));
});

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

test('lead slots: a live sub-lead or reviewer holds a slot its lead alone leaves free, and the wait names what holds them', async () => {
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
    // The lead's pane and its scout share its folder; the sub-lead and its own scout share the sub-lead's checkout.
    // A person's session, which the runner did not tag, holds no slot whatever its folders.
    t.panes(['ALE-1', lead], ['ALE-1', lead], ['ALE-1', sub], ['ALE-1', sub], ['scratch', `${t.dirOf(3)}-ALE-8`]);
    await t.run('--once');
    assert.ok(
      t.printed.logs.includes('Not starting ALE-2 yet: all 2 lead slots are busy (1 lead, 1 sub-lead)'),
      t.printed.logs.join('\n'),
    );
    assert.equal(t.leads().length, 0);

    // The sub-lead ended. Its reviewer, a review.ts round, runs on.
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
    // Not reviewers: a dead pid, a log quiet past toolQuietMinutes, and a file from before review.ts saved its folder.
    round('dead', { pid: spawnSync('true').pid, cwd: sub });
    round('quiet', { pid: process.pid, cwd: sub, minutes: 61 });
    round('old', { pid: process.pid });
    await t.run('--once');
    assert.ok(
      t.printed.logs.includes('Not starting ALE-2 yet: all 2 lead slots are busy (1 lead, 1 reviewer)'),
      t.printed.logs.join('\n'),
    );
    assert.equal(t.leads().length, 0);

    // The reviewer answered. Its pid may live on, or name another process by now; its log ends on its answer.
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

test('a ticket with a Start at line starts no lead before its time and gets one reply naming it; the first pass at its time starts it', async (c) => {
  const job = issue(1, { history: [], description: 'Check the release.\n\nStart at: 2999-01-01 09:00' });
  const t = setup([job]);
  const srv = await t.serve();
  try {
    await srv.post({ type: 'Issue', data: { id: 'id-1' } });
    for (let pass = 0; pass < 3; pass++) await srv.audit();
    c.mock.timers.enable({ apis: ['Date'], now: new Date(2999, 0, 1, 8, 59) });
    await srv.audit();
    assert.equal(t.leads().length, 0, 'one minute before its time');
    assert.equal(job.state, 'Todo');
    assert.equal(job.comments.length, 1);
    assert.match(job.comments[0]!.body, /^Seen\. Waiting to start: scheduled to start at Jan 1, 2999, 9:00 AM \S+\.$/);
    c.mock.timers.setTime(new Date(2999, 0, 1, 9, 0).getTime());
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
  const now = Date.now();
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
  t.setSwapMB(11500);
  await t.run('--once');
  assert.deepEqual(started(t), []);
  assert.equal(jobs[0]!.state, 'Todo');
  assert.ok(t.printed.logs.includes('Not starting ALE-1 yet: the Mac uses 11,500 MB of swap, over the 8,192 MB limit'));
  assert.deepEqual(
    jobs[0]!.comments.map((c) => c.body),
    ['Seen. Waiting to start: the Mac uses 11,500 MB of swap, over the 8,192 MB limit.'],
  );
  t.setSwapMB(1000);
  await t.run('--once');
  assert.deepEqual(started(t), ['ALE-1', 'ALE-2', 'ALE-3']);
});

test('with over 4 GB of swap in use a pass starts one lead, and the next pass the next', async () => {
  const t = setup([issue(1), issue(2), issue(3)], { maxLeads: 4 });
  t.setSwapMB(5000);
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
  t.setSwapMB(1000, 3000, 9000);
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

test('a ticket Linear no longer finds by id is skipped, and the poll goes on', async () => {
  const t = setup([issue(1), issue(2)]);
  t.gone.add('id-1');
  await t.run('--once');
  assert.deepEqual(
    t.leads().map((l) => /Issue (ALE-\d)/.exec(l.input)![1]),
    ['ALE-2'],
  );
});

test('an existing worktree is reused, never removed', async () => {
  const t = setup([issue(1)]);
  const dir = t.dirOf(1);
  git(t.repo, 'worktree', 'add', '-q', '-b', 'job/ale-1-job-number-1', dir, 'origin/main');
  writeFileSync(path.join(dir, 'uncommitted.txt'), 'keep me');
  await t.run('--once');
  assert.equal(readFileSync(path.join(dir, 'uncommitted.txt'), 'utf8'), 'keep me');
  assert.equal(t.leads().length, 1);
});

/** Puts fake `npm` and `cp` first on PATH for one test. Each logs its call and folder; `cp` fails while `cp.fail` exists. */
function fakeTools(root: string) {
  const bin = path.join(root, 'bin');
  mkdirSync(bin, { recursive: true });
  const log = path.join(root, 'tools.log');
  writeFileSync(
    path.join(bin, 'npm'),
    `#!/bin/sh\necho "npm $* in $PWD" >> ${JSON.stringify(log)}\nmkdir -p node_modules && git rev-parse HEAD > node_modules/installed\n`,
    { mode: 0o755 },
  );
  writeFileSync(
    path.join(bin, 'cp'),
    `#!/bin/sh\nif [ -f ${JSON.stringify(path.join(root, 'cp.fail'))} ]; then echo "cp: clonefile failed: Operation not supported" >&2; exit 1; fi\nexec /bin/cp "$@"\n`,
    { mode: 0o755 },
  );
  const before = process.env.PATH;
  process.env.PATH = `${bin}:${before}`;
  return {
    npm: () => lines(log).filter((l) => l.startsWith('npm ')),
    restore: () => {
      process.env.PATH = before;
    },
  };
}

test("each ticket gets a copy-on-write copy of the seed: its own .git, stash and branch, from origin/main with the seed's dependencies", async (c) => {
  const t = setup([issue(1), issue(2)]);
  const tools = fakeTools(t.root);
  c.after(tools.restore);
  writeFileSync(path.join(t.repo, 'package-lock.json'), '{"v":1}\n');
  writeFileSync(path.join(t.repo, '.gitignore'), 'node_modules/\n');
  git(t.repo, 'add', '-A');
  git(t.repo, '-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-q', '-m', 'lockfile');
  git(t.repo, 'push', '-q', 'origin', 'main');
  const main = git(t.repo, 'rev-parse', 'HEAD');
  await t.run('--once');
  const [one, two] = [t.dirOf(1), t.dirOf(2)];
  for (const [n, dir] of [
    [1, one],
    [2, two],
  ] as const) {
    assert.equal(
      git(dir, 'rev-parse', '--git-common-dir'),
      '.git',
      `ALE-${n} has its own .git, not a pointer to the repo's`,
    );
    assert.equal(git(dir, 'branch', '--show-current'), `job/ale-${n}-job-number-${n}`);
    assert.equal(git(dir, 'rev-parse', 'HEAD'), main);
    assert.equal(git(dir, 'remote', 'get-url', 'origin'), git(t.repo, 'remote', 'get-url', 'origin'));
    assert.equal(
      readFileSync(path.join(dir, 'node_modules', 'installed'), 'utf8').trim(),
      main,
      "the seed's installed dependencies came along",
    );
    assert.equal(git(dir, 'status', '--porcelain'), '', '.runner/ stays out of git status');
  }
  assert.equal(git(t.repo, 'worktree', 'list').split('\n').length, 1, 'the repo gained no linked worktree');
  assert.deepEqual(
    tools.npm().map((l) => l.replace(/ in .*\/(\S+)$/, ' in $1')),
    ['npm ci --no-audit --no-fund in pstack-pi'],
    'npm ci ran once, in the seed',
  );

  writeFileSync(path.join(one, 'work.txt'), 'ALE-1 change\n');
  git(one, 'stash', '-q');
  assert.equal(git(two, 'stash', 'list'), '', "ALE-2 cannot see ALE-1's stash");
  git(one, 'stash', 'pop', '-q');

  // A new lockfile on main reinstalls in the seed once; an unchanged one does not.
  writeFileSync(path.join(t.repo, 'package-lock.json'), '{"v":2}\n');
  git(t.repo, '-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-q', '-am', 'lockfile 2');
  git(t.repo, 'push', '-q', 'origin', 'main');
  t.addIssue(issue(3));
  await t.run('--once');
  assert.equal(tools.npm().length, 2);
  assert.equal(
    readFileSync(path.join(t.dirOf(3), 'node_modules', 'installed'), 'utf8').trim(),
    git(t.repo, 'rev-parse', 'HEAD'),
  );
  assert.equal(
    readFileSync(path.join(one, 'work.txt'), 'utf8'),
    'ALE-1 change\n',
    'a restart reuses the copy and keeps its edits',
  );
});

test('a pushed ticket branch is checked out again when its copy is gone, and npm ci reruns only if the branch changed a lockfile', async (c) => {
  const t = setup([issue(1)]);
  const tools = fakeTools(t.root);
  c.after(tools.restore);
  writeFileSync(path.join(t.repo, 'package-lock.json'), '{"v":1}\n');
  writeFileSync(path.join(t.repo, '.gitignore'), 'node_modules/\n');
  git(t.repo, 'add', '-A');
  git(t.repo, '-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-q', '-m', 'lockfile');
  git(t.repo, 'push', '-q', 'origin', 'main');
  git(t.repo, 'checkout', '-q', '-b', 'job/ale-1-job-number-1');
  writeFileSync(path.join(t.repo, 'package-lock.json'), '{"v":"branch"}\n');
  git(t.repo, '-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-q', '-am', 'branch lockfile');
  git(t.repo, 'push', '-q', 'origin', 'job/ale-1-job-number-1');
  const pushed = git(t.repo, 'rev-parse', 'HEAD');
  git(t.repo, 'checkout', '-q', 'main');
  git(t.repo, 'branch', '-q', '-D', 'job/ale-1-job-number-1');
  await t.run('--once');
  assert.equal(git(t.dirOf(1), 'rev-parse', 'HEAD'), pushed);
  assert.deepEqual(
    tools.npm().map((l) => path.basename(l)),
    ['pstack-pi', 'job-ale-1-job-number-1'],
    "the seed installs main's lockfile, the copy its branch's",
  );
});

test('two repos with the same folder name get their own seeds, and a seed whose origin changed is made again', async () => {
  const t = setup([issue(1), issue(2, { labels: ['other'] })]);
  // A second repo, also named "repo", with its own origin and content.
  const other = path.join(t.root, 'other');
  mkdirSync(other);
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', path.join(other, 'origin.git')]);
  execFileSync('git', ['clone', '-q', path.join(other, 'origin.git'), path.join(other, 'repo')], { stdio: 'ignore' });
  writeFileSync(path.join(other, 'repo', 'work.txt'), 'other\n');
  git(path.join(other, 'repo'), 'add', '-A');
  git(path.join(other, 'repo'), '-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-q', '-m', 'other');
  git(path.join(other, 'repo'), 'push', '-q', 'origin', 'main');
  t.config.repos.other = { path: path.join(other, 'repo'), base: 'main' };
  await t.run('--once');
  for (const [n, repo] of [
    [1, t.repo],
    [2, path.join(other, 'repo')],
  ] as const) {
    assert.equal(
      git(t.dirOf(n), 'remote', 'get-url', 'origin'),
      git(repo, 'remote', 'get-url', 'origin'),
      `ALE-${n} pushes to its own repo`,
    );
    assert.equal(
      readFileSync(path.join(t.dirOf(n), 'work.txt'), 'utf8'),
      readFileSync(path.join(repo, 'work.txt'), 'utf8'),
    );
  }
  // The config now points the label at the other repo: its old seed is not reused.
  t.config.repos['pstack-pi'] = { path: path.join(other, 'repo'), base: 'main' };
  t.addIssue(issue(3));
  await t.run('--once');
  assert.equal(readFileSync(path.join(t.dirOf(3), 'work.txt'), 'utf8'), 'other\n');
});

test('when the copy fails, the ticket gets a linked worktree and the lead hears why and how to turn copies off', async (c) => {
  const t = setup([issue(1)]);
  const tools = fakeTools(t.root);
  c.after(tools.restore);
  writeFileSync(path.join(t.root, 'cp.fail'), '');
  await t.run('--once');
  const dir = t.dirOf(1);
  assert.notEqual(git(dir, 'rev-parse', '--git-common-dir'), '.git', 'a linked worktree of the repo');
  assert.equal(git(dir, 'branch', '--show-current'), 'job/ale-1-job-number-1');
  const [lead] = t.leads() as [Lead];
  assert.match(lead.input, /could not make your checkout a copy-on-write copy, so it is a linked worktree/);
  assert.match(lead.input, /clonefile failed: Operation not supported/);
  assert.ok(lead.input.includes(`write its link into ${path.join(t.config.worktreeRoot, 'copy-on-write-off')}`));
});

test("a seed copy is not raced by git maintenance that the seed's fetch started", async (c) => {
  const t = setup([issue(1)]);
  const tools = fakeTools(t.root);
  c.after(tools.restore);
  // `cp -c` lists the tree, then copies it: a lock file listed and then removed fails the copy (ALE-901). This cp fails
  // whenever a lock file sits in the source's .git, the window in which that can happen.
  writeFileSync(
    path.join(t.root, 'bin', 'cp'),
    `#!/bin/sh\nsrc="$3"; lock=$(find "$src/.git" -name '*.lock' 2>/dev/null | head -1)\nif [ -n "$lock" ]; then echo "cp: $lock: No such file or directory" >&2; exit 1; fi\nexec /bin/cp "$@"\n`,
    { mode: 0o755 },
  );
  // Auto maintenance runs gc once the seed has two packs, and holds maintenance.lock for 2 s in gc's pre-auto-gc hook.
  const hooks = path.join(t.root, 'hooks');
  mkdirSync(hooks);
  writeFileSync(path.join(hooks, 'pre-auto-gc'), '#!/bin/sh\nsleep 2\nexit 1\n', { mode: 0o755 });
  const env = {
    GIT_CONFIG_COUNT: '3',
    GIT_CONFIG_KEY_0: 'core.hooksPath',
    GIT_CONFIG_VALUE_0: hooks,
    GIT_CONFIG_KEY_1: 'gc.autoPackLimit',
    GIT_CONFIG_VALUE_1: '1',
    GIT_CONFIG_KEY_2: 'fetch.unpackLimit',
    GIT_CONFIG_VALUE_2: '1',
  };
  Object.assign(process.env, env);
  c.after(() => {
    for (const key of Object.keys(env)) delete process.env[key];
  });
  // The repo, which the seed clones, holds one pack; origin is a commit ahead, so the seed's fetch adds a second.
  git(t.repo, 'repack', '-q', '-a', '-d');
  const ahead = path.join(t.root, 'ahead');
  execFileSync('git', ['clone', '-q', path.join(t.root, 'origin.git'), ahead], { stdio: 'ignore' });
  writeFileSync(path.join(ahead, 'ahead.txt'), 'ahead\n');
  git(ahead, 'add', '-A');
  git(ahead, '-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-q', '-m', 'ahead');
  git(ahead, 'push', '-q', 'origin', 'main');
  await t.run('--once');
  const dir = t.dirOf(1);
  assert.equal(git(dir, 'rev-parse', '--git-common-dir'), '.git', 'a copy with its own .git, not a linked worktree');
  assert.equal(git(dir, 'rev-parse', 'HEAD'), git(ahead, 'rev-parse', 'HEAD'));
  assert.ok(!t.leads()[0]!.input.includes('copy-on-write'), 'the lead hears of no fallback');
});

test('copy-on-write-off keeps copies off until every ticket it names is Done or Canceled, then the next start deletes it and makes a copy', async (c) => {
  // The file names the tickets that turned copies off. Neither is delegated to the runner, so only their state counts.
  const [why8, why9] = [
    issue(8, { state: 'Done', delegate: null }),
    issue(9, { state: 'In Progress', delegate: null }),
  ];
  const t = setup([issue(1), why8, why9], { maxLeads: 3 });
  const tools = fakeTools(t.root);
  c.after(tools.restore);
  writeFileSync(path.join(t.repo, 'package-lock.json'), '{"v":1}\n');
  writeFileSync(path.join(t.repo, '.gitignore'), 'node_modules/\n');
  git(t.repo, 'add', '-A');
  git(t.repo, '-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-q', '-m', 'lockfile');
  git(t.repo, 'push', '-q', 'origin', 'main');
  const off = path.join(t.config.worktreeRoot, 'copy-on-write-off');
  mkdirSync(t.config.worktreeRoot, { recursive: true });
  writeFileSync(off, 'ALE-8 https://linear.app/x/issue/ALE-8\nhttps://linear.app/x/issue/ALE-9/copies-break\n');
  const isCopy = (n: number) => git(t.dirOf(n), 'rev-parse', '--git-common-dir') === '.git';
  await t.run('--once');
  assert.ok(!isCopy(1), 'ALE-9 is open, so ALE-1 gets a linked worktree');
  assert.ok(existsSync(off));
  assert.ok(!existsSync(path.join(t.config.worktreeRoot, '.seeds')), 'and no seed');
  assert.ok(!t.leads()[0]!.input.includes('copy-on-write'), 'the lead hears of no fallback');
  why9.state = 'Canceled';
  t.addIssue(issue(2));
  await t.run('--once');
  assert.ok(!existsSync(off), 'both tickets are closed, so the start deleted the file');
  assert.ok(isCopy(2), 'and ALE-2 is a copy with its own .git');
  assert.ok(existsSync(path.join(t.dirOf(2), 'node_modules', 'installed')), "with the seed's dependencies");
  // A file that names no ticket keeps copies off: nothing says when its reason is gone.
  writeFileSync(off, 'copies break on this Mac\n');
  t.addIssue(issue(3));
  await t.run('--once');
  assert.ok(!isCopy(3));
  assert.ok(existsSync(off));
});

test('copiesOff keeps a reason a lead writes while Linear answers about the old one', async () => {
  const worktreeRoot = mkdtempSync(path.join(os.tmpdir(), 'copies-off-'));
  const off = path.join(worktreeRoot, 'copy-on-write-off');
  writeFileSync(off, 'https://linear.app/x/issue/ALE-8\n');
  // ALE-8 is Done, and while Linear answers that, a lead writes in its own open ALE-9.
  const closed = (key: string) => {
    if (key === 'ALE-8') writeFileSync(off, 'https://linear.app/x/issue/ALE-9\n');
    return Promise.resolve(key === 'ALE-8');
  };
  assert.equal(await copiesOff({ worktreeRoot }, closed), true, 'copies stay off');
  assert.equal(readFileSync(off, 'utf8'), 'https://linear.app/x/issue/ALE-9\n', 'the new reason stays');
  assert.deepEqual(readdirSync(worktreeRoot), ['copy-on-write-off'], 'and nothing else is left behind');
});

test('a repo with its own worktreeRoot gets its ticket worktrees there and finds them again; state, running.json and other repos stay under the top-level root', async () => {
  const mine = issue(1);
  const theirs = issue(2, { labels: ['work'] });
  const t = setup([mine, theirs], { maxLeads: 3 });
  const own = path.join(t.root, 'work-repos');
  t.config.repos.work = { path: t.repo, base: 'main', worktreeRoot: own };
  await t.run('--once');
  const dir = path.join(own, 'job-ale-2-job-number-2');
  const cwd = (n: string) =>
    t
      .leads()
      .filter((l) => l.input.startsWith(`Issue ${n}:`))
      .map((l) => l.cwd);
  assert.deepEqual(cwd('ALE-2'), [realpathSync(dir)]);
  assert.equal(git(dir, 'branch', '--show-current'), 'job/ale-2-job-number-2');
  assert.ok(!existsSync(t.dirOf(2)), 'nothing for ALE-2 under the top-level root');
  assert.deepEqual(
    cwd('ALE-1'),
    [realpathSync(t.dirOf(1))],
    'a repo with no worktreeRoot of its own keeps the top-level one',
  );
  assert.equal(
    readStateOf(t.config, 2).dir,
    dir,
    "the state file stays under the top-level root and names the repo's folder",
  );
  assert.deepEqual(
    readdirSync(own),
    ['.seeds', 'job-ale-2-job-number-2'],
    'the seed it copies from sits beside it, on the same disk',
  );
  // A renamed ticket keeps its folder: the runner looks for it under the repo's root.
  theirs.title = 'Renamed';
  theirs.comments.push({ id: 'h1', body: 'Go on.', createdAt: later(), user: { name: ALEX } });
  t.setLive('ALE-2');
  t.tag('ALE-2');
  writeFileSync(path.join(t.root, 'paths.json'), JSON.stringify({ 'ALE-2': dir }));
  await t.run('--once');
  const running = JSON.parse(readFileSync(path.join(t.config.worktreeRoot, 'running.json'), 'utf8')) as {
    key: string;
    worktree: string;
  }[];
  assert.deepEqual(
    running.map((r) => [r.key, r.worktree]),
    [['ALE-2', dir]],
    'running.json stays under the top-level root and lists the live lead in its own folder',
  );
  t.setLive();
  await t.run('--once');
  assert.deepEqual(cwd('ALE-2'), [realpathSync(dir), realpathSync(dir)]);
  assert.deepEqual(readdirSync(own), ['.seeds', 'job-ale-2-job-number-2']);
});

test('a merge: false repo tells its lead that Alex merges and sets JOB_RUNNER_NO_MERGE for it and its tmux session; any other repo clears it', async () => {
  const t = setup([issue(1), issue(2, { labels: ['work'] })], { maxLeads: 3 });
  t.config.repos.work = { path: t.repo, base: 'main', merge: false };
  // A stray value in the runner's own environment must not reach a lead that merges.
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
  // heavy-slot needs the macOS lockf, so on Linux CI the test stops at the mirror.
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
  put(path.join(runner, 'session-id'), 'abc');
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
    put(path.join(root, '.state', 'ALE-1.json'), bad);
    assert.throws(() => readState(config, w), /ALE-1\.json is corrupt/, `${JSON.stringify(bad)} is corrupt`);
  }
  put(path.join(root, '.state', 'ALE-1.json'), '{"seen":"2026-01-02T00:00:00Z","stall":{"nudgedAt":5}}');
  assert.deepEqual(readState(config, w), { seen: '2026-01-02T00:00:00Z', stall: { nudgedAt: 5 } });
  put(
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
  // The copy waits for the test, as a slow checkout does, so Alex comments after the runner read Linear and before the lead starts.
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
    while (!existsSync(copying)) await new Promise((r) => setTimeout(r, 5));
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
    writeFileSync(path.join(t.root, 'pi'), `#!/bin/sh\ntmux -L ${socket} new-window "env > ${out}"\nsleep 30\n`, {
      mode: 0o755,
    });
    try {
      await t.run('--once');
      for (let i = 0; i < 100 && !existsSync(out); i++) await new Promise((r) => setTimeout(r, 100));
      await new Promise((r) => setTimeout(r, 200));
      const env = readFileSync(out, 'utf8').split('\n');
      for (const line of ['LINEAR_TOKEN=test-token', 'GH_TOKEN=GH-SECRET', 'PI_AUTH_PROFILE=kept'])
        assert.ok(env.includes(line), line);
      assert.deepEqual(
        env.filter((l) => /^(PI_SUBAGENT_NAME|PI_X2_TOKEN|PSTACK_9|CMUX_SURFACE_ID)=/.test(l)),
        [],
      );
    } finally {
      try {
        execFileSync('tmux', ['-L', socket, 'kill-server'], { stdio: 'ignore' });
      } catch {
        /* already gone */
      }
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

test('put replaces a file whole and leaves no temp file', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'job-runner-put-'));
  put(path.join(dir, 'a.json'), 'one');
  put(path.join(dir, 'a.json'), 'two');
  assert.equal(readFileSync(path.join(dir, 'a.json'), 'utf8'), 'two');
  assert.deepEqual(readdirSync(dir), ['a.json']);
});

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
    assert.equal(await srv.post({ type: 'Issue', data: { id: 'id-1' } }, { at: Date.now() - 61_000 }), 401);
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

test('a client that sends part of a body and drops the socket does not stop the webhook', async () => {
  const t = setup([issue(1, { delegate: null })]);
  const srv = await t.serve();
  try {
    const { connect } = await import('node:net');
    for (let i = 0; i < 3; i++) {
      const socket = connect(srv.port, '127.0.0.1');
      await new Promise((r) => socket.once('connect', r));
      socket.write('POST /linear HTTP/1.1\r\nHost: x\r\nContent-Length: 1000\r\n\r\n{"type":');
      await new Promise((r) => setTimeout(r, 20));
      socket.destroy();
    }
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(await srv.post({ type: 'Issue', data: { id: 'id-1' } }), 200);
  } finally {
    await srv.close();
  }
});

/** Writes the lead's session log with `texts` as user messages, as Pi does once it hands a typed message over. */
function leadLog(agent: string, dir: string, texts: string[]) {
  const id = readFileSync(path.join(dir, '.runner', 'session-id'), 'utf8').trim();
  const folder = path.join(agent, 'sessions', `--${realpathSync(dir).replace(/^\//, '').replace(/[/:]/g, '-')}--`);
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    path.join(folder, `2026-01-01T00-00-00-000Z_${id}.jsonl`),
    texts
      .map((text) => JSON.stringify({ type: 'message', message: { role: 'user', content: [{ type: 'text', text }] } }))
      .join('\n') + '\n',
  );
}

/** A live lead with a fake pane, a session log folder, and a sub-issue Alex can comment on. */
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
  put(path.join(t.dirOf(1), '.runner', 'takeover'), '');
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

test('deploy moves a detached runner checkout to origin/main, says whether the runner code changed, and leaves a branch alone', async () => {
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

  // Edits that do not touch the merged files: git alone would carry them forward onto the new commit.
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
