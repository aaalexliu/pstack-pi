import type { Config, Ticket } from './runner.ts';
import { commentCreate, commentUpdate, issueUpdate, reactionCreate } from './linear-writes.ts';
import { marks } from './marks.ts';
import { newMemory, type Memory } from './memory.ts';
import { limit, sleep, timers } from './timers.ts';
import { routineTokenCommand, tokenCommand } from './writes.ts';

export type Fetch = typeof fetch;
export type Gql = <T>(query: string, variables: Record<string, unknown>) => Promise<T>;
type Answer<T> = { data?: T; errors?: { extensions?: { code?: string } }[] };
export type Comment = {
  id: string;
  body: string;
  url?: string;
  createdAt: string;
  parentId?: string | null;
  user: { name: string } | null;
  botActor?: { name: string } | null;
  reactions?: { emoji: string; user: { name: string } | null }[];
};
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
export type Issue = Newest & {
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
  inverseRelations: { nodes: { type: string; issue: Blocker }[]; pageInfo: { hasNextPage: boolean } };
};
export type Blocker = { id: string; identifier: string; url: string; state: { type: string } };
type Page<T> = { nodes: T[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } };
export type Child = { id: string; identifier: string; title: string; url: string; createdAt: string };
export type Event = {
  at: string;
  what: string;
  issue?: string;
  comment?: { id: string; issueId: string; thread: string; reacted: boolean; url?: string };
};
const NEWEST = 'updatedAt comments(first: 1) { nodes { createdAt } }';
const ASK_STARTS = [marks.ask.beforeMentions, marks.ask.mention]
  .map((start) => `{ body: { startsWith: "${start}" } }`)
  .join(', ');
const ISSUE_FIELDS = `assignee { name } asked: comments(first: 1, filter: { or: [${ASK_STARTS}], user: { name: { eq: $user } } }) { nodes { createdAt } } answered: comments(first: 1, filter: { user: { name: { eq: $alex } } }) { nodes { createdAt } } id identifier title description url createdAt priority state { type } labels { nodes { name } } ${NEWEST} children(first: 100) { nodes { id identifier title url createdAt ${NEWEST} } pageInfo { hasNextPage } } inverseRelations(first: 50) { nodes { type issue { id identifier url state { type } } } pageInfo { hasNextPage } }`;
export const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
export const newest = (i: Newest) => [i.updatedAt, ...i.comments.nodes.map((c) => c.createdAt)].sort().at(-1)!;

const COMMENT = 'id body url createdAt parentId user { name } botActor { name } reactions { emoji user { name } }';
const CHANGE =
  'createdAt actor { name } botActor { name } attachment { sourceType } toState { name } toDelegate { name } fromDelegate { name } toAssignee { name } fromAssignee { name } addedLabelIds removedLabelIds toTitle updatedDescription';
const page = (conn: string, fields: string, after = '') =>
  `${conn}(first: 25${after}) { nodes { ${fields} } pageInfo { hasNextPage endCursor } }`;

