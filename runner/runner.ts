import { spawn } from 'node:child_process';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  appendFileSync,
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
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { copiesOff, copyCheckout, copyOff, refreshSeed } from './checkout.ts';
import { checkouts, processes, reap, scratch } from './reap.ts';
import { createDueRoutines, parseSchedule, ROUTINE_MARK, startHold, type Routine } from './routines.ts';
import { agentDir, lastMessage, reviewers, sessionFolder } from './sessions.ts';

/**
 * A repo a ticket's label names. `worktreeRoot` puts its ticket worktrees in their own folder, since git and Pi may pick
 * an account by folder; state and `running.json` stay under the top-level one. With `merge: false`, Alex merges its PRs.
 */
export type Repo = { path: string; base: string; worktreeRoot?: string; merge?: boolean };
export type Config = {
  linearTokenCommand: string;
  /** Optional. Prints a GitHub token; the lead and its subagents get it as GH_TOKEN. */
  ghTokenCommand?: string;
  team: string;
  runnerUser: string;
  /** Alex's Linear name. An ask mentions him, and only his comment answers it. */
  askAssignee: string;
  repos: Record<string, Repo>;
  models: { lead: string; review: string };
  thinking: string;
  pollSeconds: number;
  /** Optional. Prints the Linear webhook signing secret. Without it the runner polls Linear every `pollSeconds`. */
  webhookSecretCommand?: string;
  /** The local port the webhook listens on, at `/linear`. Default 8787. */
  webhookPort: number;
  maxLeads: number;
  maxSwapInsPerMinute: number;
  vmLocalFallbackSlots?: number;
  stallMinutes: number;
  toolQuietMinutes: number;
  host: string;
  worktreeRoot: string;
  routines?: Routine[];
  /** Optional. A healthchecks.io ping URL. Each pass that succeeds fetches it, so the check emails when the runner stops working. */
  pingUrl?: string;
};
type Comment = {
  id: string;
  body: string;
  url?: string;
  createdAt: string;
  parentId?: string | null;
  user: { name: string } | null;
  botActor?: { name: string } | null;
  reactions?: { emoji: string; user: { name: string } | null }[];
};
/** One entry of an issue's history. A `botActor` marks an integration; `attachment` is the link it added. */
type Change = {
  createdAt: string;
  actor: { name: string } | null;
  botActor: { name: string } | null;
  attachment: { sourceType: string } | null;
  toState: { name: string } | null;
  toDelegate: { name: string } | null;
  fromDelegate: { name: string } | null;
  toAssignee: { name: string } | null;
  fromAssignee: { name: string } | null;
  addedLabelIds: string[] | null;
  removedLabelIds: string[] | null;
  toTitle: string | null;
  updatedDescription: boolean | null;
};
type Newest = { updatedAt: string; comments: { nodes: { createdAt: string }[] } };
/** An open ticket from the list query, with its sub-issues and, for each, the last change and newest comment. */
type Issue = Newest & {
  assignee: { name: string } | null;
  asked: { nodes: { createdAt: string }[] };
  answered: { nodes: { createdAt: string }[] };
  id: string;
  identifier: string;
  title: string;
  description: string | null;
  url: string;
  createdAt: string;
  priority: number;
  state: { type: string };
  labels: { nodes: { name: string }[] };
  children: { nodes: (Child & Newest)[]; pageInfo: { hasNextPage: boolean } };
  /** Its relations from other issues. One of type `blocks` names an issue this ticket is blocked by. */
  inverseRelations: { nodes: { type: string; issue: Blocker }[]; pageInfo: { hasNextPage: boolean } };
};
/** An issue a ticket is blocked by. `state.type` is `completed` for Done and `canceled` for Canceled. A ticket's `blockers` is null when it has more relations than the list query reads. */
type Blocker = { id: string; identifier: string; url: string; state: { type: string } };
type Page<T> = { nodes: T[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } };
/** A sub-issue of a ticket. */
type Child = { id: string; identifier: string; title: string; url: string; createdAt: string };
/**
 * Something someone other than the runner did on the ticket or a sub-issue. `comment` is set for a comment, so an ack
 * can react to it or reply in its thread; `reacted` says the runner already put its 👀 on it.
 */
export type Event = {
  at: string;
  what: string;
  issue?: string;
  comment?: { id: string; issueId: string; thread: string; reacted: boolean; url?: string };
};
/**
 * What Linear says about a ticket this poll. `state` is the state type: `unstarted` for Todo, `started` for In Progress or In Review. `priority` is 1 for Urgent down to 4 for Low, and 0 for none.
 * `asking` says an ask is open: the newest comment opening with `**Needs @<Alex's handle>:**`, or `**Needs Alex:**` before [ALE-769](https://linear.app/aaalexliu/issue/ALE-769), has no comment by Alex after it. `events` and `mine`, the runner's comments, cover the ticket and its sub-issues back to the lead's last start.
 */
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
/** A ticket as the runner sees it this poll. With no repo label, `repo` and `branch` are empty and `dir` is a folder with no repo. */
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
/**
 * `quiet` holds, per ticket, the newest touch the runner read with no events, so it reads that ticket again only once something changes,
 * and the runner's comments from that read: the ack still needs them to see it already replied.
 * With a webhook, `webhook` is set: `handled` holds the events a pass has acted on,
 * so the backup poll can name one no webhook delivered, and `since` is when the runner started listening.
 * `reacted` holds comments the runner put its 👀 on this run, before Linear shows the reaction.
 */
type Ctx = {
  config: Config;
  linear: ReturnType<typeof linearClient>;
  quiet: Map<string, { mark: string; mine: Comment[] }>;
  reacted: Set<string>;
  webhook: boolean;
  since: string;
  handled: Set<string>;
  /** Per issue id, when its last webhook arrived: an event on it no later than that was delivered, even if a live lead meant no pass acted on it. */
  delivered: Map<string, string>;
  /** Per message typed into a live lead, when the runner last typed it, so it retypes at most once a minute. */
  typed: Map<string, number>;
};
/**
 * The runner's move for an idle ticket. It mirrors `model/Ticket.tla`: wait, start the lead, or ask Alex. `hold` is a
 * start that waits on blockers or a `Start at:` line, and an ask with `why` is about a canceled blocker; the model leaves both out.
 */
type Move =
  | { kind: 'wait' }
  | { kind: 'start'; events: Event[] }
  | { kind: 'hold'; events: Event[]; reason: string }
  | { kind: 'ask'; why?: string };

