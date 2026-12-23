#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { copiesOff, copyCheckout, copyOff } from './checkout.ts';
import { configFile, linearClient, loadConfig, repoLabels, type Config, type Work } from './runner.ts';

const USAGE = `usage: ticket show [KEY]
       ticket comment <file> [KEY | COMMENT ID]
       ticket edit <file> <KEY | COMMENT ID>
       ticket sub-issue <title> <file>
       ticket follow-up <title> <file> [urgent|high|medium|low] [repo label]
       ticket in-review
       ticket done [KEY]
       ticket cancel [KEY] <file>
       ticket ask <file>
       ticket label <repo label>
       ticket checkout <SUB-ISSUE KEY>
       ticket pr <title> <body file>
A KEY for show, comment or edit is the ticket, one of its sub-issues, a ticket linked to it
(a follow-up it filed is one), or a key its description names. A KEY for done or cancel is the ticket
or one of its sub-issues. edit replaces a KEY's description, or the body of a comment the runner posted;
it refuses a description that changed since you last read it with show KEY.
A repo label may also be its repo's folder, the last part of its path in the runner config. A <file> of - reads standard input.
pr opens a PR from the branch checked out here, or replaces the title and body of its open PR, so that Linear's
GitHub link, which assigns Alex, does not link it; then it links the PR to each issue a Fixes or Part of line names.`;

