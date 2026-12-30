import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mock } from 'node:test';
import { format } from 'node:util';
import { createHmac } from 'node:crypto';
import { main, readState, serve } from '../runner/runner.ts';
import type { Config } from '../runner/config.ts';
import { ticket as ticketCommand } from '../runner/ticket.ts';

export type FakeComment = {
  id: string;
  body: string;
  url?: string;
  createdAt: string;
  user: { name: string } | null;
  botActor?: { name: string } | null;
  parentId?: string | undefined;
  reactions?: { emoji: string; user: { name: string } }[];
};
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
export type FakeIssue = {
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
  priority: number;
  inverse?: { type: string; from: string }[];
  prs?: { url: string; kind: string }[];
};
export type Lead = {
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

export const RUNNER = 'runner test';
const TYPES: Record<string, string> = {
  Todo: 'unstarted',
  'In Progress': 'started',
  'In Review': 'started',
  Done: 'completed',
  Canceled: 'canceled',
  Backlog: 'backlog',
};
process.env.TMPDIR = mkdtempSync(path.join(os.tmpdir(), 'job-runner-tests-'));

export const ALEX = 'Alex Example';
const ALEX_HANDLE = 'alex';
const isAsk = (body: string) => body.startsWith('**Needs Alex:**') || body.startsWith('**Needs @');
export const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
export const lines = (file: string) =>
  existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean) : [];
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
export const clock = {
  ms: Date.parse('2026-06-01T12:00:00'),
  set(ms: number) {
    this.ms = ms;
    mock.timers.setTime(ms);
    return ms;
  },
  pass(ms: number) {
    return this.set(this.ms + ms);
  },
};
mock.timers.enable({ apis: ['Date'], now: clock.ms });
export const later = () => new Date(clock.pass(1)).toISOString();
export function sessionLog(
  agent: string,
  cwd: string,
  name: string,
  minutesAgo: number,
  last: Record<string, unknown>,
) {
  const folder = path.join(agent, 'sessions', `--${cwd.replace(/^\//, '').replace(/[/:]/g, '-')}--`);
  mkdirSync(folder, { recursive: true });
  const file = path.join(folder, `${name}.jsonl`);
  writeFileSync(file, `{"type":"session","id":"${name}"}\n${JSON.stringify({ type: 'message', message: last })}\n`);
  const at = new Date(clock.ms - minutesAgo * 60000);
  utimesSync(file, at, at);
}
export const stateOf = (config: Config, n: number) => path.join(config.worktreeRoot, '.state', `ALE-${n}.json`);
export const readStateOf = (config: Config, n: number) => JSON.parse(readFileSync(stateOf(config, n), 'utf8')) as State;
export const IDLE = {
  role: 'assistant',
  stopReason: 'stop',
  content: [{ type: 'text', text: 'Waiting on the reviewer.' }],
};
export const TOOL_CALL = { role: 'assistant', stopReason: 'toolUse', content: [] };