/** Linear's canonical name for 👀. A reaction on a person's comment is the runner's ack that it saw it. */
const EYES = 'eyes';
const RUNNER = fileURLToPath(new URL('./', import.meta.url));
const PROMPTS = fileURLToPath(new URL('./prompts/', import.meta.url));
const SUBAGENT_DONE = fileURLToPath(
  new URL('../extensions/interactive-subagents/pi-extension/subagents/subagent-done.ts', import.meta.url),
);
const NEWEST = 'updatedAt comments(first: 1) { nodes { createdAt } }';
const ASK_LEAD = /^\*\*Needs (Alex|@[^\s*]+):\*\*\s*/;
const ISSUE_FIELDS = `assignee { name } asked: comments(first: 1, filter: { or: [{ body: { startsWith: "**Needs Alex:**" } }, { body: { startsWith: "**Needs @" } }], user: { name: { eq: $user } } }) { nodes { createdAt } } answered: comments(first: 1, filter: { user: { name: { eq: $alex } } }) { nodes { createdAt } } id identifier title description url createdAt priority state { type } labels { nodes { name } } ${NEWEST} children(first: 100) { nodes { id identifier title url createdAt ${NEWEST} } pageInfo { hasNextPage } } inverseRelations(first: 50) { nodes { type issue { id identifier url state { type } } } pageInfo { hasNextPage } }`;
/** Variables a lead keeps from the runner's environment. Every other `PI_*` and `PSTACK_*` belongs to another session. */
const KEEP_ENV = ['PI_AUTH_PROFILE', 'PI_CODING_AGENT_DIR', 'JOB_RUNNER_CONFIG'];
/** The runner's config file. The lead's `ticket` command reads it too. */
/** Each repo label with its repo's folder, `Bao (bao-browser)`: leads see folders, and labels often differ from them. */
export const repoLabels = (config: Config) =>
  Object.entries(config.repos)
    .map(([label, repo]) => `${label} (${path.basename(repo.path)})`)
    .join(', ');
export const configFile = () =>
  process.env.JOB_RUNNER_CONFIG ?? path.join(os.homedir(), '.config', 'job-runner', 'config.json');
const bin = (name: 'pi' | 'tmux' | 'sysctl') => process.env[`JOB_RUNNER_${name.toUpperCase()}`] ?? name;
/** Why the Mac is slowed down, the first line of the file `runner/slowdown.ts` keeps while it is, or null. */
const slowedDown = (f = process.env.JOB_RUNNER_BACKPRESSURE ?? '/tmp/runner-backpressure') =>
  existsSync(f) ? readFileSync(f, 'utf8').split('\n')[0]!.trim() || `${f} exists` : null;
/**
 * Quotes one shell word. Plain words stay bare and simple ones get double quotes, so the status commands stay
 * readable. A word that starts with `=` is always quoted: zsh expands `=word` to a command path.
 */