class Usage extends Error {}
/** Linear's priority numbers by name: 1 is Urgent, 4 is Low. */
const PRIORITY: Record<string, number> = { urgent: 1, high: 2, medium: 3, low: 4 };
/** Words that leave Alex a choice. [ALE-833](https://linear.app/aaalexliu/issue/ALE-833) closed on "it is your call; say if you want a ticket" with no mention, so the choice never reached his Inbox. */
const PARKED = /your call|up to you|say if you want|say the word|option, not built/i;
/** The words of a comment that offer a choice: quoted or code text only talks about such words, as this ticket's do. */
const offered = (body: string) => PARKED.exec(body.replace(/"[^"\n]*"|“[^”\n]*”|`[^`\n]*`/g, ''))?.[0];

type Shown = {
  identifier: string;
  title: string;
  url: string;
  description: string | null;
  state: { name: string };
  assignee: { name: string } | null;
  comments: {
    nodes: {
      id: string;
      createdAt: string;
      body: string;
      user: { name: string } | null;
      botActor: { name: string } | null;
    }[];
    pageInfo: { hasNextPage: boolean };
  };
  children: {
    nodes: {
      id: string;
      identifier: string;
      title: string;
      state: { name: string };
      assignee: { name: string } | null;
    }[];
  };
};

/**
 * The ticket the runner started this lead for: `.runner/work.json` in `cwd` or the nearest folder above it. A sub-lead's
 * worktree is the lead's path plus `-<sub-issue key>`, so each folder also tries the folders its name extends, longest
 * first; found there, `sub` is that sub-issue key. When none is, the same search runs from the folder the calling Pi session
 * started in, the `cwd` in the header of its `session` file ($PI_SESSION_FILE), so a lead working in a second worktree
 * or `/tmp` still finds its own ticket. Pi sets that variable for each session's commands, and the runner starts each
 * lead and sub-lead in its own checkout, so a sub-lead finds its sub-issue, never the parent.
 */
export function findWork(cwd: string, session?: string): Work & { sub?: string } {
  const started =
    session && existsSync(session)
      ? (JSON.parse(readFileSync(session, 'utf8').split('\n')[0]!) as { cwd?: string }).cwd
      : undefined;
  for (const start of started ? [cwd, started] : [cwd]) {
    for (let dir = path.resolve(start); ; dir = path.dirname(dir)) {
      const name = path.basename(dir);
      const found = [name.length, ...[...name.matchAll(/-/g)].reverse().map((dash) => dash.index)].find((end) =>
        existsSync(path.join(path.dirname(dir), name.slice(0, end), '.runner', 'work.json')),
      );
      if (found !== undefined) {
        const work = JSON.parse(
          readFileSync(path.join(path.dirname(dir), name.slice(0, found), '.runner', 'work.json'), 'utf8'),
        ) as Work;
        return found < name.length ? { ...work, sub: name.slice(found + 1) } : work;
      }
      if (dir === path.dirname(dir)) break;
    }
  }
  throw new Error(
    `no .runner/work.json in ${cwd} or above it${started ? `, nor in ${started}, where this Pi session started, or above it` : ''}; run this in the worktree the runner, or your lead, started you in`,
  );
}

/** The repo label a lead names: the label, or the folder of exactly one repo, since leads see folders more than labels. */
function repoLabel(config: Config, name: string) {
  const found = Object.hasOwn(config.repos, name)
    ? [name]
    : Object.keys(config.repos).filter((label) => path.basename(config.repos[label]!.path) === name);
  if (found.length !== 1)
    throw new Error(
      `"${name}" names ${found.length ? 'more than one' : 'no'} repo in the runner config; the repo labels, each with its folder, are ${repoLabels(config)}`,
    );
  return found[0];
}

/**
 * Runs `step` while no other `ticket.ts` on this Mac runs its own: every lead runs here, so two leads' reads and writes
 * of one description take turns. The lock is SQLite's on one file in $TMPDIR, which the system drops when its process
 * dies, so a killed edit leaves nothing to clean up. Edits take a second, so one lock for every issue is enough.
 */
async function locked<T>(step: () => Promise<T>): Promise<T> {
  const file = path.join(os.tmpdir(), 'job-runner-edits.sqlite');
  const db = new DatabaseSync(file);
  try {
    for (const until = Date.now() + 120_000; ;) {
      try {
        db.exec('BEGIN EXCLUSIVE');
        break;
      } catch (error) {
        if ((error as { errcode?: number }).errcode !== 5) throw error;
      }
      if (Date.now() > until) throw new Error(`another edit has held the lock on ${file} for two minutes; try again`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return await step();
  } finally {
    db.close();
  }
}

/** A Linear time in this Mac's time zone, with its name: `Nov 17, 6:18 PM EST`. */
const local = (at: string) =>
  new Date(at).toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  });

/**
 * The lead's Linear commands for its own ticket. They go through the runner's Linear client, so a lead asks Alex
 * exactly as the runner does: one comment that mentions him. Returns what to print.
 */
export async function ticket(
  argv: string[],
  o: { cwd: string; session?: string | undefined; config?: Config; fetchFn?: typeof fetch; stdin?: () => string },
): Promise<string> {
  const [command, ...args] = argv;
  const arity: Record<string, number[]> = {
    show: [0, 1],
    comment: [1, 2],
    edit: [2],
    'sub-issue': [2],
    'follow-up': [2, 3, 4],
    'in-review': [0],
    done: [0, 1],
    cancel: [1, 2],
    ask: [1],
    label: [1],
    checkout: [1],
    pr: [2],
  };
  if (!command || !arity[command]?.includes(args.length)) throw new Usage(USAGE);
  const body = (file: string) => {
    const text = file === '-' ? (o.stdin ?? (() => readFileSync(0, 'utf8')))() : readFileSync(file, 'utf8');
    if (!text.trim()) throw new Error(`${file === '-' ? 'standard input' : file} is empty`);
    return text;
  };
  const work = findWork(o.cwd, o.session);
  const config = o.config ?? loadConfig(configFile());
  const linear = linearClient(config, o.fetchFn ?? fetch);
  const read = async (id = work.id) =>
    (
      await linear.gql<{ issue: Shown }>(
        'query Ticket($id: String!) { issue(id: $id) { identifier title url description state { name } assignee { name } comments(first: 50, orderBy: createdAt) { nodes { id createdAt body user { name } botActor { name } } pageInfo { hasNextPage } } children(first: 100) { nodes { id identifier title state { name } assignee { name } } } } }',
        { id },
      )
    ).issue;
  const child = async (key: string) => {
    const found = (await read()).children.nodes.find((c) => c.identifier === key);
    if (!found)
      throw new Error(
        `${key} is not ${command === 'checkout' ? `one of ${work.key}'s` : `${work.key} or one of its`} sub-issues`,
      );
    return found.id;
  };
  /** The ticket or one of its sub-issues. */
  const own = async (key: string) => (key === work.key ? work.id : await child(key));
  /**
   * The file that keeps the description this agent last read of an issue, so `edit` can tell when someone else changed it
   * since: one folder per Pi session, or per checkout when no session runs the command.
   */
  const seen = (id: string) =>
    path.join(work.dir, '.runner', 'seen', o.session ? path.basename(o.session, '.jsonl') : (work.sub ?? work.key), id);
  const remember = (id: string, description: string | null) => {
    mkdirSync(path.dirname(seen(id)), { recursive: true });
    writeFileSync(seen(id), description ?? '');
  };
  /**
   * The one comment on the ticket or a sub-issue that a comment id names: whole, its first 8 characters as events and
   * Linear's links give it, or such a link.
   */
  const findComment = async (target: string) => {
    const prefix = target.replace(/^.*#comment-/, '');
    type Page = {
      comments: {
        nodes: {
          id: string;
          body: string;
          parent: { id: string } | null;
          user: { name: string } | null;
          issue: { id: string; identifier: string };
        }[];
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
      };
    };
    const matches: Page['comments']['nodes'] = [];
    for (let after: string | null = null; ;) {
      const { comments }: Page = await linear.gql<Page>(
        'query TreeComments($id: ID!, $after: String) { comments(first: 250, after: $after, filter: { issue: { or: [{ id: { eq: $id } }, { parent: { id: { eq: $id } } }] } }) { nodes { id body parent { id } user { name } issue { id identifier } } pageInfo { hasNextPage endCursor } } }',
        { id: work.id, after },
      );
      matches.push(...comments.nodes.filter((c) => c.id.startsWith(prefix)));
      if (!comments.pageInfo.hasNextPage || !comments.pageInfo.endCursor) break;
      after = comments.pageInfo.endCursor;
    }
    if (matches.length !== 1)
      throw new Error(
        matches.length
          ? `${prefix} starts the ids of ${matches.length} comments; give more of the id`
          : `no comment on ${work.key} or its sub-issues has an id starting with ${prefix}`,
      );
    return matches[0]!;
  };
  /**
   * A ticket next to this one that a lead may read, comment on and edit: the ticket, a sub-issue, an issue a Linear relation
   * ties to it either way (`follow-up` links each one it files), or a key its description names. Never any other ticket.
   */
  const tied = async (key: string) => {
    if (key === work.key) return work.id;
    type Ref = { id: string; identifier: string };
    const { issue: i } = await linear.gql<{
      issue: {
        description: string | null;
        children: { nodes: Ref[] };
        relations: { nodes: { relatedIssue: Ref }[] };
        inverseRelations: { nodes: { issue: Ref }[] };
      };
    }>(
      'query Tied($id: String!) { issue(id: $id) { description children(first: 100) { nodes { id identifier } } relations(first: 100) { nodes { relatedIssue { id identifier } } } inverseRelations(first: 100) { nodes { issue { id identifier } } } } }',
      { id: work.id },
    );
    const found = [
      ...i.children.nodes,
      ...i.relations.nodes.map((r) => r.relatedIssue),
      ...i.inverseRelations.nodes.map((r) => r.issue),
    ].find((x) => x.identifier === key);
    if (found) return found.id;
    if (/^[A-Z]+-\d+$/.test(key) && new RegExp(`(?<![\\w-])${key}(?!\\d)`).test(i.description ?? ''))
      return (
        await linear.gql<{ issue: { id: string } }>('query Named($key: String!) { issue(id: $key) { id } }', { key })
      ).issue.id;
    throw new Error(
      `${key} is not ${work.key}, one of its sub-issues, a ticket linked to it, or a key its description names`,
    );
  };
  if (command === 'show') {
    const id = args[0] === undefined ? work.id : await tied(args[0]);
    const i = await read(id);
    remember(id, i.description);
    const comments = [...i.comments.nodes].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return [
      `${i.identifier}: ${i.title} (${i.state.name}, ${i.assignee ? `assigned to ${i.assignee.name}` : 'unassigned'})`,
      i.url,
      '',
      i.description ?? '',
      '',
      'Sub-issues:',
      ...(i.children.nodes.length
        ? i.children.nodes.map(
            (c) => `- ${c.identifier} (${c.state.name}${c.assignee ? `, ${c.assignee.name}` : ''}): ${c.title}`,
          )
        : ['- none']),
      '',
      `Comments, oldest first${i.comments.pageInfo.hasNextPage ? ` (the newest ${comments.length}; older ones not shown)` : ''}:`,
      ...(comments.length
        ? comments.map(
            (c) =>
              `\n${c.user?.name ?? c.botActor?.name ?? 'someone'}, ${local(c.createdAt)} (comment ${c.id}):\n${c.body}`,
          )
        : ['- none']),
    ].join('\n');
  }
  if (command === 'comment') {
    // A key names the issue, a comment id a thread on the ticket or a sub-issue. With neither, a sub-lead posts on its
    // sub-issue, a lead on the ticket.
    const text = body(args[0]!);
    const target = args[1] ?? work.sub ?? work.key;
    let to: { id: string; key: string; thread?: string };
    if (/^[A-Z]+-\d+$/.test(target)) to = { id: await tied(target), key: target };
    else {
      const found = await findComment(target);
      // Linear threads are one level deep, so a reply's id names its parent's thread.
      to = { id: found.issue.id, key: found.issue.identifier, thread: found.parent?.id ?? found.id };
    }
    await linear.comment(to.id, text, to.thread);
    return `Commented on ${to.key}${to.thread ? ` in the thread of ${to.thread}` : ''}.`;
  }
  if (command === 'edit') {
    // The runner app writes, as for every command here. The linear-personal MCP writes as Alex, and its description edits
    // assigned him the issue.
    const [text, target] = [body(args[0]!), args[1]!];
    if (/^[A-Z]+-\d+$/.test(target)) {
      // The whole description goes, so a lead's file holds every line it read. A line someone changed since would be lost:
      // edit refuses then, and the lead reads it again.
      const id = await tied(target);
      if (!existsSync(seen(id)))
        throw new Error(`run ticket.ts show ${target} first: edit replaces only a description you have read`);
      return locked(async () => {
        const now = (
          await linear.gql<{ issue: { description: string | null } }>(
            'query Description($id: String!) { issue(id: $id) { description } }',
            { id },
          )
        ).issue.description;
        if ((now ?? '') !== readFileSync(seen(id), 'utf8'))
          throw new Error(
            `${target}'s description changed since you last read it, so edit wrote nothing; run ticket.ts show ${target} and edit again from what it prints`,
          );
        const { issueUpdate } = await linear.gql<{
          issueUpdate: { success: boolean; issue: { description: string | null } | null };
        }>(
          'mutation Update($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success issue { description } } }',
          { id, input: { description: text } },
        );
        if (!issueUpdate.success || !issueUpdate.issue)
          throw new Error(`Linear did not replace the description of ${target}`);
        // As Linear stores it, which may tidy the Markdown, so the next edit compares like with like.
        remember(id, issueUpdate.issue.description);
        return `Replaced the description of ${target}.`;
      });
    }
    const found = await findComment(target);
    if (found.user?.name !== config.runnerUser)
      throw new Error(
        `comment ${found.id.slice(0, 8)} on ${found.issue.identifier} is not the runner's; reply in its thread with ticket.ts comment`,
      );
    // The runner finds its status comment by this opening and rewrites it itself.
    if (found.body.startsWith('**Runner:**'))
      throw new Error(
        `comment ${found.id.slice(0, 8)} on ${found.issue.identifier} is the runner's status comment, which only the runner edits`,
      );
    await linear.editComment(found.id, text);
    return `Replaced comment ${found.id.slice(0, 8)} on ${found.issue.identifier}.`;
  }
  if (command === 'sub-issue') {
    // Idempotent on title: a rerun after a crash prints the sub-issue the first run filed.
    const [title, description] = [args[0]!.trim(), body(args[1]!)];
    if (!title) throw new Usage(USAGE);
    const { issue: i } = await linear.gql<{
      issue: { team: { id: string }; project: { id: string } | null; children: { nodes: { identifier: string }[] } };
    }>(
      'query Parent($id: String!, $title: String!) { issue(id: $id) { team { id } project { id } children(first: 1, filter: { title: { eq: $title } }) { nodes { identifier } } } }',
      { id: work.id, title },
    );
    if (i.children.nodes[0]) return i.children.nodes[0].identifier;
    const { issueCreate } = await linear.gql<{
      issueCreate: { success: boolean; issue: { identifier: string } | null };
    }>('mutation SubIssue($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { identifier } } }', {
      input: {
        teamId: i.team.id,
        ...(i.project ? { projectId: i.project.id } : {}),
        parentId: work.id,
        title,
        description,
      },
    });
    if (!issueCreate.success || !issueCreate.issue) throw new Error(`Linear did not file the sub-issue "${title}"`);
    return issueCreate.issue.identifier;
  }
  if (command === 'follow-up') {
    // Work that is not this ticket's, filed for another lead: a Todo ticket delegated to the runner, which starts it in its turn.
    // Each step reads what Linear already has, so a rerun after a crash files nothing twice and makes the link that is missing.
    const [title, description, priority] = [args[0]!.trim(), body(args[1]!), PRIORITY[args[2] ?? 'low']];
    if (!title || !priority) throw new Usage(USAGE);
    const label = repoLabel(config, args[3] ?? work.repo);
    type Ids = {
      issue: { team: { id: string }; project: { id: string } | null };
      workflowStates: { nodes: { id: string }[] };
      users: { nodes: { id: string }[] };
      issueLabels: { nodes: { id: string; team: { key: string } | null }[] };
      issues: {
        nodes: {
          id: string;
          identifier: string;
          url: string;
          relations: { nodes: { relatedIssue: { id: string } }[] };
        }[];
      };
    };
    const ids = await linear.gql<Ids>(
      'query FollowUpIds($id: String!, $team: String!, $user: String!, $label: String!, $title: String!) { issue(id: $id) { team { id } project { id } } workflowStates(filter: { team: { key: { eq: $team } }, name: { eq: "Todo" } }) { nodes { id } } users(filter: { name: { eq: $user } }) { nodes { id } } issueLabels(filter: { name: { eq: $label } }) { nodes { id team { key } } } issues(first: 1, filter: { team: { key: { eq: $team } }, title: { eq: $title }, state: { type: { nin: ["completed", "canceled"] } } }) { nodes { id identifier url relations(first: 50) { nodes { relatedIssue { id } } } } } }',
      { id: work.id, team: config.team, user: config.runnerUser, label, title },
    );
    let filed = ids.issues.nodes[0];
    if (!filed) {
      const [state, runner, repoLabel] = [
        ids.workflowStates.nodes[0],
        ids.users.nodes[0],
        ids.issueLabels.nodes.find((l) => !l.team || l.team.key === config.team),
      ];
      if (!state || !runner || !repoLabel)
        throw new Error(
          `Linear team ${config.team} lacks its Todo state, the user ${config.runnerUser}, or the label "${label}"`,
        );
      // The project names an area, so a follow-up for another repo gets none.
      const project = label === work.repo && ids.issue.project ? { projectId: ids.issue.project.id } : {};
      const { issueCreate } = await linear.gql<{
        issueCreate: { success: boolean; issue: { id: string; identifier: string; url: string } | null };
      }>(
        'mutation FollowUp($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { id identifier url } } }',
        {
          input: {
            teamId: ids.issue.team.id,
            ...project,
            stateId: state.id,
            delegateId: runner.id,
            labelIds: [repoLabel.id],
            priority,
            title,
            description,
          },
        },
      );
      if (!issueCreate.success || !issueCreate.issue) throw new Error(`Linear did not file the follow-up "${title}"`);
      filed = { ...issueCreate.issue, relations: { nodes: [] } };
    }
    if (!filed.relations.nodes.some((r) => r.relatedIssue.id === work.id)) {
      const { issueRelationCreate } = await linear.gql<{ issueRelationCreate: { success: boolean } }>(
        'mutation Relate($input: IssueRelationCreateInput!) { issueRelationCreate(input: $input) { success } }',
        { input: { issueId: filed.id, relatedIssueId: work.id, type: 'related' } },
      );
      if (!issueRelationCreate.success)
        throw new Error(`Linear filed ${filed.identifier} but did not link it to ${work.key}; run the command again`);
    }
    return `${filed.identifier} ${filed.url}`;
  }
  if (command === 'in-review') {
    // For a ticket whose Done when ends with Alex's check. The assignee stays: Linear's GitHub link may have made the review his.
    await linear.setState(work.id, 'In Review');
    return `Moved ${work.key} to In Review.`;
  }
  if (command === 'done') {
    const key = args[0] ?? work.key;
    const id = await own(key);
    // A choice left for Alex must reach him before the issue closes: the comment that offers it, or one after it, mentions
    // him, or he has commented since.
    const comments = (await linear.comments(id)).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const at = comments.findLastIndex((c) => c.user?.name !== config.askAssignee && offered(c.body));
    if (at >= 0) {
      const handle = await linear.handle();
      // His whole handle: `@alex-other` or `@alex.liu` mentions someone else, while `@alex.` ends a sentence.
      const mention = new RegExp(`@${handle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-]|\\.\\w)`);
      if (!comments.slice(at).some((c) => c.user?.name === config.askAssignee || mention.test(c.body))) {
        throw new Error(
          `comment ${comments[at]!.id.slice(0, 8)} on ${key} leaves ${config.askAssignee} a choice ("${offered(comments[at]!.body)}") and no comment since mentions @${handle}; ask him with ticket.ts ask, then run done again`,
        );
      }
    }
    // Linear's GitHub link assigns the PR author, Alex, when a PR names an issue; a closed issue is nobody's move.
    await linear.setState(id, 'Done', true);
    return `Moved ${key} to Done.`;
  }
  if (command === 'cancel') {
    const [key, reason] = args.length === 2 ? [args[0]!, body(args[1]!)] : [work.key, body(args[0]!)];
    const id = await own(key);
    await linear.comment(id, reason);
    await linear.setState(id, 'Canceled', true);
    return `Commented on ${key} and moved it to Canceled.`;
  }
  if (command === 'checkout') {
    // The sub-lead's own repo: a copy-on-write copy of the lead's checkout, at the path the runner watches for its heartbeat.
    await child(args[0]!);
    const repo = config.repos[work.repo];
    if (!repo) throw new Error(`${work.key} has no repo label, so there is nothing to check out`);
    const [dir, branch] = [`${work.dir}-${args[0]}`, `${work.branch}-${args[0]!.toLowerCase()}`];
    if (existsSync(dir)) return `${dir} already exists; use it as it is.`;
    let fellBack = '';
    // A linked worktree's `.git` is a file naming the repo's worktree entry, so a copy of it would share that entry.
    if (await copiesOff(config, async (key) => (await linear.ticket(key)).closed))
      fellBack = `${copyOff(config)} exists`;
    else if (!statSync(path.join(work.dir, '.git')).isDirectory())
      fellBack = `${work.dir} is a linked worktree, not a copy`;
    else {
      try {
        await copyCheckout(work.dir, dir, branch, repo.base);
      } catch (error) {
        rmSync(dir, { recursive: true, force: true });
        fellBack = `the copy failed: ${error instanceof Error ? error.message : String(error)}\nFile a Linear ticket with this error, and write its link into ${copyOff(config)} so later checkouts make worktrees until it is fixed.`;
      }
    }
    if (!fellBack) return `Made ${dir} on ${branch}, a copy-on-write copy with its own .git.`;
    execFileSync('git', ['fetch', '-q', 'origin', repo.base], { cwd: work.dir, stdio: 'ignore' });
    execFileSync('git', ['worktree', 'add', '-q', '-b', branch, dir, `origin/${repo.base}`], {
      cwd: work.dir,
      stdio: 'ignore',
    });
    return `Made ${dir} on ${branch} as a linked worktree, which shares your stash and branches, since ${fellBack}`;
  }
  if (command === 'pr') {
    // `gh` runs as Alex, so Linear's GitHub link assigns him an unassigned issue that the PR's branch, title or a magic word
    // such as `Fixes` names. An `Ignore <key>` line stops that link for its key, and the runner app's link assigns no one
    // ([ALE-1257](https://linear.app/aaalexliu/issue/ALE-1257)).
    const key = `${config.team}-\\d+`;
    const [title, text] = [
      args[0]!,
      body(args[1]!)
        .replace(new RegExp(`^Ignore ${key}\\n?`, 'gim'), '')
        .trimEnd(),
    ];
    // One kind per issue, so the last PR's `Part of KEY` and `Fixes KEY` close KEY.
    const kinds = new Map<string, 'closes' | 'contributes'>();
    for (const m of text.matchAll(/^(Fixes|Part of):? +\[?([A-Z][A-Z0-9]*-\d+)(?!\d)/gim)) {
      // The Ignore lines below cover only this team's keys.
      if (!new RegExp(`^${key}$`, 'i').test(m[2]!))
        throw new Error(
          `${m[2]} is not in team ${config.team}; a PR names only ${config.team} issues on its Fixes and Part of lines`,
        );
      if (kinds.get(m[2]!.toUpperCase()) !== 'closes')
        kinds.set(m[2]!.toUpperCase(), /^f/i.test(m[1]!) ? 'closes' : 'contributes');
    }
    if (!kinds.size)
      throw new Error(
        `the body names no issue on a \`Fixes <key>\` or \`Part of <key>\` line, so Linear would not show the PR`,
      );
    // Each key must be the ticket's own, or one tied to it, before anything reaches GitHub.
    const links = await Promise.all([...kinds].map(async ([k, kind]) => ({ key: k, kind, id: await tied(k) })));
    const branch = execFileSync('git', ['branch', '--show-current'], { cwd: o.cwd, encoding: 'utf8' }).trim();
    if (!branch) throw new Error(`${o.cwd} has no branch checked out; check out the PR's branch and push it first`);
    // A sub-lead's branch ends in `-<sub-issue key>`, so a key may follow a dash.
    const keys = [branch, title, text].flatMap((s) =>
      [...s.matchAll(new RegExp(`(?<![a-z\\d])${key}(?!\\d)`, 'gi'))].map((m) => m[0].toUpperCase()),
    );
    const full = `${text}\n\n${[...new Set(keys)].map((k) => `Ignore ${k}`).join('\n')}\n`;
    const gh = (...a: string[]) =>
      execFileSync('gh', a, { cwd: o.cwd, encoding: 'utf8', input: full, stdio: ['pipe', 'pipe', 'inherit'] }).trim();
    const open = gh('pr', 'list', '--head', branch, '--state', 'open', '--json', 'url', '--jq', '.[0].url // ""');
    const url = open
      ? (gh('pr', 'edit', open, '--title', title, '--body-file', '-'), open)
      : gh('pr', 'create', '--head', branch, '--title', title, '--body-file', '-').split('\n').at(-1)!;
    for (const { id, kind } of links) {
      // Linear keeps one link per URL on an issue, so a rerun keeps a link of the right kind and replaces one of another.
      const { issue } = await linear.gql<{
        issue: { attachments: { nodes: { id: string; metadata: { linkKind?: string } }[] } };
      }>(
        'query PRLinks($id: String!, $url: String!) { issue(id: $id) { attachments(filter: { url: { eq: $url } }) { nodes { id metadata } } } }',
        { id, url },
      );
      const found = issue.attachments.nodes[0];
      if (found?.metadata.linkKind === kind) continue;
      if (found)
        await linear.gql('mutation UnlinkPR($id: String!) { attachmentDelete(id: $id) { success } }', { id: found.id });
      await linear.gql(
        'mutation LinkPR($issueId: String!, $url: String!, $kind: GitLinkKind!) { attachmentLinkGitHubPR(issueId: $issueId, url: $url, linkKind: $kind) { success } }',
        { issueId: id, url, kind },
      );
    }
    const linked = links.map(({ key: k, kind }) => `${k} (${kind})`);
    return `${open ? 'Edited' : 'Opened'} ${url}, linked to ${linked.join(' and ')} by the runner, so no one is assigned.`;
  }
  if (command === 'label') {
    // Only a label the runner maps to a repo: the lead picks it, and the runner then starts a lead in that repo's worktree.
    const name = repoLabel(config, args[0]!);
    const { issueLabels } = await linear.gql<{
      issueLabels: { nodes: { id: string; team: { key: string } | null }[] };
    }>('query Label($name: String!) { issueLabels(filter: { name: { eq: $name } }) { nodes { id team { key } } } }', {
      name,
    });
    const label = issueLabels.nodes.find((l) => !l.team || l.team.key === config.team);
    if (!label) throw new Error(`Linear team ${config.team} has no label "${name}"`);
    await linear.gql(
      'mutation AddLabel($id: String!, $label: String!) { issueAddLabel(id: $id, labelId: $label) { success } }',
      { id: work.id, label: label.id },
    );
    return `Labeled ${work.key} ${name}.`;
  }
  const text = body(args[0]!);
  await linear.ask(work.id, text);
  return `Posted the ask on ${work.key}, mentioning ${config.askAssignee}.`;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    console.log(await ticket(process.argv.slice(2), { cwd: process.cwd(), session: process.env.PI_SESSION_FILE }));
  } catch (error) {
    console.error(
      error instanceof Usage ? error.message : `ticket: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = error instanceof Usage ? 64 : 1;
  }
}