async function send<T>(
  fetchFn: Fetch,
  token: string,
  body: Record<string, unknown>,
  signal?: ReturnType<typeof limit>,
) {
  const res = await fetchFn('https://api.linear.app/graphql', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
  return { res, body: (await res.json()) as Answer<T> };
}

function dataOf<T>({ res, body }: { res: Response; body: Answer<T> }): T {
  if (!res.ok || body.errors || !body.data)
    throw new Error(`Linear ${res.status}: ${JSON.stringify(body.errors ?? body)}`);
  return body.data;
}

const transport =
  (config: Config, fetchFn: Fetch): Gql =>
  async <T>(query: string, variables: Record<string, unknown>) => {
    for (;;) {
      const answer = await send<T>(fetchFn, await tokenCommand(config.linearTokenCommand), { query, variables });
      const { res, body } = answer;
      if (res.status !== 429 && !body.errors?.some((e) => e.extensions?.code === 'RATELIMITED')) return dataOf(answer);
      const retryAfter = res.headers.get('Retry-After');
      console.log(`Linear rate limit hit; waiting ${timers.rateLimitWait(retryAfter) / 1000} s`);
      await sleep(timers.rateLimitWait(retryAfter));
    }
  };

export const routineTransport =
  (linearTokenCommand: string, fetchFn: Fetch): Gql =>
  async <T>(query: string, variables: Record<string, unknown>) => {
    const token = routineTokenCommand(linearTokenCommand);
    return dataOf(await send<T>(fetchFn, token, { query, variables }, limit(timers.routineCall)));
  };

function moveText(h: Change) {
  if (h.toState) return `moved it to ${h.toState.name}`;
  if (h.toDelegate) return `delegated it to ${h.toDelegate.name}`;
  if (h.fromDelegate) return 'cleared its delegate';
  if (h.toAssignee) return `assigned it to ${h.toAssignee.name}`;
  return h.fromAssignee ? `unassigned ${h.fromAssignee.name}` : null;
}

function editText(h: Change) {
  if (h.addedLabelIds?.length || h.removedLabelIds?.length) return 'changed its labels';
  if (h.toTitle) return `retitled it "${h.toTitle}"`;
  if (h.updatedDescription) return 'edited its description';
  return 'changed it';
}

function eventsOf(config: Config, key: string, id: string, comments: Comment[], history: Change[]): Event[] {
  const links = history.filter((h) => h.botActor && h.attachment).map((h) => Date.parse(h.createdAt));
  const byIntegration = (h: Change) =>
    !!h.botActor ||
    (!!(h.toState || h.toAssignee) &&
      links.some((at) => Date.parse(h.createdAt) - at >= 0 && Date.parse(h.createdAt) - at < timers.integrationLink));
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
          reacted: !!c.reactions?.some((r) => r.emoji === marks.reaction && r.user?.name === config.runnerUser),
        },
      })),
    ...history
      .filter((h) => h.actor && h.actor.name !== config.runnerUser && !byIntegration(h))
      .map((h) => ({
        at: h.createdAt,
        what: `${key}: ${h.actor!.name} ${moveText(h) ?? editText(h)}`,
        issue: id,
      })),
  ];
}

async function pageBack<T extends { createdAt: string }>(
  gql: Gql,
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

async function openIssues(config: Config, gql: Gql): Promise<Issue[]> {
  const nodes: Issue[] = [];
  for (let after: string | null = null; ;) {
    const found: { issues: Page<Issue> } = await gql(
      `query Issues($team: String!, $user: String!, $alex: String!, $after: String) { issues(first: 100, after: $after, filter: { team: { key: { eq: $team } }, state: { type: { in: ["unstarted", "started"] } }, delegate: { name: { eq: $user } } }) { nodes { ${ISSUE_FIELDS} } pageInfo { hasNextPage endCursor } } }`,
      { team: config.team, user: config.runnerUser, alex: config.askAssignee, after },
    );
    const full = found.issues.nodes.find((i) => i.children.pageInfo.hasNextPage);
    if (full) throw new Error(`${full.identifier} has over 100 sub-issues; the runner reads at most 100`);
    nodes.push(...found.issues.nodes);
    if (!found.issues.pageInfo.hasNextPage) break;
    after = found.issues.pageInfo.endCursor;
    if (!after) throw new Error('Linear gave no cursor');
  }
  return nodes.sort((a, b) => b.state.type.localeCompare(a.state.type) || a.createdAt.localeCompare(b.createdAt));
}

async function ticketByKey(config: Config, gql: Gql, key: string): Promise<{ closed: boolean; delegated: boolean }> {
  type Held = { state: { type: string }; delegate: { name: string } | null };
  const { issue } = await gql<{ issue: (Held & { parent: Held | null }) | null }>(
    'query IssueByKey($key: String!) { issue(id: $key) { state { type } delegate { name } parent { state { type } delegate { name } } } }',
    { key },
  );
  if (!issue) throw new Error(`Linear has no ticket ${key}`);
  return {
    closed: [issue, issue.parent].some((i) => i && ['completed', 'canceled'].includes(i.state.type)),
    delegated: (issue.parent ?? issue).delegate?.name === config.runnerUser,
  };
}

async function eventsSince(
  config: Config,
  gql: Gql,
  issue: Issue,
  since: string,
): Promise<Pick<Ticket, 'events' | 'mine'> | null> {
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
    const comments = await pageBack(gql, i.id, 'comments', COMMENT, i.comments, since);
    const history = await pageBack(gql, i.id, 'history', CHANGE, i.history, since);
    events.push(...eventsOf(config, i.identifier, i.id, comments, history));
    mine.push(...comments.filter((c) => c.user?.name === config.runnerUser));
  }
  return { events: events.filter((e) => e.at > since).sort((a, b) => a.at.localeCompare(b.at)), mine };
}