const sh = (value: string) =>
  /^[\w@%+:,./-][\w@%+=:,./-]*$/.test(value)
    ? value
    : /^[^"$`\\!]*$/.test(value)
      ? `"${value}"`
      : `'${value.replaceAll("'", `'\\''`)}'`;
/** tmux matches `-t ALE-1` to `ALE-10` by prefix when `ALE-1` is gone. `=` asks for the exact name. */
const session = (key: string) => `=${key}`;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The config fields the file may leave out, since `loadConfig` fills them in. */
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

function run(cmd: string, args: string[], cwd: string): Promise<{ code: number; out: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (chunk) => (out += chunk));
    child.stderr.on('data', (chunk) => (out += chunk));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code ?? 1, out }));
  });
}

const tail = (text: string, lines: number) => text.trimEnd().split('\n').slice(-lines).join('\n');

async function must(cmd: string, args: string[], cwd: string): Promise<string> {
  const { code, out } = await run(cmd, args, cwd);
  if (code !== 0) throw new Error(`${path.basename(cmd)} ${args[0]} exited ${code}:\n${tail(out, 20)}`);
  return out.trim();
}

/** Writes a file whole or not at all: temp file, flush, rename. */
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

/** The runner's Linear calls. The lead's `ticket` command makes its calls through this client too. */
export function linearClient(config: Config, fetchFn: typeof fetch) {
  let alex: { id: string; displayName: string } | undefined;
  /**
   * One GraphQL call. The runner and every lead share the app's hourly budgets of requests and complexity. On a
   * 429 the call waits as long as Linear's `Retry-After` says and tries again.
   */
  async function gql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    for (;;) {
      const token = await must('/bin/sh', ['-c', config.linearTokenCommand], process.cwd());
      const res = await fetchFn('https://api.linear.app/graphql', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ query, variables }),
      });
      const body = (await res.json()) as { data?: T; errors?: { extensions?: { code?: string } }[] };
      if (res.status === 429 || body.errors?.some((e) => e.extensions?.code === 'RATELIMITED')) {
        const wait = Number(res.headers.get('Retry-After')) || 60;
        console.log(`Linear rate limit hit; waiting ${wait} s`);
        await sleep(wait * 1000);
        continue;
      }
      if (!res.ok || body.errors || !body.data)
        throw new Error(`Linear ${res.status}: ${JSON.stringify(body.errors ?? body)}`);
      return body.data;
    }
  }
  const COMMENT = 'id body url createdAt parentId user { name } botActor { name } reactions { emoji user { name } }';
  const CHANGE =
    'createdAt actor { name } botActor { name } attachment { sourceType } toState { name } toDelegate { name } fromDelegate { name } toAssignee { name } fromAssignee { name } addedLabelIds removedLabelIds toTitle updatedDescription';
  const page = (conn: string, fields: string, after = '') =>
    `${conn}(first: 25${after}) { nodes { ${fields} } pageInfo { hasNextPage endCursor } }`;
  /**
   * The rest of one issue's comments or history back past `since`. Linear lists both newest first,
   * so the first page of a busy issue can stop short of the lead's last start.
   */
  async function back<T extends { createdAt: string }>(
    id: string,
    conn: string,
    fields: string,
    first: Page<T>,
    since: string,
  ) {
    const nodes = [...first.nodes];
    for (let info = first.pageInfo; info.hasNextPage && nodes.at(-1)!.createdAt > since;) {
      const { issue } = await gql<{ issue: Record<string, Page<T>> }>(
        `query More($id: String!, $after: String) { issue(id: $id) { ${page(conn, fields, ', after: $after')} } }`,
        { id, after: info.endCursor },
      );
      nodes.push(...issue[conn]!.nodes);
      info = issue[conn]!.pageInfo;
    }
    return nodes;
  }
  /** The events on one issue, by anyone but the runner and integrations. */
  const eventsOf = (key: string, id: string, comments: Comment[], history: Change[]): Event[] => {
    // Linear credits a change the GitHub link makes, such as In Review or assigning Alex when a PR links, to the PR author.
    // Its only mark is the link's own entry a moment before: a state or assignee change within 2 s after it is the link's.
    const links = history.filter((h) => h.botActor && h.attachment).map((h) => Date.parse(h.createdAt));
    const byIntegration = (h: Change) =>
      !!h.botActor ||
      (!!(h.toState || h.toAssignee) &&
        links.some((at) => Date.parse(h.createdAt) - at >= 0 && Date.parse(h.createdAt) - at < 2000));
    return [
      ...comments
        .filter((c) => c.user && !c.botActor && c.user.name !== config.runnerUser)
        .map((c) => ({
          at: c.createdAt,
          what: `${key}: ${c.user!.name} commented: ${c.body}`,
          issue: id,
          comment: {
            id: c.id,
            issueId: id,
            thread: c.parentId ?? c.id,
            url: c.url,
            reacted: !!c.reactions?.some((r) => r.emoji === EYES && r.user?.name === config.runnerUser),
          },
        })),
      ...history
        .filter((h) => h.actor && h.actor.name !== config.runnerUser && !byIntegration(h))
        .map((h) => ({ at: h.createdAt, what: `${key}: ${h.actor!.name} ${change(h)}`, issue: id })),
    ];
  };
  const user = async () => {
    alex ??= (
      await gql<{ users: { nodes: { id: string; displayName: string }[] } }>(
        'query User($name: String!) { users(filter: { name: { eq: $name } }) { nodes { id displayName } } }',
        { name: config.askAssignee },
      )
    ).users.nodes[0];
    if (!alex) throw new Error(`Linear has no user ${config.askAssignee}`);
    return alex;
  };
  const handle = async () => (await user()).displayName;
  const assign = async (id: string, assigneeId: string | null) => {
    const { issueUpdate } = await gql<{ issueUpdate: { success: boolean } }>(
      'mutation Update($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success } }',
      { id, input: { assigneeId } },
    );
    if (!issueUpdate.success) throw new Error(`Linear did not ${assigneeId ? 'assign' : 'unassign'} ${id}`);
  };
  const comment = async (issueId: string, body: string, parentId?: string) => {
    const { commentCreate } = await gql<{ commentCreate: { success: boolean } }>(
      'mutation Comment($input: CommentCreateInput!) { commentCreate(input: $input) { success } }',
      { input: { issueId, body, ...(parentId ? { parentId } : {}) } },
    );
    if (!commentCreate.success) throw new Error(`Linear did not post the comment on ${issueId}`);
  };
  return {
    gql,
    /**
     * Open tickets delegated to the runner: Todo (unstarted) and any started state, such as In Progress or the
     * In Review that Linear's GitHub link sets when a PR opens. Todo ones come first, then the oldest.
     */
    async issues(): Promise<Issue[]> {
      const nodes: Issue[] = [];
      for (let after: string | null = null; ;) {
        const page: { issues: { nodes: Issue[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } } } =
          await gql(
            `query Issues($team: String!, $user: String!, $alex: String!, $after: String) { issues(first: 100, after: $after, filter: { team: { key: { eq: $team } }, state: { type: { in: ["unstarted", "started"] } }, delegate: { name: { eq: $user } } }) { nodes { ${ISSUE_FIELDS} } pageInfo { hasNextPage endCursor } } }`,
            { team: config.team, user: config.runnerUser, alex: config.askAssignee, after },
          );
        const full = page.issues.nodes.find((i) => i.children.pageInfo.hasNextPage);
        if (full) throw new Error(`${full.identifier} has over 100 sub-issues; the runner reads at most 100`);
        nodes.push(...page.issues.nodes);
        if (!page.issues.pageInfo.hasNextPage) break;
        after = page.issues.pageInfo.endCursor;
        if (!after) throw new Error('Linear gave no cursor');
      }
      return nodes.sort((a, b) => b.state.type.localeCompare(a.state.type) || a.createdAt.localeCompare(b.createdAt));
    },
    /** Whether the ticket with this key, or the parent of this sub-issue, is Done or Canceled, and whether that parent, or else the ticket, is delegated to the runner. Throws when Linear has no such ticket. */
    async ticket(key: string): Promise<{ closed: boolean; delegated: boolean }> {
      const { issue } = await gql<{
        issue: {
          state: { type: string };
          delegate: { name: string } | null;
          parent: { state: { type: string }; delegate: { name: string } | null } | null;
        } | null;
      }>(
        'query IssueByKey($key: String!) { issue(id: $key) { state { type } delegate { name } parent { state { type } delegate { name } } } }',
        { key },
      );
      if (!issue) throw new Error(`Linear has no ticket ${key}`);
      return {
        closed: [issue, issue.parent].some((i) => i && ['completed', 'canceled'].includes(i.state.type)),
        delegated: (issue.parent ?? issue).delegate?.name === config.runnerUser,
      };
    },
    /**
     * The events and the runner's comments since `since` on the ticket and its sub-issues, or null when Linear finds
     * none of them. It reads only the issues the list query shows changed since then: complexity grows with each page asked for.
     */
    async events(issue: Issue, since: string): Promise<Pick<Ticket, 'events' | 'mine'> | null> {
      const ids = [issue, ...issue.children.nodes].filter((i) => newest(i) > since).map((i) => i.id);
      type Wire = { id: string; identifier: string; comments: Page<Comment>; history: Page<Change> };
      const found = (
        await gql<{ issues: { nodes: Wire[] } }>(
          `query IssueById($ids: [ID!]!) { issues(first: ${ids.length}, filter: { id: { in: $ids } }) { nodes { id identifier ${page('comments', COMMENT)} ${page('history', CHANGE)} } } }`,
          { ids },
        )
      ).issues.nodes;
      if (!found.length) return null;
      const events: Event[] = [];
      const mine: Comment[] = [];
      for (const i of found) {
        const comments = await back(i.id, 'comments', COMMENT, i.comments, since);
        events.push(...eventsOf(i.identifier, i.id, comments, await back(i.id, 'history', CHANGE, i.history, since)));
        mine.push(...comments.filter((c) => c.user?.name === config.runnerUser));
      }
      return { events: events.filter((e) => e.at > since).sort((a, b) => a.at.localeCompare(b.at)), mine };
    },
    /** The runner's status comment on a ticket, if it posted one. */
    async statusComment(id: string): Promise<Comment | undefined> {
      const { issue } = await gql<{ issue: { comments: { nodes: Comment[] } } }>(
        `query StatusComment($id: String!) { issue(id: $id) { comments(first: 10, filter: { body: { startsWith: "**Runner:**" } }) { nodes { ${COMMENT} } } } }`,
        { id },
      );
      return issue.comments.nodes.find((c) => c.user?.name === config.runnerUser);
    },
    async setState(id: string, state: string, unassign = false) {
      const { workflowStates } = await gql<{ workflowStates: { nodes: { id: string }[] } }>(
        'query State($team: String!, $name: String!) { workflowStates(filter: { team: { key: { eq: $team } }, name: { eq: $name } }) { nodes { id } } }',
        { team: config.team, name: state },
      );
      const stateId = workflowStates.nodes[0]?.id;
      if (!stateId) throw new Error(`Linear team ${config.team} has no state named "${state}"`);
      const { issueUpdate } = await gql<{ issueUpdate: { success: boolean } }>(
        'mutation Update($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success } }',
        { id, input: { stateId, ...(unassign ? { assigneeId: null } : {}) } },
      );
      if (!issueUpdate.success) throw new Error(`Linear did not move ${id} to ${state}`);
    },
    /** Clears the assignee: Alex, once his ask is answered. */
    unassign: (id: string) => assign(id, null),
    comment,
    /** Every comment on one issue, replies too, newest first. */
    async comments(id: string) {
      const { issue } = await gql<{ issue: { comments: Page<Comment> } }>(
        `query More($id: String!, $after: String) { issue(id: $id) { ${page('comments', COMMENT, ', after: $after')} } }`,
        { id, after: null },
      );
      return back(id, 'comments', COMMENT, issue.comments, '');
    },
    /** Alex's Linear handle: `@<handle>` in a comment is a mention, which puts it in his Inbox. */
    handle,
    /** Posts an ask opening with `**Needs @<Alex's handle>:**` in place of any lead-in, then assigns him (ALE-1257). A failed
     * lookup or post writes nothing, so no assignment reaches him without the ask. */
    async ask(issueId: string, body: string) {
      const { id, displayName } = await user();
      await comment(issueId, `**Needs @${displayName}:** ${body.trim().replace(ASK_LEAD, '')}`);
      await assign(issueId, id).catch((error) => {
        throw new Error(
          `posted the ask, so do not ask again, but Linear did not assign ${config.askAssignee}: ${message(error)}`,
        );
      });
    },
    /** Puts the runner's 👀 on a comment. */
    async react(commentId: string) {
      await gql('mutation React($input: ReactionCreateInput!) { reactionCreate(input: $input) { success } }', {
        input: { commentId, emoji: EYES },
      });
    },
    async editComment(id: string, body: string) {
      await gql(
        'mutation EditComment($id: String!, $input: CommentUpdateInput!) { commentUpdate(id: $id, input: $input) { success } }',
        { id, input: { body } },
      );
    },
  };
}