export function issue(n: number, fields: Partial<FakeIssue> = {}): FakeIssue {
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

export function setup(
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
const createdFile = ${JSON.stringify(file('created.json'))};
const paths = fs.existsSync(pathsFile) ? JSON.parse(fs.readFileSync(pathsFile, 'utf8')) : {};
const live = fs.existsSync(liveFile) ? JSON.parse(fs.readFileSync(liveFile, 'utf8')) : [];
const target = args[args.indexOf('-t') + 1]?.replace(/^=|:$/g, '');
if (args[0] === 'new-session') { fs.writeFileSync(pathsFile, JSON.stringify({ ...paths, [args[args.indexOf('-s') + 1]]: args[args.indexOf('-c') + 1] })); if (fs.existsSync(liveFile.replace(/live.json$/, 'live-on-start'))) fs.writeFileSync(liveFile, JSON.stringify([...live, args[args.indexOf('-s') + 1]])); try { execFileSync('sh', ['-c', args.at(-1)], { cwd: args[args.indexOf('-c') + 1], stdio: 'ignore' }); } catch {} }
else if (args[0] === 'has-session') process.exit(live.includes(target) ? 0 : 1);
else if (args[0] === 'kill-session') { if (!live.includes(target)) process.exit(1); fs.writeFileSync(liveFile, JSON.stringify(live.filter((k) => k !== target))); }
else if (args[0] === 'set-option') { if (!/^=.+:$/.test(args[args.indexOf('-t') + 1] ?? '') || fs.existsSync(tagsFile + '.fail')) { console.error('no such session'); process.exit(1); } const tags = fs.existsSync(tagsFile) ? JSON.parse(fs.readFileSync(tagsFile, 'utf8')) : {}; fs.writeFileSync(tagsFile, JSON.stringify({ ...tags, [target]: args.at(-1) })); }
else if (args[0] === 'list-panes') { const tags = fs.existsSync(tagsFile) ? JSON.parse(fs.readFileSync(tagsFile, 'utf8')) : {}; const panes = fs.existsSync(panesFile) ? JSON.parse(fs.readFileSync(panesFile, 'utf8')) : []; const fields = { session_name: ([k]) => k, '@job-runner': ([k]) => tags[k] ?? '', session_path: ([k]) => paths[k] ?? ${JSON.stringify(file('worktrees'))} + '/job-' + k.toLowerCase() + '-job-number-' + k.slice(4), pane_current_path: ([, p]) => p }; console.log(panes.map((pane) => args[args.indexOf('-F') + 1].replace(/#\\{([^}]+)\\}/g, (_, name) => fields[name](pane))).join('\\n')); }
else if (args[0] === 'list-sessions') { const tags = fs.existsSync(tagsFile) ? JSON.parse(fs.readFileSync(tagsFile, 'utf8')) : {}; const created = fs.existsSync(createdFile) ? JSON.parse(fs.readFileSync(createdFile, 'utf8')) : {}; const fields = { session_name: (k) => k, session_created: (k) => created[k] ?? 0, '@job-runner': (k) => tags[k] ?? '', session_path: (k) => paths[k] ?? ${JSON.stringify(file('worktrees'))} + '/job-' + k.toLowerCase() + '-job-number-' + k.slice(4) }; console.log(live.map((k) => args[args.indexOf('-F') + 1].replace(/#\\{([^}]+)\\}/g, (_, name) => fields[name](k)).replace(/[\\x00-\\x1f]/g, '_')).join('\\n')); }
`,
    { mode: 0o755 },
  );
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
  const pings: string[] = [];
  const pingCheck: { status: number; fail?: 'refused' | 'hang' } = { status: 200 };
  let nextId = 0;
  const deletedMidPoll = new Set<string>();
  const missingStates = new Set<string>();
  const ops: string[] = [];
  const faults: string[] = [];
  const onLinearCall: ((op: string, variables: GraphQL['variables']) => void | Promise<void>)[] = [];
  writeFileSync(file('token'), 'test-token\n');
  const newestFirst25PerPage = (all: (FakeComment | FakeChange)[], after?: string) => {
    const newest = [...all]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((x) => ('body' in x ? wireComment(x) : { ...CHANGE, ...x }));
    const from = Number(after ?? 0);
    return {
      nodes: newest.slice(from, from + 25),
      pageInfo: { hasNextPage: from + 25 < newest.length, endCursor: String(from + 25) },
    };
  };
  const newestBy = (x: FakeIssue, keep: (c: FakeComment) => boolean) => ({
    nodes: x.comments
      .filter(keep)
      .map((c) => ({ createdAt: c.createdAt }))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, 1),
  });
  const stateSpans = (x: FakeIssue) => {
    const moves = x.history.filter((h) => h.toState).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return moves.map((h, i) => ({
      endedAt: moves[i + 1]?.createdAt ?? null,
      state: { type: TYPES[h.toState!.name] },
    }));
  };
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
  const neverAnswers = (signal?: AbortSignal | null) =>
    new Promise<Response>((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason as Error)));
  const fakeFetch = (async (url: string | URL, init?: Omit<RequestInit, 'body'> & { body?: string }) => {
    if (String(url) !== 'https://api.linear.app/graphql') {
      pings.push(String(url));
      if (pingCheck.fail === 'refused')
        throw new TypeError(`fetch failed ${String(url)}`, {
          cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
        });
      if (pingCheck.fail === 'hang') return neverAnswers(init?.signal);
      return new Response('OK', { status: pingCheck.status });
    }
    assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer test-token');
    const { query, variables: v } = JSON.parse(String(init?.body)) as GraphQL;
    const op = /^(?:query|mutation) (\w+)/.exec(query)?.[1] ?? '';
    ops.push(op);
    for (const see of onLinearCall) await see(op, v);
    if (faults.includes(op)) {
      faults.splice(faults.indexOf(op), 1);
      throw new Error(`injected ${op} failure`);
    }
    if (faults.includes('NoAnswer')) {
      faults.splice(faults.indexOf('NoAnswer'), 1);
      return neverAnswers(init?.signal);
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
        (i) =>
          (!v.id || i.id === v.id) &&
          i.team === v.team &&
          ['unstarted', 'started'].includes(TYPES[i.state]!) &&
          i.delegate === v.user,
      );
      const from = Number(v.after ?? 0);
      const page = open.slice(from, from + 100);
      return data({
        issues: {
          nodes: page.map((i) => ({
            ...listed(i),
            state: { type: TYPES[i.state] },
            stateHistory: { nodes: stateSpans(i).slice(-Number(/stateHistory\(last: (\d+)\)/.exec(query)?.[1] ?? 0)) },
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
      return data({ issue: { [conn]: newestFirst25PerPage(find(v.id)[conn], v.after) } });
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
      const found = issues.filter((x) => v.ids.includes(x.id) && !deletedMidPoll.has(x.id));
      const wire = (x: FakeIssue) => ({
        id: x.id,
        identifier: x.identifier,
        comments: newestFirst25PerPage(x.comments),
        history: newestFirst25PerPage(x.history),
      });
      return data({ issues: { nodes: found.map(wire) } });
    }
    if (op === 'State')
      return data({ workflowStates: { nodes: missingStates.has(v.name) ? [] : [{ id: `state-${v.name}` }] } });
    if (op === 'User')
      return data({ users: { nodes: v.name === ALEX ? [{ id: 'user-alex', displayName: ALEX_HANDLE }] : [] } });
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
        createdAt: later(),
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
          createdAt: later(),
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
          createdAt: later(),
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
        createdAt: later(),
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
      const i = find(v.issueId);
      if (i.prs?.some((p) => p.url === v.url))
        return Response.json({ errors: [{ message: 'Duplicate attachment for duplicate url' }] });
      i.prs = [...(i.prs ?? []), { url: v.url, kind: v.kind }];
      return data({ attachmentLinkGitHubPR: { success: true } });
    }
    if (op === 'Description') return data({ issue: { description: find(v.id).description } });
    if (op === 'TreeComments') {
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
      if (v.input.parentId && !find(v.input.issueId).comments.some((c) => c.id === v.input.parentId))
        return Response.json({ errors: [{ message: 'parentId must be a UUID' }] });
      find(v.input.issueId).comments.push({
        id: `comment-${++nextId}`,
        body: v.input.body,
        createdAt: later(),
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
  const printed = { logs: [] as string[], errors: [] as string[], expectErrors: false };
  return {
    config,
    ops,
    faults,
    onLinearCall,
    root,
    repo,
    dirOf,
    deletedMidPoll,
    missingStates,
    printed,
    pings,
    pingCheck,
    errorLines: () => [...new Set(printed.errors.map((e) => e.split('\n')[0]))],
    run: async (...argv: string[]) => {
      clock.pass(1);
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
        clock.pass(1);
        const body = JSON.stringify({ webhookTimestamp: o.at ?? clock.ms, ...payload });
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
        audit: () => {
          clock.pass(1);
          return runner.audit();
        },
        heartbeat: () => {
          clock.pass(1);
          return runner.heartbeat();
        },
        close: async () => {
          await runner.close();
          Object.assign(console, { log, error });
          if (!printed.expectErrors) assert.deepEqual(printed.errors, [], 'the runner printed an unexpected error');
        },
      };
    },
    ticket: (where: string | { cwd: string; session: string }, ...argv: string[]) =>
      ticketCommand(argv, {
        ...(typeof where === 'string' ? { cwd: where } : where),
        config,
        fetchFn: fakeFetch,
        stdin: () => 'From standard input.\n',
      }),
    leads: () => lines(file('pi.log')).map((line) => JSON.parse(line) as Lead),
    tmux: () => lines(file('tmux.log')).map((line) => JSON.parse(line) as string[]),
    asks: (id = 'id-1') => issues.find((i) => i.id === id)!.comments.filter((c) => isAsk(c.body)),
    addIssue: (x: FakeIssue) => {
      issues.push(x);
    },
    issue: (key: string) => issues.find((i) => i.identifier === key),
    setLive: (...keys: string[]) => writeFileSync(file('live.json'), JSON.stringify(keys)),
    startedAt: (seconds: Record<string, number>) => writeFileSync(file('created.json'), JSON.stringify(seconds)),
    panes: (...panes: [string, string][]) => writeFileSync(file('panes.json'), JSON.stringify(panes)),
    tag: (...keys: string[]) =>
      writeFileSync(file('tags.json'), JSON.stringify(Object.fromEntries(keys.map((k) => [k, k])))),
    setSwapMBPerRead: (...mb: number[]) => writeFileSync(file('swapmb'), `${mb.join('\n')}\n`),
    slowDown: (why: string | null) =>
      why === null ? rmSync(file('backpressure'), { force: true }) : writeFileSync(file('backpressure'), why),
  };
}

export function leadLog(agent: string, dir: string, texts: string[]) {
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