async function statusCommentOf(config: Config, gql: Gql, id: string): Promise<Comment | undefined> {
  const { issue } = await gql<{ issue: { comments: { nodes: Comment[] } } }>(
    `query StatusComment($id: String!) { issue(id: $id) { comments(first: 10, filter: { body: { startsWith: "${marks.statusComment}" } }) { nodes { ${COMMENT} } } } }`,
    { id },
  );
  return issue.comments.nodes.find((c) => c.user?.name === config.runnerUser);
}

async function allComments(gql: Gql, id: string) {
  const { issue } = await gql<{ issue: { comments: Page<Comment> } }>(
    `query More($id: String!, $after: String) { issue(id: $id) { ${page('comments', COMMENT, ', after: $after')} } }`,
    { id, after: null },
  );
  return pageBack(gql, id, 'comments', COMMENT, issue.comments, '');
}

async function moveTo(config: Config, gql: Gql, id: string, state: string, unassign: boolean) {
  const { workflowStates } = await gql<{ workflowStates: { nodes: { id: string }[] } }>(
    'query State($team: String!, $name: String!) { workflowStates(filter: { team: { key: { eq: $team } }, name: { eq: $name } }) { nodes { id } } }',
    { team: config.team, name: state },
  );
  const stateId = workflowStates.nodes[0]?.id;
  if (!stateId) throw new Error(`Linear team ${config.team} has no state named "${state}"`);
  if (!(await issueUpdate(gql, id, { stateId, ...(unassign ? { assigneeId: null } : {}) })))
    throw new Error(`Linear did not move ${id} to ${state}`);
}

function alexLookup(config: Config, gql: Gql, memory: Pick<Memory, 'alex'>) {
  return async () => {
    memory.alex ??= (
      await gql<{ users: { nodes: { id: string; displayName: string }[] } }>(
        'query User($name: String!) { users(filter: { name: { eq: $name } }) { nodes { id displayName } } }',
        { name: config.askAssignee },
      )
    ).users.nodes[0];
    if (!memory.alex) throw new Error(`Linear has no user ${config.askAssignee}`);
    return memory.alex;
  };
}

export function linearClient(config: Config, fetchFn: Fetch, memory: Pick<Memory, 'alex'> = newMemory()) {
  const gql = transport(config, fetchFn);
  const user = alexLookup(config, gql, memory);
  const assign = async (id: string, assigneeId: string | null) => {
    if (!(await issueUpdate(gql, id, { assigneeId })))
      throw new Error(`Linear did not ${assigneeId ? 'assign' : 'unassign'} ${id}`);
  };
  const comment = async (issueId: string, body: string, parentId?: string) => {
    if (!(await commentCreate(gql, { issueId, body, ...(parentId ? { parentId } : {}) })))
      throw new Error(`Linear did not post the comment on ${issueId}`);
  };
  return {
    gql,
    issues: () => openIssues(config, gql),
    ticket: (key: string) => ticketByKey(config, gql, key),
    events: (issue: Issue, since: string) => eventsSince(config, gql, issue, since),
    statusComment: (id: string) => statusCommentOf(config, gql, id),
    setState: (id: string, state: string, unassign = false) => moveTo(config, gql, id, state, unassign),
    unassign: (id: string) => assign(id, null),
    comment,
    comments: (id: string) => allComments(gql, id),
    handle: async () => (await user()).displayName,
    async ask(issueId: string, body: string) {
      const { id, displayName } = await user();
      await comment(issueId, `${marks.ask.mention}${displayName}:** ${body.trim().replace(marks.ask.lead, '')}`);
      await assign(issueId, id).catch((error) => {
        throw new Error(
          `posted the ask, so do not ask again, but Linear did not assign ${config.askAssignee}: ${message(error)}`,
        );
      });
    },
    react: (commentId: string) => reactionCreate(gql, { commentId, emoji: marks.reaction }),
    editComment: (id: string, body: string) => commentUpdate(gql, id, { body }),
  };
}