/** The commands Alex copies from the status comment. Each word is quoted for the local shell and again for the remote one. */
export function commands(w: Pick<Work, 'key' | 'dir'>, host: string) {
  const ssh = (...remote: string[]) => `ssh -t ${sh(host)} ${sh(remote.join(' '))}`;
  return {
    watch: ssh('tmux attach -t', sh(session(w.key))),
    takeOver: ssh('touch', sh(path.join(w.dir, '.runner', 'takeover')), '&& tmux attach -t', sh(session(w.key))),
    stop: ssh('tmux kill-session -t', sh(session(w.key))),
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

/**
 * Why a lead cannot start now, or null. `held` counts what holds the lead slots;
 * `slowed` is the backpressure file's first line, `swapMB` swap in use now, `started` this pass's starts.
 */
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

/** One running lead as `running.json` lists it, so leads can see who else may want the screen. */
const runningEntry = (w: Work) => ({
  key: w.key,
  title: w.title,
  tmux: w.key,
  worktree: w.dir,
  sessionId: sessionId(w),
  needsScreen: needsScreen(w.description),
});
const runningFile = (config: Config) => path.join(config.worktreeRoot, 'running.json');

/** Writes the running leads to `<worktreeRoot>/running.json`. Leads take turns with the screen through `runner/screen-lock`. */
function writeRunning(config: Config, running: Work[]) {
  mkdirSync(config.worktreeRoot, { recursive: true });
  put(runningFile(config), `${JSON.stringify(running.map(runningEntry), null, 2)}\n`);
}

const rf = (w: Pick<Work, 'dir'>, name: string) => path.join(w.dir, '.runner', name);
const sessionId = (w: Work) => readOr(rf(w, 'session-id'))?.trim() ?? '';
/**
 * What the runner keeps per ticket, written whole or not at all: `seen`, the time up to which the lead saw every event, this lead run's `stall`,
 * and `dir`, the folder the lead ran in. A lead in a new folder, as in the repo's worktree once a ticket gets its repo label, starts as if none ran.
 */
type State = { seen: string; dir?: string; stall?: { nudgedAt: number; investigatedAt?: number } };
const stateFile = (config: Config, key: string) => path.join(config.worktreeRoot, '.state', `${key}.json`);
/** The state, or null if no lead ever started. `seen` must be an ISO UTC time, since events compare to it as strings. Throws on a corrupt file, or none where a lead ran: `poll` then counts only events from now. */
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
    /* corrupt */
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

/** What one history entry changed, as the lead's start message names it. */
function change(h: Change) {
  if (h.toState) return `moved it to ${h.toState.name}`;
  if (h.toDelegate) return `delegated it to ${h.toDelegate.name}`;
  if (h.fromDelegate) return 'cleared its delegate';
  if (h.toAssignee || h.fromAssignee)
    return h.toAssignee ? `assigned it to ${h.toAssignee.name}` : `unassigned ${h.fromAssignee!.name}`;
  if (h.addedLabelIds?.length || h.removedLabelIds?.length) return 'changed its labels';
  if (h.toTitle) return `retitled it "${h.toTitle}"`;
  if (h.updatedDescription) return 'edited its description';
  return 'changed it';
}

/**
 * Whether the lead's own session log holds `text` as a user message. Pi writes a typed message there only when it
 * hands it to the model, so a message a dialog swallowed, or one still queued when the lead exits, is not there.
 */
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

/** The one line the runner types into a live lead for an event. */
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

/**
 * Moves `.runner/passed` past each leading event the lead's log shows, and returns the rest. It runs for a live lead
 * and for one that ended, since a lead may log an event and exit before the runner looks.
 */
function settle(ctx: Ctx, w: Work, ticket: Ticket, events: Event[]) {
  const done = events.findIndex((e) => !inLog(w, eventText(w, ticket, e)));
  const seen = done === -1 ? events : events.slice(0, done);
  if (seen.length) writeState(ctx.config, w.key, { ...readState(ctx.config, w), seen: seen.at(-1)!.at });
  return done === -1 ? [] : events.slice(done);
}

/**
 * Types each event into the live lead's pane, as Alex would, when the runner started it there. No Escape: Pi queues
 * a message typed during a step and hands it over once the step's tools finish. An event counts as seen only once
 * its message is in the lead's log: then `.runner/passed` moves past it, so it is never typed again and does not
 * start the lead after it exits. Until then the runner retypes it at most once a minute, and a lead that exits
 * without it is started with it, as for any event. Skipped while a person holds the session.
 */
async function pass(ctx: Ctx, w: Work, ticket: Ticket, events: Event[]) {
  if (
    !existsSync(rf(w, 'pane')) ||
    existsSync(rf(w, 'held')) ||
    existsSync(rf(w, 'takeover')) ||
    !(await leadSessions()).some((s) => s.key === w.key)
  )
    return;
  const target = readOr(rf(w, 'pane'))!.trim();
  let typed = false;
  for (const e of settle(ctx, w, ticket, events)) {
    const text = eventText(w, ticket, e);
    if (Date.now() - (ctx.typed.get(text) ?? 0) < 60_000) continue;
    await must(bin('tmux'), ['send-keys', '-t', target, '-l', text], w.dir);
    await must(bin('tmux'), ['send-keys', '-t', target, 'Enter'], w.dir);
    ctx.typed.set(text, Date.now());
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

/** The newest change or comment Linear shows on the ticket or a sub-issue. A sub-issue's change does not touch the ticket's `updatedAt`, nor does a comment. */
const blockersOf = (issue: Issue) =>
  issue.inverseRelations.pageInfo.hasNextPage
    ? null
    : issue.inverseRelations.nodes.filter((r) => r.type === 'blocks').map((r) => r.issue);
const newest = (i: Newest) => [i.updatedAt, ...i.comments.nodes.map((c) => c.createdAt)].sort().at(-1)!;
const touched = (issue: Issue) => [issue, ...issue.children.nodes].map(newest).sort().at(-1)!;

/**
 * The events since the runner's last attempt to start the lead. A ticket the runner never tried to start counts its
 * creation: Linear's history has no delegation entry for a ticket filed already delegated, and a routine files its own.
 */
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

/**
 * The runner's move for a ticket whose lead is not running. Any event since the lead's last start starts it, even with
 * an ask open: the lead judges whether it answers its ask. With none, an open ask waits; otherwise the runner asks.
 * A Todo ticket does not start while an issue it is blocked by is not Done, or before the time on its `Start at:` line, by `now`.
 * A Canceled blocker gets one ask, judged from the runner's own comments, and waits while an ask is open; Alex's answer starts the lead.
 */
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

/**
 * Tells Alex the runner saw the latest event on a ticket it cannot start yet, and why it waits. It replies once per event:
 * it skips one it already acked, judged from its own comments, so it keeps no state. A comment gets a reply in its thread.
 */
async function ack(ctx: Ctx, w: Work, ticket: Ticket, events: Event[], reason: string) {
  const latest = events.at(-1)!;
  if (ticket.mine.some((c) => c.body.startsWith('Seen.') && c.createdAt > latest.at)) return;
  await ctx.linear.comment(
    latest.comment?.issueId ?? w.id,
    `Seen. Waiting to start: ${reason}.`,
    latest.comment?.thread,
  );
}

/**
 * The fast ack: a 👀 on each person's comment among the events, once per comment. Linear's own reactions on the
 * comment carry it across restarts; `reacted` covers the moment before Linear shows a new one. A failed reaction
 * is logged and never holds up the start.
 */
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
/** Runs one repo's checkout setup at a time: starts share its seed, and two worktree starts would fight over `.git/config.lock`. */
function checkout(ctx: Ctx, repo: Repo, w: Work) {
  const next = (repoLocks.get(repo.path) ?? Promise.resolve()).catch(() => {}).then(() => makeCheckout(ctx, repo, w));
  repoLocks.set(repo.path, next);
  return next;
}

/**
 * Gives the ticket its checkout: a copy-on-write copy of the repo's seed, or a linked worktree while `copy-on-write-off`
 * turns copies off or when the copy fails. Returns why it fell back, for the lead to report. It reuses the ticket's folder when it
 * exists, and never removes a checkout or resets a branch.
 */
async function makeCheckout({ config, linear }: Ctx, repo: Repo, w: Work): Promise<string | undefined> {
  let fellBack: string | undefined;
  if (existsSync(w.dir)) {
    // A lead may check out its PR branch, so any branch is fine; only a folder with another origin is refused.
    const origin = async (dir: string) => (await run('git', ['remote', 'get-url', 'origin'], dir)).out.trim();
    const top = await run('git', ['rev-parse', '--show-toplevel'], w.dir);
    const ours =
      top.code === 0 &&
      realpathSync(top.out.trim()) === realpathSync(w.dir) &&
      (await origin(w.dir)) === (await origin(repo.path));
    if (!ours)
      throw new Error(`${w.dir} exists but is not a worktree or copy of ${repo.path}, so the runner left it alone.`);
  } else if (!(await copiesOff(config, async (key) => (await linear.ticket(key)).closed))) {
    try {
      // Keyed by the repo's label, which the config keeps unique; two repos may share a folder name.
      const seed = path.join(path.dirname(w.dir), '.seeds', encodeURIComponent(w.repo));
      await refreshSeed(repo, seed);
      await copyCheckout(seed, w.dir, w.branch, repo.base);
    } catch (error) {
      rmSync(w.dir, { recursive: true, force: true });
      fellBack = message(error);
    }
  }
  if (!existsSync(w.dir)) {
    await must('git', ['fetch', 'origin', repo.base], repo.path);
    await must('git', ['worktree', 'prune'], repo.path);
    mkdirSync(path.dirname(w.dir), { recursive: true });
    const known =
      (await run('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${w.branch}`], repo.path)).code === 0;
    await must(
      'git',
      ['worktree', 'add', ...(known ? [w.dir, w.branch] : ['-b', w.branch, w.dir, `origin/${repo.base}`])],
      repo.path,
    );
  }
  const exclude = path.join(
    path.resolve(w.dir, await must('git', ['rev-parse', '--git-common-dir'], w.dir)),
    'info',
    'exclude',
  );
  if (!existsSync(exclude) || !readFileSync(exclude, 'utf8').split('\n').includes('.runner/')) {
    mkdirSync(path.dirname(exclude), { recursive: true });
    appendFileSync(exclude, '\n.runner/\n');
  }
  mkdirSync(path.join(w.dir, '.runner'), { recursive: true });
  return fellBack;
}

const CHECKOUT = fileURLToPath(new URL('..', import.meta.url));

/**
 * Moves the checkout the runner runs from to `origin/main`, so the next lead and `review.ts` round run merged runner
 * changes. A checkout on a branch or with local edits is someone's work, so it stays put; edits fail the move, so each poll logs them.
 * Returns whether the move changed the runner's own code, which this process loaded when it started.
 */
export async function deploy(dir = CHECKOUT): Promise<boolean> {
  if ((await run('git', ['symbolic-ref', '-q', 'HEAD'], dir)).code === 0) return false;
  await must('git', ['fetch', '--quiet', 'origin', 'main'], dir);
  const [from, to] = [
    await must('git', ['rev-parse', 'HEAD'], dir),
    await must('git', ['rev-parse', 'origin/main'], dir),
  ];
  if (from === to) return false;
  const edits = await must('git', ['status', '--porcelain', '--untracked-files=no'], dir);
  if (edits)
    throw new Error(
      `The runner checkout ${dir} has local edits, so it stays at ${from.slice(0, 7)}, not origin/main ${to.slice(0, 7)}:\n${edits}`,
    );
  await must('git', ['checkout', '--quiet', '--detach', to], dir);
  console.log(`Moved the runner checkout ${dir} from ${from.slice(0, 7)} to origin/main ${to.slice(0, 7)}`);
  return (await run('git', ['diff', '--quiet', from, to, '--', 'runner/*.ts', ':!runner/*.test.ts'], dir)).code !== 0;
}

/** Deploys between passes. When the runner's code changed, it exits so launchd starts it again on that code; leads keep running in tmux. */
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

/** Edits the ticket's one status comment, or posts it if Linear has none yet. */
async function status(ctx: Ctx, w: Work, state: string) {
  const body = renderStatus(w, sessionId(w), ctx.config.host, state);
  const mine = await ctx.linear.statusComment(w.id);
  if (mine) await ctx.linear.editComment(mine.id, body);
  else await ctx.linear.comment(w.id, body);
}

/** Whether Alex merges the ticket's PRs, not its lead: its repo says `merge: false`. */
const alexMerges = (config: Config, w: Pick<Work, 'repo'>) => !!w.repo && config.repos[w.repo]!.merge === false;

/** The first message of each lead start: the ticket, the facts it needs to reach Linear, the events since its last start, and the other running leads. */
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

/** GitHub and Linear token prefixes, then any run of 32 or more token characters. A UUID survives; a long path component may not. */
const REDACT =
  's/(gh[pousr]_|github_pat_|lin_[a-z]+_)[A-Za-z0-9_]+/\\1[redacted]/g; s/[A-Za-z0-9_+=]{32,}/[redacted]/g';

/**
 * Starts or resumes the lead in a detached tmux session named for the ticket, and saves the start time.
 * Pi runs until the lead calls `subagent_done`.
 * The launch script drops every Pi variable the tmux server holds from another session, and reads the tokens itself,
 * so they never land on disk. It mirrors both into the tmux session, so windows the lead's subagents open match it.
 * A token command that fails writes its name, exit code and stderr, never its output, to `failed`, and the script exits.
 */
function envScript(ctx: Ctx, w: Work, name: string, failed: string) {
  const keep = KEEP_ENV.filter((env) => process.env[env]);
  const tmuxEnv = `${sh(bin('tmux'))} set-environment -t ${sh(session(name))}`;
  const tokens: [env: string, command: string][] = [
    ['LINEAR_TOKEN', ctx.config.linearTokenCommand],
    ...(ctx.config.ghTokenCommand ? [['GH_TOKEN', ctx.config.ghTokenCommand] satisfies [string, string]] : []),
  ];
  const stderr = `${failed}.stderr`;
  return [
    '#!/bin/sh',
    `cd ${sh(w.dir)} || exit 1`,
    `export PATH=${sh(process.env.PATH ?? '')}`,
    '# The tmux server keeps the environment of whoever started it. Drop Pi and cmux variables from another session.',
    `for v in $(env | sed -n 's/^\\(PI_[A-Za-z0-9_]*\\)=.*/\\1/p; s/^\\(PSTACK_[A-Za-z0-9_]*\\)=.*/\\1/p; s/^\\(CMUX_[A-Za-z0-9_]*\\)=.*/\\1/p'); do unset "$v"; ${tmuxEnv} -r "$v"; done`,
    ...keep.map((env) => `export ${env}=${sh(process.env[env]!)}`),
    // Command output never reaches the file. Stderr does, with token-shaped strings blanked, since a helper may echo one.
    `failed() { s=$?; { printf '%s exited %s\\n' "$1" "$s"; sed -E ${sh(REDACT)} ${sh(stderr)} | tail -c 4000; } > ${sh(failed)}; rm -f ${sh(stderr)}; exit 1; }`,
    // Its own `sh -c` parses the command, so nothing in it, such as a trailing comment or a heredoc with `)`, can break this script.
    ...tokens.flatMap(([env, command]) => [
      `${env}=$(sh -c ${sh(command)} 2>${sh(stderr)}) || failed ${sh(`the ${env} command \`${command.replace(/\s*\n\s*/g, ' ')}\``)}`,
      `export ${env}`,
    ]),
    `rm -f ${sh(stderr)}`,
    ...[...keep, ...tokens.map(([env]) => env)].map((env) => `${tmuxEnv} ${env} "$${env}"`),
    // pstack's bash guard refuses `gh pr merge` while this is set, in the lead, its subagents and its sub-leads.
    alexMerges(ctx.config, w)
      ? `export JOB_RUNNER_NO_MERGE=1; ${tmuxEnv} JOB_RUNNER_NO_MERGE 1`
      : `unset JOB_RUNNER_NO_MERGE; ${tmuxEnv} -r JOB_RUNNER_NO_MERGE`,
    // pstack's bash guard runs their test suites through this, so they wait their turn on the heavy slot.
    `export JOB_RUNNER_HEAVY_SLOT=${sh(`${sh(path.join(RUNNER, 'heavy-slot'))} run ${sh(w.key)}`)}; ${tmuxEnv} JOB_RUNNER_HEAVY_SLOT "$JOB_RUNNER_HEAVY_SLOT"`,
  ];
}

async function launch(ctx: Ctx, w: Work, events: Event[], running: Work[], seen: string) {
  let fellBack: string | undefined;
  if (w.repo) fellBack = await checkout(ctx, ctx.config.repos[w.repo]!, w);
  else mkdirSync(rf(w, ''), { recursive: true });
  if (!sessionId(w)) put(rf(w, 'session-id'), randomUUID());
  put(rf(w, 'input.md'), startMessage(ctx, w, events, running, fellBack));
  // The heartbeat reads the ticket from here, so it needs no Linear call and survives a runner restart.
  put(rf(w, 'work.json'), JSON.stringify(w));
  for (const file of ['takeover', 'held', 'passed', 'stall.json', START_FAILED]) rmSync(rf(w, file), { force: true });
  const pi = (...extra: string[]) =>
    [
      bin('pi'),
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
      ...extra,
    ]
      .map(sh)
      .join(' ');
  put(
    rf(w, 'lead.sh'),
    [
      ...envScript(ctx, w, w.key, rf(w, START_FAILED)),
      `PI_SUBAGENT_ID=${sh(w.key)} ${pi(`@${rf(w, 'input.md')}`)}`,
      '# A person who touched .runner/takeover keeps the session, with no stall nudges, until they quit Pi.',
      `if [ -f .runner/takeover ]; then mv .runner/takeover .runner/held; ${pi()}; rm -f .runner/held; fi`,
      '',
    ].join('\n'),
  );
  writeState(ctx.config, w.key, { seen, dir: w.dir });
  await run(bin('tmux'), ['kill-session', '-t', session(w.key)], w.dir);
  const pane = await must(
    bin('tmux'),
    [
      'new-session',
      '-d',
      '-s',
      w.key,
      '-x',
      '200',
      '-y',
      '50',
      '-c',
      w.dir,
      '-P',
      '-F',
      '#{pane_id}',
      `sh ${sh(rf(w, 'lead.sh'))}`,
    ],
    w.dir,
  );
  put(rf(w, 'pane'), pane);
  const tagged = await run(bin('tmux'), ['set-option', '-t', `${session(w.key)}:`, '@job-runner', w.key], w.dir);
  if (tagged.code !== 0) {
    const stopped = (await run(bin('tmux'), ['kill-session', '-t', session(w.key)], w.dir)).code === 0;
    throw new Error(
      stopped
        ? `could not tag the tmux session, so it was stopped: ${tagged.out.trim()}`
        : `could not tag the tmux session or stop it; stop it by hand with tmux kill-session -t '${session(w.key)}': ${tagged.out.trim()}`,
    );
  }
}

/**
 * The tmux sessions the runner tagged as leads, each with the folder it started the lead in: the live leads the
 * heartbeat checks, the reaper may stop, and the runner types events into.
 */
async function leadSessions() {
  // Under launchd, with no UTF-8 locale, tmux prints a tab as `_`. So spaces split the fields, and the path, which may hold one, goes last.
  const { out } = await run(
    bin('tmux'),
    ['list-sessions', '-F', '#{session_name} #{@job-runner} #{session_path}'],
    process.cwd(),
  );
  return out
    .split('\n')
    .map((line) => line.split(' '))
    .filter(([name, tag]) => name && tag === name)
    .map(([key, , ...dir]) => ({ key: key!, dir: dir.join(' ') }));
}

const live = async (w: Pick<Work, 'key'>) =>
  (await run(bin('tmux'), ['has-session', '-t', session(w.key)], process.cwd())).code === 0;

/**
 * How many sub-leads run now: panes in a lead's session whose folder is a sibling checkout `<lead folder>-<KEY>`, as
 * `ticket.ts checkout` makes. A sub-lead's own subagents share its folder, so each folder counts once; the lead's run in the lead's.
 */
async function subLeads() {
  const { out } = await run(
    bin('tmux'),
    ['list-panes', '-a', '-F', '#{session_name} #{@job-runner} #{session_path} #{pane_current_path}'],
    process.cwd(),
  );
  return new Set(out.split('\n').filter((line) => /^(\S+) \1 (.+) \2-[A-Za-z]+-\d+$/.test(line))).size;
}

/**
 * The lead's heartbeat, from the Pi session logs of the worktree or a sibling `<worktree>-<sub-issue key>` (a sub-lead's), not
 * `.runner` (the investigator's). `at` is the newest write to any log; `busyAt` the newest to a log whose last message is mid-step
 * (a tool call with no result, or a user message other than the nudge or a tool result with no reply). Every log counts, so a
 * reviewer that just ended does not hide the lead's running tool call. `since`, the lead start or a later event it got, is the floor.
 */
function heartbeat(w: Pick<Work, 'dir'>, since: string) {
  let at = Date.parse(since),
    busyAt = 0;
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
      at = Math.max(at, written);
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
        busyAt = Math.max(busyAt, written);
    }
  }
  return { at, busyAt };
}

const NUDGE = 'No progress from you or your subagents for';

/**
 * A live lead belongs to the lead: the runner never starts, restarts or kills it. A quiet stretch is `stallMinutes`
 * with no write to any log, and `toolQuietMinutes` with no write to a busy log. The first in a lead run gets Escape (closing a
 * selector, or stopping the tool or wait) and one nudge. The second, whether or not the lead wrote in between, starts
 * one investigator that reports on the ticket. After that the runner does nothing until it starts the lead again.
 */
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
  const quiet = Math.floor((Date.now() - beat.at) / 60000),
    busy = beat.busyAt > 0;
  if (
    ago(beat.at) < ctx.config.stallMinutes * 60000 ||
    (busy && ago(beat.busyAt) < ctx.config.toolQuietMinutes * 60000)
  )
    return;
  if (!stall) {
    const target = readOr(rf(w, 'pane'))?.trim() || `${session(w.key)}:`;
    await must(bin('tmux'), ['send-keys', '-t', target, 'Escape'], w.dir);
    await sleep(500);
    await must(
      bin('tmux'),
      [
        'send-keys',
        '-t',
        target,
        '-l',
        `${NUDGE} ${quiet} minutes${busy ? ', so the runner pressed Escape to stop your tool or wait' : ''}. Check each subagent, take any finished result (from its pane, its session or the PR), close the ones that are done, then continue or end.`,
      ],
      w.dir,
    );
    await must(bin('tmux'), ['send-keys', '-t', target, 'Enter'], w.dir);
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

/** Starts a one-shot Pi in its own tmux session that finds out why the lead is stuck and comments on the ticket. It takes no lead slot. */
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
      `cd ${sh(rf(w, ''))} || exit 1`,
      [
        bin('pi'),
        '-p',
        '--model',
        w.models.lead,
        '--thinking',
        ctx.config.thinking,
        '--append-system-prompt',
        path.join(PROMPTS, 'stall.md'),
        `@${rf(w, 'stall-input.md')}`,
      ]
        .map(sh)
        .join(' '),
      '',
    ].join('\n'),
  );
  await run(bin('tmux'), ['kill-session', '-t', session(`${w.key}-stall`)], w.dir);
  await must(
    bin('tmux'),
    ['new-session', '-d', '-s', `${w.key}-stall`, '-x', '200', '-y', '50', '-c', rf(w, ''), `sh ${sh(script)}`],
    w.dir,
  );
}

/** `lead.sh` writes this when a step before Pi fails: what failed and its exit code, then its stderr. A start deletes it. */
const START_FAILED = 'start-failed';

/** Why the last start stopped before Pi ran, with the failed step's stderr, or null when Pi started. */
function startFailure(w: Work): { why: string; stderr: string } | null {
  const text = readOr(rf(w, START_FAILED));
  if (text === null) return null;
  const [step, ...stderr] = text.split('\n');
  return {
    why: `lead.sh stopped before Pi started: ${step}. Its stderr is in ${rf(w, START_FAILED)}`,
    stderr: tail(stderr.join('\n'), 20).trim(),
  };
}

/** The runner's ask when the lead stopped or could not start: one comment that mentions Alex, so the next pass waits on it. */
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

/**
 * The ticket's worktree is the shortest folder named for its key under its repo's `worktreeRoot`, so a title change or a sub-lead's worktree does not move it.
 * With no repo label, the lead runs in `job-<key>` with no repo, so the repo's worktree starts its own lead once the label lands.
 */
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

/** The MB of swap macOS uses now, from `sysctl -n vm.swapusage`, or 0 where that does not exist. */
async function swapUsedMB(): Promise<number> {
  if (process.platform !== 'darwin' && !process.env.JOB_RUNNER_SYSCTL) return 0;
  const { out } = await run(bin('sysctl'), ['-n', 'vm.swapusage'], process.cwd()),
    used = /used = ([\d.]+)M/.exec(out);
  if (!used) throw new Error(`sysctl -n vm.swapusage printed no swap used: ${out.trim()}`);
  return Number(used[1]);
}

/**
 * Kills the tmux session of a ticket the runner started that is no longer open: Done, Canceled, or no longer
 * delegated to the runner, then the processes left in that ticket's checkouts and `/tmp` scratch folders, then those folders. The only time the runner kills a lead. It kills only a session the runner tagged with
 * `@job-runner` when it made it, never one a person took over, and only after Linear confirms that one ticket is
 * closed; on any doubt it leaves it.
 */
async function reapClosed(ctx: Ctx, open: Issue[], say: (line: string) => void) {
  const keys = new Set(open.map((i) => i.identifier));
  for (const { key: name, dir } of await leadSessions()) {
    if (keys.has(name) || ['takeover', 'held'].some((m) => existsSync(path.join(dir, '.runner', m)))) continue;
    try {
      const ticket = await ctx.linear.ticket(name);
      if (ticket.closed || !ticket.delegated)
        await run(bin('tmux'), ['kill-session', '-t', session(name)], process.cwd());
    } catch (error) {
      console.error(`${name}: could not confirm the ticket is closed, so its session stays`, error);
    }
  }
  // Then what its lead left: processes and folders, in a checkout or scratch folder of a ticket not in the open list, with no live lead and no take over, once Linear confirms the ticket closed.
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

/**
 * One pass over the open tickets delegated to the runner. A full poll takes every one. A webhook pass takes `only`
 * the tickets an issue id names: the ticket itself, the parent of a sub-issue, or a ticket it blocks. When one of them has
 * no live lead, the pass takes every ticket, so a start goes to the head of the queue. A ticket not delegated to the runner
 * is not in the list, so a webhook about it does nothing. `audit` marks the backup poll, which logs each event no webhook delivered.
 */
async function poll(
  ctx: Ctx,
  dryRun: boolean,
  say: (line: string) => void,
  opts: { only?: string[]; audit?: boolean } = {},
) {
  const { config, linear } = ctx,
    read = new Date().toISOString();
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
  // A start takes its turn in the queue, so a pass about a ticket with no live lead looks at every ticket.
  for (const i of issues) all ||= mine(i) && !(await live(workFor(config, i)));
  for (const issue of issues) {
    // Lead slots and the screen count every live lead, so a webhook pass still looks at the tickets it does not act on.
    const w = workFor(config, issue);
    if (!mine(issue)) {
      if (await live(w)) tickets.push({ w, ticket: null, live: true });
      continue;
    }
    // A live lead's heartbeat needs no Linear. A ticket nothing touched since the lead saw it, or since the
    // runner last read it and found no events, has none now. A live lead gets its events typed in.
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
    // An ask is read from the comments each pass. An ask assigns Alex; once he answers, his comment starts the lead,
    // and the runner unassigns him while it runs.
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
  // The queue: the highest Linear priority first, none counting as Medium (3), then the ticket whose oldest unseen event is oldest. Tickets with no event keep Linear's order after them.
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
  /** Marks events as acted on; the backup poll logs each one no webhook delivered. */
  const note = (w: Work, events: Event[]) => {
    for (const e of events) {
      const id = `${w.key} ${e.at} ${e.what}`;
      if (
        opts.audit &&
        ctx.webhook &&
        e.at >= ctx.since &&
        !ctx.handled.has(id) &&
        !(e.issue && (ctx.delivered.get(e.issue) ?? '') >= e.at)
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
          note(w, ticket.events);
          await pass(ctx, w, ticket, ticket.events);
        }
        // With a webhook, the heartbeat checks live leads on its own timer.
        if (!ctx.webhook) await checkStall(ctx, w);
        continue;
      }
      if (!ticket) continue;
      if (!dryRun && existsSync(rf(w, 'pane')))
        settle(ctx, w, ticket, newEvents(ticket, readState(config, w)?.seen ?? null));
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
      note(w, move.events);
      await react(ctx, move.events);
      // Swap, the backpressure file, sub-leads and reviewers are read fresh for each start: a reading from before the last start would let a pass start a burst.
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
      // The move is the runner's own, so it is not an event. A crash before the start is recorded starts the lead
      // once more on the same events; after it, nothing new means an ask (model/Ticket.tla, NoSpin).
      if (ticket.state === 'unstarted') await linear.setState(w.id, 'In Progress');
      // `seen` is when this pass began reading Linear (or its newest event, if later), so an event during a slow checkout stays new, and only a new event retries a failed start.
      const seen = [read, move.events.at(-1)!.at].sort().at(-1)!;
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
      // For an event that is not a comment, such as a delegation, this edit is the ack.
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

/** Pings `pingUrl` after a pass that succeeded. A ping that fails or passes 10 s logs one line and never throws, so it cannot stop the runner's work. */
async function ping(config: Config, fetchFn: typeof fetch) {
  if (!config.pingUrl) return;
  try {
    const res = await fetchFn(config.pingUrl, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) console.error(`ping failed: HTTP ${res.status}`);
  } catch (error) {
    // A fetch error's message can hold the URL, and its key is a secret, so the line names only the kind of error.
    const e = error as Error & { cause?: { code?: string } };
    console.error(`ping failed: ${e.name}${e.cause?.code ? ` ${e.cause.code}` : ''}`);
  }
}

const newCtx = (config: Config, fetchFn: typeof fetch, webhook: boolean): Ctx => ({
  config,
  linear: linearClient(config, fetchFn),
  quiet: new Map(),
  reacted: new Set(),
  webhook,
  since: new Date().toISOString(),
  handled: new Set(),
  delivered: new Map(),
  typed: new Map(),
});

/** Whether a Linear webhook delivery carries a valid `Linear-Signature`, the hex HMAC-SHA256 of the raw body. */
export function signed(secret: string, raw: Buffer, signature: string | undefined) {
  const want = Buffer.from(createHmac('sha256', secret).update(raw).digest('hex'));
  const got = Buffer.from(signature ?? '');
  return got.length === want.length && timingSafeEqual(got, want);
}

/** The fields the runner reads of a Linear webhook delivery. */
type Delivery = { type?: string; data?: { id?: string; issueId?: string }; webhookTimestamp?: number };
/**
 * The issue a Linear webhook is about: an Issue event's own id, or a Comment's (or any other entity's) `issueId`.
 * The pass maps a sub-issue to its parent ticket from the list query's children.
 */
function issueOf(payload: Delivery) {
  return payload.type === 'Issue' ? payload.data?.id : payload.data?.issueId;
}

/**
 * Runs the runner with a Linear webhook: a server on 127.0.0.1 at `/linear`, a 30 s heartbeat for live leads that
 * makes no Linear calls, and a backup poll every 10 minutes. All Linear work runs one pass at a time.
 * It answers a valid delivery with 200 before it acts, since Linear waits at most 5 s.
 */
export async function serve(config: Config, fetchFn: typeof fetch, secret: string, port = config.webhookPort) {
  const ctx = newCtx(config, fetchFn, true);
  let said = new Set<string>();
  const say = (line: string) => {
    if (!said.has(line)) console.log(line);
    said.add(line);
  };
  let queue: Promise<unknown> = Promise.resolve();
  /** Runs `work` after every pass before it, and resolves to whether it succeeded. A failure only logs. */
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
  // The endpoint is public through Funnel, so no request, however broken, may throw out of the handler.
  const server = createServer((req, res) => {
    res.on('error', () => {});
    handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(400);
      res.end();
    });
  });
  server.on('clientError', (_error, socket) => socket.destroy());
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
    // A replayed delivery carries an old timestamp; Linear's own retries are signed afresh.
    if (!(Math.abs(Date.now() - Number(payload.webhookTimestamp)) <= 60_000)) {
      res.writeHead(401).end();
      return;
    }
    res.writeHead(200).end();
    const id = issueOf(payload);
    if (id) {
      ctx.delivered.set(id, new Date().toISOString());
      void enqueue(`webhook ${payload.type} ${id}`, () => poll(ctx, false, say, { only: [id] }));
    }
  };
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return {
    port: (server.address() as { port: number }).port,
    /** The backup poll: every ticket, logging each event no webhook delivered. A poll that succeeds pings `pingUrl`. */
    audit: async () => {
      said = new Set();
      if (await enqueue('backup poll', () => poll(ctx, false, say, { audit: true }))) await ping(config, fetchFn);
    },
    /** The heartbeat: nudges or investigates a quiet live lead, and rewrites running.json. It reads only tmux and session logs, unless it acts. */
    heartbeat: () =>
      enqueue('heartbeat', async () => {
        // The live leads are the tmux sessions the runner tagged, each with the ticket its launch saved in the lead's folder.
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
        // It keeps running.json fresh, and runs a pass at once when a lead left it: a stop gets its ask, and the head of the queue its slot, in 30 s.
        const gone = (JSON.parse(readOr(runningFile(config)) ?? '[]') as { key: string }[]).some(
          (r) => !leads.some((l) => l.key === r.key),
        );
        writeRunning(config, leads);
        if (gone) await poll(ctx, false, say);
      }),
    /** Resolves once every queued pass is done. */
    idle: () => queue,
    // A pass still queued at close would outlive the server, so close waits for it.
    close: () => queue.then(() => new Promise<void>((resolve) => server.close(() => resolve()))),
  };
}

export async function main(argv: string[], config: Config, fetchFn: typeof fetch = fetch) {
  const dryRun = argv.includes('--dry-run');
  const once = dryRun || argv.includes('--once');
  if (!once && config.webhookSecretCommand) {
    const secret = await must('/bin/sh', ['-c', config.webhookSecretCommand], process.cwd());
    if (!secret) throw new Error('webhookSecretCommand printed nothing');
    const runner = await serve(config, fetchFn, secret);
    console.log(`Listening for Linear webhooks on 127.0.0.1:${runner.port}/linear; backup poll every 10m`);
    const beat = setInterval(() => void runner.heartbeat(), 30_000);
    // Routines and the deploy keep their own timer: the ticket a routine files then starts through its webhook.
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
  /** Logs a line once while it stays true, so a blocked queue does not repeat itself every poll. */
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
      if (!dryRun) await ping(config, fetchFn);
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
