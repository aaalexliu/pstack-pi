#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { copiesOff, copyCheckout, copyOff } from './checkout.ts';
import { configFile, loadConfig, repoLabels, type Config } from './config.ts';
import { linearClient } from './linear.ts';
import { deleteClosedPictures } from './proof-media.ts';
import type { Work } from './runner.ts';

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
       ticket pr [--draft] [--drop] <title> <body file>
A KEY for show, comment or edit is the ticket, one of its sub-issues, a ticket linked to it
(a follow-up it filed is one), or a key its description names. A KEY for done or cancel is the ticket
or one of its sub-issues. edit replaces a KEY's description, or the body of a comment the runner posted;
it refuses a description that changed since you last read it with show KEY.
A repo label may also be its repo's folder, the last part of its path in the runner config. A <file> of - reads standard input.
pr opens a PR from the branch checked out here, or replaces the title and body of its open PR, so that Linear's
GitHub link, which assigns Alex, does not link it; then it links the PR to each issue a Fixes or Part of line names.
--draft opens a new PR as a draft; it does not change whether an open PR is one. pr edits nothing when the new body
drops an issue that the open PR's Fixes and Part of lines name, since that is likely another PR; --drop edits it anyway.`;

class Usage extends Error {}
const LINEAR_PRIORITY: Record<string, number> = { urgent: 1, high: 2, medium: 3, low: 4 };
const LEAVES_A_CHOICE = /your call|up to you|say if you want|say the word|option, not built/i;
const choiceOffered = (body: string) => LEAVES_A_CHOICE.exec(body.replace(/"[^"\n]*"|“[^”\n]*”|`[^`\n]*`/g, ''))?.[0];

const withoutCode = (body: string) => body.replace(/^```[\s\S]*?^```|`[^`\n]*`/gm, '');

const issueLines = (body: string) =>
  [...body.matchAll(/^(Fixes|Part of):? +\[?([A-Z][A-Z0-9]*-\d+)(?!\d)/gim)].map((m) => ({
    key: m[2]!.toUpperCase(),
    kind: /^f/i.test(m[1]!) ? ('closes' as const) : ('contributes' as const),
  }));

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

export function findWork(cwd: string, sessionFile?: string): Work & { sub?: string } {
  const started =
    sessionFile && existsSync(sessionFile)
      ? (JSON.parse(readFileSync(sessionFile, 'utf8').split('\n')[0]!) as { cwd?: string }).cwd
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

function picturesDeleted(cwd: string): string {
  try {
    const branches = deleteClosedPictures(cwd);
    return branches.length ? ` Deleted the PR pictures of ${branches.join(', ')}.` : '';
  } catch (error) {
    return ` Could not delete the pictures of closed PRs: ${error instanceof Error ? error.message : String(error)}`;
  }
}

async function withEditLock<T>(step: () => Promise<T>): Promise<T> {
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

const localTime = (at: string) =>
  new Date(at).toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  });

export async function ticket(
  argv: string[],
  o: { cwd: string; session?: string | undefined; config?: Config; fetchFn?: typeof fetch; stdin?: () => string },
): Promise<string> {
  const command = argv[0];
  const flags = command === 'pr' ? ['--draft', '--drop'].filter((flag) => argv.includes(flag)) : [];
  const args = argv.slice(1).filter((a) => !flags.includes(a));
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
  const subIssueId = async (key: string) => {
    const found = (await read()).children.nodes.find((c) => c.identifier === key);
    if (!found)
      throw new Error(
        `${key} is not ${command === 'checkout' ? `one of ${work.key}'s` : `${work.key} or one of its`} sub-issues`,
      );
    return found.id;
  };
  const ticketOrSubIssueId = async (key: string) => (key === work.key ? work.id : await subIssueId(key));
  const lastReadFile = (id: string) =>
    path.join(work.dir, '.runner', 'seen', o.session ? path.basename(o.session, '.jsonl') : (work.sub ?? work.key), id);
  const remember = (id: string, description: string | null) => {
    mkdirSync(path.dirname(lastReadFile(id)), { recursive: true });
    writeFileSync(lastReadFile(id), description ?? '');
  };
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
  const tiedTicketId = async (key: string) => {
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
    const id = args[0] === undefined ? work.id : await tiedTicketId(args[0]);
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
              `\n${c.user?.name ?? c.botActor?.name ?? 'someone'}, ${localTime(c.createdAt)} (comment ${c.id}):\n${c.body}`,
          )
        : ['- none']),
    ].join('\n');
  }
  if (command === 'comment') {
    const text = body(args[0]!);
    const target = args[1] ?? work.sub ?? work.key;
    let to: { id: string; key: string; thread?: string };
    if (/^[A-Z]+-\d+$/.test(target)) to = { id: await tiedTicketId(target), key: target };
    else {
      const found = await findComment(target);
      const threadRoot = found.parent?.id ?? found.id;
      to = { id: found.issue.id, key: found.issue.identifier, thread: threadRoot };
    }
    await linear.comment(to.id, text, to.thread);
    return `Commented on ${to.key}${to.thread ? ` in the thread of ${to.thread}` : ''}.`;
  }
  if (command === 'edit') {
    const [text, target] = [body(args[0]!), args[1]!];
    if (/^[A-Z]+-\d+$/.test(target)) {
      const id = await tiedTicketId(target);
      if (!existsSync(lastReadFile(id)))
        throw new Error(`run ticket.ts show ${target} first: edit replaces only a description you have read`);
      return withEditLock(async () => {
        const now = (
          await linear.gql<{ issue: { description: string | null } }>(
            'query Description($id: String!) { issue(id: $id) { description } }',
            { id },
          )
        ).issue.description;
        if ((now ?? '') !== readFileSync(lastReadFile(id), 'utf8'))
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
        remember(id, issueUpdate.issue.description);
        return `Replaced the description of ${target}.`;
      });
    }
    const found = await findComment(target);
    if (found.user?.name !== config.runnerUser)
      throw new Error(
        `comment ${found.id.slice(0, 8)} on ${found.issue.identifier} is not the runner's; reply in its thread with ticket.ts comment`,
      );
    if (found.body.startsWith('**Runner:**'))
      throw new Error(
        `comment ${found.id.slice(0, 8)} on ${found.issue.identifier} is the runner's status comment, which only the runner edits`,
      );
    await linear.editComment(found.id, text);
    return `Replaced comment ${found.id.slice(0, 8)} on ${found.issue.identifier}.`;
  }
  if (command === 'sub-issue') {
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
    const [title, description, priority] = [args[0]!.trim(), body(args[1]!), LINEAR_PRIORITY[args[2] ?? 'low']];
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
    await linear.setState(work.id, 'In Review');
    return `Moved ${work.key} to In Review.`;
  }
  if (command === 'done') {
    const key = args[0] ?? work.key;
    const id = await ticketOrSubIssueId(key);
    const comments = (await linear.comments(id)).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const lastOffer = comments.findLastIndex((c) => c.user?.name !== config.askAssignee && choiceOffered(c.body));
    if (lastOffer >= 0) {
      const handle = await linear.handle();
      const wholeHandle = new RegExp(`@${handle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-]|\\.\\w)`);
      if (!comments.slice(lastOffer).some((c) => c.user?.name === config.askAssignee || wholeHandle.test(c.body))) {
        throw new Error(
          `comment ${comments[lastOffer]!.id.slice(0, 8)} on ${key} leaves ${config.askAssignee} a choice ("${choiceOffered(comments[lastOffer]!.body)}") and no comment since mentions @${handle}; ask him with ticket.ts ask, then run done again`,
        );
      }
    }
    await linear.setState(id, 'Done', true);
    return `Moved ${key} to Done.${picturesDeleted(o.cwd)}`;
  }
  if (command === 'cancel') {
    const [key, reason] = args.length === 2 ? [args[0]!, body(args[1]!)] : [work.key, body(args[0]!)];
    const id = await ticketOrSubIssueId(key);
    await linear.comment(id, reason);
    await linear.setState(id, 'Canceled', true);
    return `Commented on ${key} and moved it to Canceled.`;
  }
  if (command === 'checkout') {
    await subIssueId(args[0]!);
    const repo = config.repos[work.repo];
    if (!repo) throw new Error(`${work.key} has no repo label, so there is nothing to check out`);
    const [dir, branch] = [`${work.dir}-${args[0]}`, `${work.branch}-${args[0]!.toLowerCase()}`];
    if (existsSync(dir)) return `${dir} already exists; use it as it is.`;
    let fellBack = '';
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
    const key = `${config.team}-\\d+`;
    const [title, text] = [
      args[0]!,
      body(args[1]!)
        .replace(new RegExp(`^Ignore ${key}\\n?`, 'gim'), '')
        .trimEnd(),
    ];
    const kindByKey = new Map<string, 'closes' | 'contributes'>();
    for (const named of issueLines(text)) {
      if (!new RegExp(`^${key}$`).test(named.key))
        throw new Error(
          `${named.key} is not in team ${config.team}; a PR names only ${config.team} issues on its Fixes and Part of lines`,
        );
      if (kindByKey.get(named.key) !== 'closes') kindByKey.set(named.key, named.kind);
    }
    if (!kindByKey.size)
      throw new Error(
        `the body names no issue on a \`Fixes <key>\` or \`Part of <key>\` line, so Linear would not show the PR`,
      );
    const tiedLinks = await Promise.all(
      [...kindByKey].map(async ([k, kind]) => ({ key: k, kind, id: await tiedTicketId(k) })),
    );
    if (/!\[[^\]]*\]\(\s*<?https:\/\/uploads\.linear\.app|<img[^>]*uploads\.linear\.app/i.test(withoutCode(text)))
      throw new Error(
        'the body shows an uploads.linear.app image, which GitHub cannot load, so pr edited nothing; use the line proof-media prints for the PR body',
      );
    const branch = execFileSync('git', ['branch', '--show-current'], { cwd: o.cwd, encoding: 'utf8' }).trim();
    if (!branch) throw new Error(`${o.cwd} has no branch checked out; check out the PR's branch and push it first`);
    const namedKeys = [branch, title, text].flatMap((s) =>
      [...s.matchAll(new RegExp(`(?<![a-z\\d])${key}(?!\\d)`, 'gi'))].map((m) => m[0].toUpperCase()),
    );
    const full = `${text}\n\n${[...new Set(namedKeys)].map((k) => `Ignore ${k}`).join('\n')}\n`;
    const origin = execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: o.cwd, encoding: 'utf8' }).trim();
    const ghPr = (subcommand: string, ...a: string[]) =>
      execFileSync('gh', ['pr', subcommand, '--repo', origin, ...a], {
        cwd: o.cwd,
        encoding: 'utf8',
        input: full,
        stdio: ['pipe', 'pipe', 'inherit'],
      }).trim();
    const [open] = JSON.parse(ghPr('list', '--head', branch, '--state', 'open', '--json', 'url,body')) as {
      url: string;
      body: string;
    }[];
    const dropped = [...new Set(issueLines(open?.body ?? '').map((named) => named.key))].filter(
      (k) => !kindByKey.has(k),
    );
    if (open && dropped.length && !flags.includes('--drop'))
      throw new Error(
        `${branch} is checked out here, and the body of its open PR ${open.url} names ${dropped.join(' and ')} on a Fixes or Part of line, which the new body drops, so pr edited nothing. If you meant another PR, run this where its branch is checked out. To drop ${dropped.join(' and ')} from this PR on purpose, run it again with --drop`,
      );
    const draft = flags.includes('--draft') ? ['--draft'] : [];
    const url = open
      ? (ghPr('edit', open.url, '--title', title, '--body-file', '-'), open.url)
      : ghPr('create', ...draft, '--head', branch, '--title', title, '--body-file', '-')
          .split('\n')
          .at(-1)!;
    for (const { id, kind } of tiedLinks) {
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
    const linked = tiedLinks.map(({ key: k, kind }) => `${k} (${kind})`);
    return `${open ? 'Edited' : 'Opened'} ${url}, linked to ${linked.join(' and ')} by the runner, so no one is assigned.`;
  }
  if (command === 'label') {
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
