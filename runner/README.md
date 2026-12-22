# Job runner

The job runner starts a Pi lead for each Linear issue delegated to its app user that is in `Todo` or a started state, and wakes it on any event that is not its own. The lead does the rest: it builds, opens small PRs, gets each one reviewed by a separate Pi session, merges after CI (or, in a repo with `merge: false`, asks you to merge), asks you on the ticket, and closes the ticket. An ask mentions you, so it lands in your Linear Inbox. The runner is one TypeScript file with no dependencies, plus two commands for leads: `screen-lock` and `ticket.ts`. It is not part of the Pi package, and `npm pack` leaves it out.

## What the runner does

The runner keeps process only where a stopped or absent model cannot act for itself. Two moves decide a ticket:

1. **Start or resume the lead** on any event since its last start.
2. **Ask you** when the lead stopped with nothing handed in and no ask is open: one comment that mentions you.

Around those two moves the runner makes 27 kinds of write and process start, across Linear, tmux, the disk and an optional health check. The [mechanism ledger](#mechanism-ledger) lists each one, the PR that added it, and how often it has fired.

Linear is an event log. An event is anything in Linear on the ticket or its sub-issues: a comment, a state, delegate, assignee, label, title or description change. Only events by someone other than `runnerUser` count, and not those of integrations such as GitHub or Slack. Leads post with the runner's token, so the runner's own moves and its leads' never wake anyone.

### Event flow

Linear tells the runner about a change through a webhook, so the runner acts within seconds without polling. A backup poll catches anything the webhook missed.

```text
Linear webhook (Issue, Comment) -> POST 127.0.0.1:8787/linear
  bad Linear-Signature, or webhookTimestamp over 60 s off -> 401
  else 200 at once, then the work:
    the issue id (an Issue's own id, a Comment's issueId) -> the open ticket it is, whose sub-issue it is, or that it blocks
    not a ticket delegated to runnerUser                  -> nothing
    its lead is running -> the per-ticket read below, for that ticket only: pass the event to the lead
    no lead is running  -> the event rule below for every ticket, in queue order, so a start goes to the head of the queue
backup poll every 10 minutes: the same rule for every ticket, plus
  "missed: KEY <time> <event>" for each event no webhook had delivered; a poll that succeeded then pings pingUrl, if set
heartbeat every 30 s: the stall check on live leads and running.json; a lead gone from running.json starts the rule for every ticket,
  so a lead that stopped gets its ask, and the head of the queue its slot, within 30 s; no other Linear calls unless it nudges or investigates
```

All passes run one at a time. With `pingUrl` set, a healthchecks.io check expects a ping every 10 minutes, after each backup poll that succeeds, or after each poll with no webhook. When the runner hangs, crashes or keeps failing, the pings stop and healthchecks.io emails you. A ping that fails or takes over 10 s logs one line, and the runner carries on. Linear retries a failed delivery after 1 minute, 1 hour and 6 hours. A retry runs the pass again and changes nothing, since every pass is idempotent: it starts a lead only on events since the last start. Linear sends a label added to or removed from an issue as an Issue update; its IssueLabel events are about the label itself and carry no issue, so the runner ignores them. An event from before the runner started is never called missed.

With no `webhookSecretCommand`, the runner runs no server and polls every `pollSeconds`, stall check included, as before.

### The ack

When an event by a person lands, by webhook or poll, the runner acks it within seconds, once per event:

- a comment gets a 👀 reaction (`reactionCreate`, emoji `eyes`). The runner skips a comment that already has its 👀, so webhook retries, the backup poll and restarts never add a second.
- an event that is not a comment, such as a delegation, gets the status comment update when the lead starts.
- when a limit, a blocker or a `Start at:` line holds the start, the runner also replies "Seen. Waiting to start: <reason>" once.

### Events for a running lead

When a person acts on a ticket whose lead is live, the runner types the event into the lead's pane, as the stall nudge does, but with no Escape. Pi queues a message typed during a step as a steering message and hands it over once that step's tools finish, so the current tool keeps running. Each message is one line:

```text
Linear event on ALE-1 while you run, on the ticket: Alex commented: Go with plan B. (<comment link>). Read it and act on it.
```

It names where the event happened (the ticket or a sub-issue), who did what, and a comment's text, cut at 1500 characters, with its link. An event counts as seen only when its message shows up as a user message in the lead's session log, which Pi writes when it hands the message to the model. Then the runner moves the ticket's `seen` time past it: webhook retries and the backup poll do not type it again, and it does not start the lead again after the lead exits. Until then the runner retypes it at most once a minute, so a message a dialog swallowed is not lost, and a lead that exits before it gets the message is started with it, as for any event. The status comment says "Passed to the running lead"; the 👀 stays the ack. While `.runner/takeover` or `.runner/held` exists, the runner types nothing, and the event starts the lead after it exits.

```text
each pass, per open ticket delegated to runnerUser (Todo, or a started state such as In Progress or In Review):
  lead live in tmux            -> leave it; nudge it, then start an investigator, if it went quiet
  Todo, any event, a Canceled "blocked by" issue
                               -> comment, mentioning Alex: "blocker <link> was canceled", once; wait while an ask is open;
                                  his answer starts the lead
  Todo, any event, a "blocked by" issue not Done
                               -> wait; reply "Seen. Waiting to start: blocked by <link>" once
  Todo, any event, a `Start at:` line whose time has not come, or that is not a time
                               -> wait; reply "Seen. Waiting to start: scheduled to start at <time>" once
  any event since its start    -> start the lead; its start message lists the events, and it judges what they mean
                                  if a limit blocks the start: reply "Seen. Waiting to start: <reason>" once
  no event, open ask           -> wait
  Todo, no event, no open ask  -> being back in Todo counts as an event: the Todo rules above hold it, or its lead starts once,
                                  since the start moves it to In Progress
  started, no event, no open ask
                               -> comment, mentioning Alex: "the lead stopped with nothing handed in"
order: the highest Linear priority first, then the ticket whose oldest unseen event is oldest
```

The start rule reads one fact per ticket: `seen`, the time up to which the lead has seen every event. It lives in one state file per ticket, `<worktreeRoot>/.state/KEY.json`, never inside a folder the runner may have refused, and the runner writes it whole or not at all (temp file, flush, rename). A start sets `seen` to the time its pass began reading Linear, or the newest event it starts the lead with if that is later, and `dir` to the lead's folder; the heartbeat counts from it. Not the time the launch ends: a comment posted during a slow checkout, such as the repo lead's first one after a no-repo lead adds the label, then stays new, so the next pass types it into the lead and puts its 👀 on it ([ALE-783](https://linear.app/aaalexliu/issue/ALE-783)). A state whose `dir` is another folder reads as no state, so a lead's first start in a new folder gets every event since the ticket was filed. A failed start and an event a live lead's log shows also move it, so only a new event retries a failed start. The stall check adds `stall` to the same file. In all the runner keeps 27 facts: 13 files, 1 tmux option, 5 marks in Linear and 8 in memory; the [mechanism ledger](#mechanism-ledger) lists them.

A corrupt state file, or a missing one where a lead has run (the worktree has `.runner/session-id`), means the runner cannot tell which events the lead saw. It writes a fresh state whose `seen` is now, so no old event starts a lead. With nothing new, the next move on a started ticket asks you, "the runner lost its state (<file> is corrupt), so it counts only events from now", and your reply is a new event that starts the lead: the ticket is not stranded. A crash between the reset and the ask still ends in an ask, the usual "the lead stopped with nothing handed in". A live lead keeps running; if it exits with nothing new, that usual ask follows. A Todo ticket needs no event to start, so a lost state changes nothing for it: it waits for what holds it, then starts once, and its lead reads the ticket's comments. A runner from before the state file kept the start in `<worktree>/.runner/started`; with no state file, the runner reads `seen` from it, and the next lead start deletes it along with the older `.runner/passed` and `.runner/stall.json`. It does not read `passed`, `stall.json` or `<worktreeRoot>/.attempts/KEY`: at the switch, an event an older runner passed to a live lead may start that lead once more after it exits, a quiet lead may get one more nudge, and a refused start is tried once more. On 2026-11-17 alex-m1 had no `passed` or `.attempts` file and one `stall.json`.

The runner moves a `Todo` ticket to `In Progress` in one write before it records the start. That move is the runner's own, so it is no event: a crash before the start is recorded starts the lead once more on the same events, never in a loop. On a ticket's first start, the session id is written a moment before the state, so a crash in between gets the missing-state ask instead.

### Reading Linear

What Linear showed on 2026-11-16, and what the runner does with it:

- Each history entry names its actor (`actor`, a user; leads and the runner share one app user). An integration's own entry has `botActor` set instead, such as the GitHub link a PR adds.
- When a PR opens, the GitHub integration moves the ticket to In Review and assigns it, but Linear credits those entries to the PR author, a person, with no bot mark. Their only tell is that they land within a second after the integration's link entry. The runner drops a state or assignee change within 2 s after an integration's link entry on the same issue; any other change by a person still counts.
- Comments are not in history; the runner reads both. A comment with `botActor`, or with no user, is an integration's.
- History, comments and children all come newest first. The runner pages back through comments and history until it passes the lead's last start, so a busy ticket cannot hide an event past the first page of 25.
- A comment does not move an issue's `updatedAt`, and a change on a sub-issue does not move its parent's. So the list query fetches, for the ticket and each sub-issue, `updatedAt` and the newest comment. When none of them is newer than the lead's last start, or than the last read that found no events, the runner skips the per-ticket read. A live lead costs no per-ticket read either.

The runner and every lead share the app user's Linear budgets: 5,000 requests and 2,000,000 complexity points an hour. One poll is one list query of about 200 points, most of it each ticket's "blocked by" relations (21 points without them on 13 tickets), plus, for each ticket that changed, one read of about 310 points per changed issue in it. Complexity grows with each page size asked for, so the read asks only for the ticket and sub-issues that changed, 25 entries a page; asking for all 100 sub-issues at 50 a page cost 1,236 points. On a 429 the runner waits as long as `Retry-After` says, logs it, and tries again.

A live lead belongs to the lead: the runner never starts, restarts or kills it. Events reach it when you attach and type, or after it exits, since the next start lists them.

The lead's heartbeat is the newest write to any Pi session log in the session folder of its worktree or of a sibling worktree named `<worktree>-<sub-issue key>` (`~/.pi/agent/sessions/<encoded path>/`). Pi files each session under its cwd, so the lead and its subagents log to the worktree's folder, and sub-leads, which the lead prompt puts in `<worktree>-<sub-issue key>`, log to theirs. The investigator's folder (`.runner`) does not count. The runner reads the last message of each log written since the lead start: a tool call with no result yet, or a user message (other than the nudge) or tool result with no reply yet, is busy; anything else is idle. It reads every log, not only the newest, because `review.ts` reviewers log to the lead's folder too: on [ALE-501](https://linear.app/aaalexliu/issue/ALE-501) a reviewer that ended made the newest log idle, and the 5-minute limit fired on a lead still in its `bash` call. tmux redraws do not count; the subagent panel's "waiting" timer redraws forever.

```text
lead start .. quiet stretch 1 .. (lead may write) .. quiet stretch 2 .. quiet stretch 3
                  Escape + nudge                         investigator     nothing
```

A quiet stretch is `stallMinutes` with no write to any log and `toolQuietMinutes` with no write to a busy one. The runner counts stretches per lead run in the ticket's state file, and a new lead start resets the count. The first stretch gets Escape in the lead's pane (closing any selector, or stopping a hung tool or wait) and one nudge: check each subagent, take any finished result, close the ones that are done, then continue or end. The second, whether or not the lead wrote in between, starts one investigator: `pi -p` with [prompts/stall.md](prompts/stall.md) in the tmux session `KEY-stall`, on the lead model, run from `.runner` so its own log never counts as the lead's heartbeat. After that the runner does nothing more for that run. The investigator reads the lead's session, its subagents' panes and sessions, the ticket and the PRs, changes nothing, and posts its findings as one comment, asking you only if you must act. It takes no lead slot. Neither step happens while `.runner/takeover` or `.runner/held` exists.

The runner kills a ticket's tmux session only when it started that session (it tags each session it creates with the tmux option `@job-runner`), nobody holds it through `.runner/takeover` or `.runner/held`, and Linear, asked about that one ticket, says it is Done, Canceled, or no longer delegated to `runnerUser`. On any Linear error it leaves the session alone. Sessions started by a runner older than this tag are never reaped; stop them by hand with `tmux kill-session -t '=KEY'`.

A lead's background jobs outlive it. Pi runs each bash call in its own process group, so a dev server, a database or a test browser a lead starts with `&` or `nohup` survives the lead's exit and the tmux session's end, reparented to launchd. On 2026-12-15 such leftovers of Done tickets (next dev servers, pglite servers, Playwright and agent-browser processes up to 16 days old) held about 3.3 GB on alex-m1 and pushed swap past `maxSwapInsPerMinute`, which held up new leads ([ALE-1177](https://linear.app/aaalexliu/issue/ALE-1177)). So after the sessions, each full pass ([reap.ts](reap.ts)) kills with SIGKILL every process of this user whose working folder or command line is in a `job-<key>-*` checkout, a sub-lead's included, or in a scratch folder in `/tmp` named for a ticket (the config's `team` key, then its number: `/tmp/ale-1244-rr2` is ALE-1244 and `/tmp/ale1101` is ALE-1101, as [slowdown.ts](slowdown.ts) reads them), of a ticket that is not in its open list, has no live lead session, and has no `.runner/takeover` or `.runner/held`, once Linear, asked about that one ticket, says it is Done, Canceled or no longer delegated to `runnerUser`, as for sessions. A sub-issue, which nobody delegates, counts as closed once it is Done or Canceled or its parent is closed. It asks only about tickets with leftovers, so a pass with none costs no Linear call, and on a Linear error the processes stay. It logs `Stopped <pid>, left in <folder> after its ticket closed: <command>`. A full pass runs when the runner starts, within 30 s of a lead's exit, and every 10 minutes. It reads processes with `ps` and working folders with `lsof`, which prints real paths such as `/private/tmp/ale-1244-rr2`, and matches a command line that names either path. It reads `/tmp` itself, not `os.tmpdir()`, which on macOS is a `/var/folders` path. It finds a folder someone already deleted through the processes that still run in it, since `lsof` still prints the deleted path: `node --test` and `fake-r2.ts` ran 31 hours in a deleted `/private/tmp/ale1140-wt` ([ALE-1389](https://linear.app/aaalexliu/issue/ALE-1389)). It spares:

- any process with a terminal up its parent chain: a person's shell in the checkout, a live Pi and what its tools run;
- the runner and its own parents and children;
- tmux, whose server keeps the folder of the first session it ran, and OrbStack or Docker, which a `docker` call starts in its own folder and every session then shares.

SIGKILL, not SIGTERM: the ticket is closed, so nothing needs a clean exit, and a grace period would be one more timer. Other folders a lead makes outside its checkout, such as a reviewer's `git worktree add` in a `/tmp` folder whose name does not start with the ticket key, are not covered.

A ticket marked Done or Canceled, or with its delegate cleared, is no longer the runner's. `In Review` still is: Linear's GitHub link moves a ticket there when the lead opens its first PR, long before the work is done.

### Asks

An ask is a comment by the runner's user that opens with `**Needs @<your handle>:**`, which Linear turns into a mention, so the ask lands in your Inbox. Asks from before 2026-12-05 open with `**Needs Alex:**` and count too. It is open while no comment by `askAssignee` comes after it. The list query reads the newest of each, so each pass knows without reading history, which Linear writes late and merges.

The runner and `ticket.ts ask` post an ask as that one comment, opening it with your handle (your Linear `displayName`, looked up by `askAssignee`) in place of any lead-in the text has: a failed lookup or write posts nothing, and an open ask waits instead of getting a second. Once the comment posts, the ask also assigns you the ticket, so an assignment never reaches you without its ask, and you stay assigned only while an ask is open: once you answer, your comment starts the lead, and while a lead runs with no open ask the runner unassigns you. That also undoes an assign by Linear's GitHub link (see "Pull requests"). An assignee parks nothing. Why: you want an assignment, and its notification, only when something needs you ([ALE-1257](https://linear.app/aaalexliu/issue/ALE-1257)). From 2026-12-05 asks were a mention only ([ALE-769](https://linear.app/aaalexliu/issue/ALE-769)); they keep the mention, so the ask still lands in your Inbox.

A routine call never reaches you. Before a lead or the stall investigator asks you to pick between options, it starts a `judgment` subagent with fresh context on [prompts/judge.md](prompts/judge.md). The judge reads the ticket, its comments and the decision records they link, and picks an option with quoted evidence, unless its answer would reverse a logged decision, change what the ticket promised, spend money or access, or be costly to undo. A ruling goes on the ticket as a plain comment headed `**Judge's ruling:**`, and the lead goes on. Only a declined ruling becomes an ask, and the ask quotes why. Why: on 2026-12-05 a lead asked you to pick from three options after 3 review rounds, and its own pick followed a decision already logged on the ticket. An ask for something only you can do, such as a merge or a yes to text posted outside this Mac, skips the judge. `judge-fixtures/run routine` replays that question on a stub ticket and passes when the judge rules option 1. `judge-fixtures/run reverses` asks it with a Done when that names the missed lines, so every option breaks the decision or the Done when, and passes when the judge declines.

Your comment closes the ask and wakes the lead in the same Pi session, as any event does. Anything outside this Mac needs your explicit yes to the exact text. To stop the work instead, mark the ticket Done or Canceled, or clear its delegate.

### The lead

The runner starts `pi --session-id <uuid> @.runner/input.md` with [prompts/lead.md](prompts/lead.md) in a detached tmux session named for the ticket, in the ticket's worktree, or in a folder with no repo until the ticket has a repo label. `input.md` holds the ticket, the Linear ids the lead needs, the review model, the runner and prompts folders as absolute paths, and the events since its last start. Pi loads pstack-pi's `subagent-done.ts` without `PI_SUBAGENT_AUTO_EXIT`, so ending a turn does not end the session: the lead can wait for its own subagents, such as a reviewer started with the `subagent` tool. It exits when it calls `subagent_done`, once its ending is in place: the last PR merged and the ticket Done, the report posted and the ticket Done, or an ask posted with nothing left running.

Right after its start note, the lead files its plan as sub-issues of the ticket with `ticket.ts sub-issue`, one per piece it can verify alone, each with a goal and a Done when. You see the plan, its progress and any replan in Linear, and a comment on a sub-issue wakes the lead like any event on the ticket. Each PR says `Fixes <sub-issue key>` and `Part of KEY`, and the last also `Fixes KEY`; the lead closes each sub-issue with `ticket.ts done` when its PR merges, and cancels a dropped one with `ticket.ts cancel` and a reason. Sub-issues are the lead's records: the runner never schedules, starts or delegates them. Work the lead finds that is not its ticket's, such as a flaky test or a problem a review finding names but the change did not cause, it files with `ticket.ts follow-up`: a Todo ticket of its own, delegated to the runner, which starts it in its turn in [the queue](#the-queue). Leads used to file these in Backlog with no delegate, and each one waited for you to move it. The lead does a sub-issue itself or hands it to a sub-lead: it makes a checkout and branch at `<checkout>-<sub-issue key>` with `ticket.ts checkout`, then calls `subagent` with the bundled [`sub-lead`](../additions/agents/sub-lead.md) agent, that path as `cwd`, and its own model. The sub-lead follows this prompt's Build, PRs and merge gate sections for its sub-issue and opens its own PR. It exits when its turn ends, so it blocks on every wait, and the lead checks the sub-issue's PR merged, resuming the sub-lead with `subagent_resume` if not. That is two levels at most, enforced by Pi, not only the prompt. A `sub-lead` child gets `PI_DENY_TOOLS` with every spawning tool; a `pi -p` it runs from bash inherits it. [tests/pi/depth.test.mjs](../tests/pi/depth.test.mjs) proves this in a real Pi. A child that clears those variables on purpose could still start a full Pi; only the prompt stops that. The lead stays in the ticket's repo, except that an agent-tooling ticket may touch pstack-pi, agent-memory and dotfiles.

The launch script drops every `PI_*` and `PSTACK_*` variable the tmux server holds from another session, digits in names included, keeping only `PI_AUTH_PROFILE`, `PI_CODING_AGENT_DIR` and, when set, `JOB_RUNNER_CONFIG`. It runs `linearTokenCommand` itself and exports the token as `LINEAR_TOKEN`, so the token never lands on disk and the lead posts to Linear as the runner's app user. With `ghTokenCommand` set, it exports `GH_TOKEN` the same way; otherwise `gh` uses the host's login. It mirrors the unsets and exports into the tmux session with `tmux set-environment`, so windows the lead's subagents open get the same environment. For a repo with `merge: false` it exports `JOB_RUNNER_NO_MERGE=1`, and for any other repo it unsets it, mirrored the same way, so subagents and sub-leads match the lead. While it is set, pstack's bash guard ([search-guard.ts](../extensions/pstack/search-guard.ts)) refuses `gh pr merge` and a `gh api` call that merges a PR, and tells the agent to ask you to merge instead. If a token command fails, the script writes `.runner/start-failed`, which names the command and its exit code and holds the last 4,000 bytes of its stderr, never its output, and exits before Pi starts. GitHub and Linear token prefixes and any run of 32 or more token characters in that stderr read `[redacted]`, in case a helper echoes a secret. The pane closes with it, so that file is what is left to read. The runner's next ask quotes it, and the next start deletes it. Why: on 2026-11-25 the ALE-240 lead exited twice within a second because `gh auth token` failed, and the ask said only "the lead stopped with nothing handed in". The lead reaches Linear through `runner/ticket.ts`, and GitHub with `gh`; the prompt forbids `gh auth switch`, `gh auth login` and `gh auth setup-git`.

### The ticket command

The lead reaches Linear only through [ticket.ts](ticket.ts), run in its worktree:

```text
ticket.ts show              the ticket, its assignee, its sub-issues, and its comments oldest first, in local time
ticket.ts show <KEY>        the same for a tied ticket (below), so a sub-lead can read its own sub-issue
ticket.ts comment <file> [KEY | ID]  post a comment on the ticket, or on the sub-issue whose checkout it runs in;
                            with KEY, on that tied ticket; with a comment ID (the full id, its first
                            8 characters, or a Linear link ending in #comment-<id>), a reply in that comment's thread
                            on the ticket or sub-issue that holds it
ticket.ts edit <file> <KEY | ID>  replace the description of a tied ticket (below), or the body of a comment the
                            runner posted on the ticket or a sub-issue (ID as for comment). It assigns no one: leads used the
                            linear-personal MCP for this, which writes as you and assigned you the issue. It replaces
                            only a description the agent read with show KEY, and refuses, writing nothing, when the
                            description changed since (see below)
ticket.ts sub-issue <title> <file>  file a sub-issue in the ticket's team and project, with the file as its
                            description, not delegated and not assigned; print its key. A sub-issue with that
                            title already filed prints its key and files none, so a rerun after a crash is safe
ticket.ts follow-up <title> <file> [urgent|high|medium|low] [repo label]
                            file work that is not this ticket's as a Todo ticket delegated to the runner, with the file as
                            its description, and link it to the ticket as related; print its key and link. Low unless a
                            priority is named. It gets the ticket's repo label and project, or the named repo label and no
                            project; a repo's folder names its label. A ticket with that title already open prints its key and files none
ticket.ts in-review         move the ticket to In Review, for a Done when that ends with your check; keeps the assignee
ticket.ts done [KEY]        move the ticket, or one of its sub-issues, to Done and unassign it. It refuses, naming the
                            comment, while a comment leaves you a choice ("your call", "say if you want", "option, not
                            built") and no comment from it on mentions you or is yours
ticket.ts cancel [KEY] <file>  comment the reason on the ticket or one of its sub-issues, then move it to Canceled and unassign it
ticket.ts ask <file>        post the ask as a comment that opens with **Needs @<askAssignee's handle>:**,
                            a mention, then assign you the ticket
ticket.ts checkout <KEY>    make a sub-lead's checkout at <lead's checkout>-<KEY> on branch <lead's branch>-<key>:
                            a copy-on-write copy of the lead's, or a linked worktree while copies are off or
                            when the lead's checkout is itself a linked worktree
ticket.ts pr <title> <file>  open a PR from the branch checked out here with the file as its body, or replace the
                            title and body of its open PR, then link it to each tied ticket a `Fixes` (closes) or
                            `Part of` (contributes) line names, as the runner. It adds an `Ignore <key>` line for
                            each key the branch, title and body name, so Linear's GitHub link does not link the PR
                            (see "Pull requests" below); a body with neither line opens nothing
```

### Pull requests

`gh` runs as you, so a PR a lead opens is yours on GitHub. When a PR's branch, title, or a magic word such as `Fixes` or `Part of` in its body names an unassigned issue, Linear's GitHub link links the PR and assigns the issue to the PR author, you; its docs name no setting that turns this off. Every lead PR named its sub-issue and ticket that way, so you were assigned each one, 236 times from Dec 14 to 16 ([ALE-1257](https://linear.app/aaalexliu/issue/ALE-1257)). `ticket.ts pr` stops it at the source: an `Ignore <key>` line in the body stops Linear linking that key, even with the key in the branch and on a `Fixes` line, and the link `ticket.ts pr` then makes through the API as the runner's app assigns no one. Probes [ALE-1260](https://linear.app/aaalexliu/issue/ALE-1260) and [ALE-1261](https://linear.app/aaalexliu/issue/ALE-1261) showed both on 2026-12-16. Linear still moves the issue as the PR changes, such as to In Review when a draft turns ready ([ALE-1259](https://linear.app/aaalexliu/issue/ALE-1259)). pstack's bash guard refuses `gh pr create`, and a `gh pr edit` that sets the title or body, in a lead's session (`JOB_RUNNER_HEAVY_SLOT` set), and names `ticket.ts pr` instead.

A tied ticket is the ticket, one of its sub-issues, a ticket a Linear relation links to it either way (each `follow-up` is one), or a key its description names. `show`, `comment` and `edit` reach only those, so a lead can note a result on a follow-up it filed or a ticket its body names, fix a mistake in a follow-up's description, or update its own row in a ticket its body names, as the runner's app user and not as you, and still cannot write to the rest of the team. Why `edit` too: leads found wrong counts in follow-ups they had just filed and could only post a correction beside them, and a coordination ticket asked each lead to tick its row in that ticket's description ([ALE-1221](https://linear.app/aaalexliu/issue/ALE-1221)). To reach another running lead's ticket, link the two in Linear first.

`edit` replaces the whole description, so a line someone changed after the agent read it would be lost. `show` keeps the description it printed under `.runner/seen/` in the lead's checkout, one folder per Pi session (`$PI_SESSION_FILE`), and `edit` refuses until the agent has read the description that way, and when Linear's copy differs from the one kept. The agent then reads it again and redoes its edit. A lock makes two edits at once take turns between that check and the write: every lead runs on one Mac, and `edit` holds an exclusive SQLite transaction on `$TMPDIR/job-runner-edits.sqlite`, which the system drops when its process dies, so a killed edit leaves no lock behind. One lock serves every issue, since an edit takes a second. After a write, `edit` keeps the description as Linear stored it. Why: several leads update their own rows in one coordination ticket's description, and the last whole-description write would drop the others' rows ([ALE-1221](https://linear.app/aaalexliu/issue/ALE-1221)).

It finds its ticket in `.runner/work.json`, which the launch writes, in the folder it runs in or the nearest one above. A sub-lead's checkout is the lead's path plus `-<sub-issue key>`, so each folder also tries the folders its name extends. When none of those holds one, as in a second worktree or `/tmp`, it searches the same way from the folder the calling Pi session started in, the `cwd` in the header of `$PI_SESSION_FILE`; the runner starts each lead and sub-lead in its own checkout, so a sub-lead still finds its sub-issue. `review.ts` finds its ticket the same way. It reads the runner's config and calls Linear through the runner's own client, so it shares the token command, the 429 wait and `ask`. A `<file>` of `-` reads standard input. It checks its arguments and file before it calls Linear, and a usage error exits 64. The fake-Linear tests in `runner.test.ts` cover each command.

### The merge gate lives in the lead prompt

[prompts/lead.md](prompts/lead.md) tells the lead to open small PRs, its own one at a time, each saying `Fixes <sub-issue key>` and `Part of KEY`, and the last also `Fixes KEY`; run `.agents/verify`; get a review from a separate Pi session with fresh context through `runner/review.ts`; fix caused must-fixes and file the other findings a user would notice as one Low follow-up; after 3 must-fix rounds on one PR cut the failing part out or redo the piece; and merge only after CI passes and the latest review names the head commit with `verdict: clean`. A change that first runs for real only after merge, such as a CI workflow or deploy config, gets checked against the vendor's schema or dry run when one exists, names that first run in its PR body, and has the lead watch that run after merging, fixing or reverting if it fails. After its last PR merges, the lead moves the ticket to Done itself, so it does not depend on Linear's GitHub link.

In a repo with `merge: false`, the lead does all of that but never merges. Once CI passes and the latest review is clean on the head, it asks you to merge with `ticket.ts ask`: the PR link, the review verdict, and "comment here once merged", since a merge on GitHub is an integration event and wakes no lead. It leaves the ticket In Review and exits, and your comment starts it for the next PR. The start message tells the lead this, and the lead puts it in each sub-lead's brief; a sub-lead ends its turn with its PR ready.

The reviewer follows [prompts/review.md](prompts/review.md). It reruns the proof in the PR body; a missing or failing proof is must-fix only for the main thing the goal promises. A finding is must-fix only when someone would hit it in real use and it shows, saves or sends something wrong, loses data, opens a security hole, or breaks the main promise or something that worked. Everything else is listed and never holds the merge. Why: `review.md` used to give no bar for must-fix and named proof mismatches as always must-fix, so on 2026-12-22 one ticket took 24 rounds, and 6 of its 29 must-fix findings showed or saved wrong figures ([ALE-1652](https://linear.app/aaalexliu/issue/ALE-1652)). It posts its own record on the PR with `gh pr review --comment` (GitHub refuses an approval from the PR's author). Its first lines are `runner-review v1`, `verdict`, `caused_must_fix`, `head`, `round`, `trigger` (`first`, `fix`, `cut` or `rebase onto <full base sha>`), `agent`, `model`, `session_id`, `session_path`, `session_title` and `asked_by`, one per line; the findings follow as JSON.

A lead hosts each proof image and video with `runner/proof-media KEY FILE...`. Through the runner's Linear app it uploads each file (Linear's `fileUpload`, then a PUT of the bytes) and attaches it to ticket KEY, so proof stays on the ticket and nothing reaches GitHub. It prints, per file, a Markdown line (an image tag for an image, a link for anything else). A reviewer on this Mac opens them with `runner/proof-media fetch PR_URL`, from any folder: it reads the PR body with `gh`, downloads each `uploads.linear.app` link to a new temp folder with the runner's Linear token from `linearTokenCommand`, and prints each file's HTTP status, path and `file` type, exiting 1 when any link did not download. Why one command: `proof-media` used to print a `curl` line per file, leads left it out of the PR body, and each reviewer rebuilt it from the source, about a minute a round ([ALE-864](https://linear.app/aaalexliu/issue/ALE-864)). Why Linear: pushing each proof commit to `refs/proof/<key>/<commit>` on GitHub, the path before, left 258 refs in one repo, and Alex wants proof off GitHub ([ALE-1516](https://linear.app/aaalexliu/issue/ALE-1516)). [ALE-864](https://linear.app/aaalexliu/issue/ALE-864) had rejected Linear because plain curl of an `uploads.linear.app` link gives 401; on 2026-12-20 an 11 KB MP4 uploaded with the runner's token came back 200 with matching bytes when curl sent that token as `Authorization: Bearer`. Cost: a reader of a public PR (pstack-pi, bao-browser) needs a Linear login to open its proof. Proof older than ALE-1516 stays on GitHub, and its pasted fetch commands still work. `review.md` tells the reviewer to run `proof-media fetch`, look at an MP4 through `ffmpeg` frames, and count proof it cannot fetch as missing. `runner/proof-media.test.ts` proves, against a fake Linear, that storage receives each file's exact bytes with its content type, each lands on the ticket as an attachment, the printed lines name each upload, a missing file uploads nothing, and an upload storage refuses is not attached; and that `fetch` saves an image's and an MP4's exact bytes from a PR body, and exits nonzero naming a link that did not download.

After 3 must-fix rounds on a PR, `review.ts` starts no reviewer and exits 1. The lead asks a Fable judge whether to keep the approach ([prompts/judge.md](prompts/judge.md), "After the third must-fix round"). To keep it, the lead takes the failing part out, files it as a sub-issue, and gets one `--trigger cut` round, which checks only that the part is gone and the rest works. To redo it, the lead closes the PR and builds the piece another way. When the `cut` round fails, or a redone PR reaches the limit too, the work dies: the lead closes the PR, cancels its ticket, and files an Urgent `Fire:` ticket that a Fable lead takes. That lead follows [prompts/fire.md](prompts/fire.md): it finds the root cause and the check or prompt line that prevents it, and asks Alex whether to build it, so the report waits in his Inbox. Nothing retries the work, so it cannot loop (Alex, 2026-12-22). A PR whose latest record is clean can still get a round, such as after a rebase. Why a refusal and not only a prompt line: the prompt said to stop after 3 rounds, and from Dec 21 to 22, 16 of 43 PRs went past it.

`review.ts <pr> --round <n> --trigger first|fix|rebase|cut` fills the facts the lead used to type into the reviewer's task. It reads the PR head from GitHub, and the merge base with the base branch. GitHub's PR shows a push a few seconds after `git push` returns, so when the caller's checkout has the PR's repo as `origin` and holds the PR's branch, it first polls until GitHub shows that branch's tip as the head, and after a minute refuses, exiting 1 with both commits and no reviewer started. Why: on [ALE-290](https://linear.app/aaalexliu/issue/ALE-290) rounds asked for right after a push reviewed the old head and cost a round each. It takes `asked_by` from `$PI_SESSION_ID`, and the ticket's key, title, description and review model from `.runner/work.json`, found as `ticket.ts` finds it. When a `Fixes` line in the PR body names a sub-issue of the ticket, it reads the ticket's sub-issues from Linear and makes that sub-issue the reviewer's goal, with the ticket and its other open sub-issues as context only, so the first PRs of a planned ticket are not judged on work a later sub-issue owns. Otherwise the ticket is the goal. Before any reviewer starts, it refuses a PR body without exactly one `Repro:` line outside code fences, exiting 1: a bug-fix PR says `Repro: <sha>`, which must name a commit of the PR before its last, or, when the failure is already on the base, the base tip or an ancestor of it (GitHub's compare says `identical` or `ahead`); any other PR says `Repro: none`. It hands that commit to the reviewer, so a lead that forgot the red commit learns it in seconds, not after a round. It also refuses, exiting 1, a PR whose body, the files it changes since the merge base (as they are at the head), or any local file a word of the body names (an absolute, `~/` or relative path, a relative one from the checkout root or a folder the body names, such as a `/tmp` script, but not the runner's own `.runner` files) hold the lead's checkout path, plain or under `~` or `$HOME`. The reviewer reruns each proof command unchanged in its own `git worktree add --detach` of the head, where that path reads the lead's files, not the head's. Why: on [ALE-843](https://linear.app/aaalexliu/issue/ALE-843) and [ALE-722](https://linear.app/aaalexliu/issue/ALE-722) such proofs made reviewers copy and repoint the script, or judge the PR from its pasted output ([ALE-849](https://linear.app/aaalexliu/issue/ALE-849)). It skips files the PR leaves alone: in accountingsi-wiki an upload log on `main` records each lead's checkout, and searching the whole head tree refused every PR there ([ALE-897](https://linear.app/aaalexliu/issue/ALE-897)). It starts `pi -p` with a new session id, `--name "review KEY PR <n> round <r>"`, the review model, `--exclude-tools codemode` and `review.md`, with `runner/` first on `PATH`, and waits. The reviewer gets no codemode because it reads every line of each diff, so a script filters nothing for it, and `gpt-6.1-sol` reviewers batched many diffs into one script result, passed its 10,000-token cap, lost the middle and read the diffs again: 68 of 534 reviewer sessions from Dec 14 to Dec 20 ([ALE-265](https://linear.app/aaalexliu/issue/ALE-265)). Other sessions keep codemode ([ALE-31](https://linear.app/aaalexliu/issue/ALE-31)). A PR's proof that calls `vm-slot` or `screen-lock` by bare name then runs as written in the reviewer's shell. The reviewer runs in its own process session and writes to a log file, so a lead's `bash` timeout, which kills its call's process group, ends only the wait. A file per PR head and round under `$TMPDIR/job-runner-reviews` names the reviewer, so a second call for the same head and round waits on it, or reads its record if it already posted; only a reviewer that ended with no record, or a wrong one, lets that call start a new reviewer. A higher round on the same head starts its own reviewer, so a fix that changes no code, such as a PR body edit, still gets a fresh round. Then it finds the record with that `session_id` on the PR, checks that its `head`, `round`, `trigger` and `asked_by` match what it asked for, and prints it. It exits 0 on `verdict: clean`, 2 on `must-fix`, and 1 when the record is missing or does not match, with what the reviewer said. `runner/review.test.ts` proves the record's `head` is the PR head, that a round asked for before GitHub shows the push reviews the pushed tip, that the reviewer's shell finds the runner's `vm-slot` and `screen-lock`, which goal the reviewer gets, that a PR body without a valid `Repro:` line starts no reviewer, that a proof naming the lead's checkout starts none either, and that a round outlives a killed caller, against a fake `gh`, `pi` and Linear.

The runner enforces none of this, except that no agent under a `merge: false` repo's lead can run `gh pr merge`. That guard catches a lead that forgets the rule; it is no sandbox, since a `git push` to the base branch would still get through, and only branch protection stops that. The audit prompt checks the rest after the fact.

## The audit

To audit, delegate a ticket whose description says `Follow <prompts>/audit.md` (the lead gets the prompts folder in its start message) and names the repos, for example `Repos: owner/web-app`.

[prompts/audit.md](prompts/audit.md) has the lead list merged PRs on `job/` branches or naming a ticket (flagging a `job/` PR that names none), with the exact `gh` and Linear queries, and flag each one where:

- no `runner-review` record exists, or the newest one came after `mergedAt`;
- the record's `head` is not the merged head commit;
- `caused_must_fix` is above 0;
- the record does not trace to a separate review session: `session_id` equals `asked_by`, or the file at `session_path` is missing, has another id, or is not a review of this PR's head (lead and reviewer share a `gh` login, so this is not proof of who posted);
- a check on the merged head was not green as of `mergedAt`, from timestamped check runs and statuses, or green cannot be proven.

It pages through the window and says when coverage is incomplete.

It posts a report comment on its ticket and moves it to Done, or, if something is flagged, leaves it open and asks you. If flags repeat, add enforcement in GitHub (required checks, a required review from a bot identity), not in the runner.

A routine can file this audit as a ticket on a schedule; see `routines` below.

## The model

[model/Ticket.tla](model/Ticket.tla) is a TLC model of one ticket under the runner. `nextMove()` in `runner.ts` is its `StartsLead` and `Ask` guards: start on an event, else wait on an open ask, else ask Alex.

| Config | Result |
| --- | --- |
| [model/Ticket.cfg](model/Ticket.cfg) | `NoSpin`, `OneAskPerWait` and no deadlock hold. 15 states. |
| [model/TicketSpin.cfg](model/TicketSpin.cfg) | Without the event check, `NoSpin` breaks in 3 steps: the runner restarts a lead with nothing new. |
| [model/TicketAskTwice.cfg](model/TicketAskTwice.cfg) | Without the open-ask check, `OneAskPerWait` breaks in 4 steps: the runner asks again while its ask is open, as in [#109](https://github.com/aaalexliu/pstack-pi/pull/109). |

Draw the charts with the statechart skill:

```sh
statechart runner/model/Ticket.tla --config runner/model/Ticket.cfg --view runner/model/view-ticket.ts --out /tmp/ticket
```

The model leaves out:

- the stall check, lead slots, swap-ins and `running.json`;
- the kinds of event, which it folds into one `event` flag; a ticket back in Todo keeps that flag up until a start moves it to In Progress, so that start is no spin;
- PRs, review, CI and merge, which the runner no longer touches; the audit prompt covers them;
- a ticket you close or take back while the lead runs;
- the launch failing, which asks Alex like a stopped lead;
- the assignee, which no step reads; an ask sets it, and the runner clears it while a lead runs with no open ask.

## Shared resources

Before it starts a lead, the runner checks these limits, and logs once why it waits:

- At most `maxLeads` leads, sub-leads and reviewers run at once, so a lead with three sub-leads holds four slots. A lead holds its slot while its tmux session lives, including while it waits on CI. A sub-lead holds one while a pane in its lead's session has the sub-lead's checkout, `<lead worktree>-<KEY>`, as its folder (`tmux list-panes -a`). The sub-lead's own subagents share that folder, so it counts once, and the lead's scouts and other subagents run in the lead's folder and hold none. A `review.ts` reviewer holds one while its round file in `$TMPDIR/job-runner-reviews` names a live pid and its Pi session log, written in the last `toolQuietMinutes`, does not end on its answer. The pid alone is not enough: alex-m1 used about 15,000 pids a minute on 2026-12-17, so a dead reviewer's pid soon names another process. `review.ts` checks the pid's start time with `ps`, but in the runner that would be one more process. Why: on 2026-12-17 at 7:17 PM, with `maxLeads` 4, four leads ran with 5 sub-leads and 2 reviewers beside them, since only the leads' tmux sessions held slots ([ALE-1378](https://linear.app/aaalexliu/issue/ALE-1378)). The heartbeat starts a pass at once only when a lead leaves, so a slot a sub-lead or reviewer frees goes to the queue at the next pass: the next webhook, a lead's exit, or the 10-minute backup poll.
- No lead starts while `/tmp/runner-backpressure` exists (`JOB_RUNNER_BACKPRESSURE` names another file), and the wait reason quotes its first line. While it exists, `heavy-slot` gives no new grant, and pstack's bash guard stops a lead starting `next dev`, Playwright, `ffmpeg` or a sub-lead; a lead's checkout runs one `next dev` at any time ([ALE-1377](https://linear.app/aaalexliu/issue/ALE-1377)). The [slowdown monitor](#the-slowdown-monitor) keeps that file while the Mac is slowed down.
- On macOS, no lead starts while more than 8,192 MB of swap is in use, and while more than 4,096 MB is, a pass starts at most one lead. The runner reads `sysctl -n vm.swapusage` before each start, never once for a whole pass. Why: on 2026-12-17 the runner read swap-ins with `vm_stat -c 2 10` once for a pass, those 10 s were calm, and it started 3 leads in 2 seconds with 11.5 GB of swap in use. Swap then reached 13.8 of 14.3 GB, with 820,000 to 1.35 million pages a minute swapped back in ([ALE-1371](https://linear.app/aaalexliu/issue/ALE-1371)). Swapping is what slowed builds on alex-m1: on 2026-11-29 `npm run build:desktop` took 8 to 25 s while swap-ins ran under 60,000 pages a minute, and 199 s at about 400,000. Neither free memory nor load told those apart: `memory_pressure -Q` read 21 to 25% free through the slow build, and the 1-minute load read 233 at a 9 s build and 89 at the 199 s one ([ALE-402](https://linear.app/aaalexliu/issue/ALE-402)). This gate replaced a free-memory floor on `memory_pressure -Q`, which never held a start.

### The slowdown monitor

`runner/slowdown.ts` runs once a minute from its own launchd agent, and each run takes one reading: `vm_stat`'s running total of swap-ins, swap in use from `sysctl -n vm.swapusage`, the kernel's `kern.memorystatus_vm_pressure_level`, and load. It keeps the last 6 minutes of readings in `/tmp/runner-slowdown.json` (`SLOWDOWN_STATE`). A reading is over the limit when the Mac swapped more than `maxSwapInsPerMinute` pages a minute back in over the last 3 minutes, or the kernel reports critical pressure. After 2 readings in a row over the limit it writes `/tmp/runner-backpressure` (`JOB_RUNNER_BACKPRESSURE`): the first line says why and since when, and the rest lists the top 5 memory owners with the path of a triage snapshot. After 2 readings in a row under the limit it deletes the file. While the file exists, the runner starts no lead.

The snapshot goes to `~/Library/Logs/runner-slowdown/<UTC time>.md` (`SLOWDOWN_LOG_DIR`), and a new one replaces the file's top 5 every 5 minutes while the slowdown lasts. It holds the readings, `memory_pressure -Q`'s free %, the 40 biggest processes from `top -l 1 -o mem` with their owners, `tmux list-windows -a`, and the heavy slot's last holder and line. A process's owner is the first match up its parent chain: the ticket whose checkout or `/tmp/<team>-<n>` scratch folder its working folder (from `lsof -d cwd`) or command line names, then the launchd agent that started it, then the tmux window it runs in. Shared programs, as the reaper defines them, belong to no ticket. A process of another user, such as root's `fseventsd`, is `system`, and anything left is `other`. On 2026-12-17 at 6:28 PM a run took 1.4 s and named `system` first (`fseventsd` 5.0 GB), then ALE-1331, ALE-1358 and ALE-1138.

A slowdown that lasts 15 minutes, or the second one to start on a day, goes to Linear once: the monitor files "<host> slowdown: <date>", Todo, labelled `pstack-pi`, delegated to `runnerUser` and assigned to no one, with the latest snapshot, so the runner starts a lead to fix what caused it. Each later slowdown that day comments its snapshot there instead. It finds the day's ticket by title, so a restart or a lost state file does not file twice, and a call Linear refuses is tried again the next minute. Why: on 2026-12-17 alex-m1 stayed slow for over an hour and nothing filed a fix ([ALE-1371](https://linear.app/aaalexliu/issue/ALE-1371)).

Why these limits: swap in use alone is not slow, since on 2026-12-17 at 9:48 AM 12.5 GB sat in swap while under 3,000 pages a minute came back in. Neither are load or free memory ([ALE-402](https://linear.app/aaalexliu/issue/ALE-402)). Of the kernel's levels only `critical` counts, until the snapshots show how `warn` relates to slow builds. Two readings in a row keep one burst from holding back work. Why a separate agent and not the runner's heartbeat: the runner does one pass at a time, and `top` plus `lsof` take seconds while the Mac swaps, which would delay every event just when the Mac is slow ([ALE-1371](https://linear.app/aaalexliu/issue/ALE-1371)). `runner/slowdown.test.ts`, on fake tools, proves one reading over the limit writes nothing, two in a row write the file with the top 5 owners and a snapshot, one calm reading keeps the file and two delete it, critical pressure counts and `warn` does not, and a shared program belongs to no ticket. Against a fake Linear it proves a 10-minute slowdown files nothing and a 15-minute one files one ticket, Todo, delegated and labelled; a second slowdown the same day files it and a third comments on it; a new day starts the count again and files a new ticket; and a call Linear refuses is filed by the next run, once.

The runner does not decide who uses the screen; leads take turns themselves. Each poll, and after each start, it writes the running leads to `<worktreeRoot>/running.json` (key, title, tmux session, worktree, Pi session id, and whether the ticket says `Needs: screen`), and each start message lists the same leads and names that file. A lead runs each step that drives the screen, records it, or needs focus as `runner/screen-lock run KEY -- <command>`, with its windows on the `proof-video` skill's fake monitor rather than the Mac's own screen, and puts a proof that needs nothing from the Mac in a Tart VM instead (Alex, 2026-12-05, [ALE-390](https://linear.app/aaalexliu/issue/ALE-390)). The command waits for the screen, wakes the display, keeps it awake with `caffeinate`, and frees the screen when the command ends. It takes a kernel file lock on `/tmp/screen.lock` with `lockf`, on an open file the command and its children inherit. The lock lasts while any of them runs and ends with the last one, however it ends, so no lock goes stale and no two steps overlap. A background job the command leaves running keeps the screen until it ends. The file names its last holder, and a waiting run prints it. Once a run holds the screen, it exits 75 without running the command if the Mac sits at the password prompt (`CGSSessionScreenIsLocked` in `ioreg -n Root -d1`), with one line telling the lead to ask Alex to unlock it; GUI tools only time out there. Display sleep raises the lock screen even with `sysadminctl -screenLock off`, and waking the display drops it without a password unless macOS has locked the user keybag, so a locked session first gets a wake and about half a second to unlock. `runner/screen-lock.test.ts` proves two runs take turns, a killed command does not block the next, killing `screen-lock` alone does not let the next run start while the command still runs, a locked console refuses the run, also after a wait, and a lock screen that a wake drops does not.

Leads take turns with heavy runs the same way: full test suites, stress or repeat loops, and CPU burners that simulate load. Before this, nothing but `maxLeads` limited them, so one lead's suite or burners pushed load to 100-470 and other leads' tests and review proofs timed out with no signal; on 2026-12-05 one review proof held 235 `yes` processes and load sat at 372-393 with three leads running ([ALE-727](https://linear.app/aaalexliu/issue/ALE-727)). A lead or reviewer runs each heavy step as `runner/heavy-slot run KEY -- <command>`. Test suites go there with no step from the lead: `lead.sh` exports `JOB_RUNNER_HEAVY_SLOT`, `<runner>/heavy-slot run KEY`, mirrored into the tmux session, and pstack's bash guard rewrites a `vitest`, `jest`, `npm test`, `npm run test*` or `check*`, or `.agents/verify` call from the lead, its subagents or its reviewers to run inside the slot, waiting up to half the call's timeout. It wraps the whole call, so when the slot stays busy none of the call runs, and the refusal opens with "Blocked: nothing in this call ran". A run that names its test files, such as `npx vitest run src/a.test.ts` or `npm test -- src/a.test.ts`, is a few seconds of work and runs at once: before, a one-file run waited its turn, and the edits earlier in its call waited with it ([ALE-1318](https://linear.app/aaalexliu/issue/ALE-1318)). A `heavy-slot` run inside the slot, where `HEAVY_SLOT` is set, runs its command at once, so a wrapped call's own `heavy-slot` step does not wait on itself. Why: on 2026-12-15 one lead's `npm run check` (9 vitest workers) and another's `npx vitest` skipped the slot, and swap held up new leads ([ALE-1177](https://linear.app/aaalexliu/issue/ALE-1177)). It takes a `lockf` lock on `/tmp/heavy-slot.lock`, the one heavy slot, and the command and its children inherit the lock as with `screen-lock`, so burners a proof leaves running keep the slot until they end. Runs get the slot first come, first served. When another run holds the slot, or others wait for it, `heavy-slot` exits 75 at once and prints the holder, when it took the slot and its minutes held, from the lock file's text and mtime, and the run's place in line with the keys ahead of it; `heavy-slot run KEY --wait SECONDS -- <command>` first waits in line up to SECONDS, then exits the same way. Why: waiters used to poll the lock once a second, so whichever polled first after the holder ended won, and a lead that had waited 10 minutes often lost to one that came a second before and ran nothing; four leads lost 18 to 31 minutes each that way on 2026-12-16 and 17 ([ALE-1318](https://linear.app/aaalexliu/issue/ALE-1318)). The line is a folder beside the lock, `/tmp/heavy-slot.lock.queue`, with one numbered ticket per run naming its key. A run locks its ticket with `lockf` before it joins, so the ticket of a run that dies in line is unlocked, and the next run that reads the line deletes it. It never waits open-ended, since only the caller knows its bash timeout and how long its run takes: on 2026-12-05, the slot's first day, three reviewers' suites waited out whole 20- and 30-minute timeouts and never started ([ALE-803](https://linear.app/aaalexliu/issue/ALE-803)). While the backpressure file exists (see [Shared resources](#shared-resources)), no run gets the slot: a new run, or one waiting in line, exits 75 at once with "the Mac is slowed down:" and the file's first line, and says to retry once the file is gone. A run that holds the slot goes on, and so does a `heavy-slot` run inside it. Why: a grant during a slowdown adds a full suite's memory to a Mac already swapping ([ALE-1377](https://linear.app/aaalexliu/issue/ALE-1377)). The command sees `HEAVY_SLOT=KEY`, so a load tool can refuse to start burners outside the slot. One slot, not more, because one full suite already fills the Mac's 10 cores. It does not lower the command's priority: under 235 `yes` processes on 2026-12-05, a CPU loop took as long at `nice` 10 or `taskpolicy -c utility` as at the default, and at `taskpolicy -b` it did not finish in 14 minutes, so no setting lets a heavy run yield without stalling it. `runner/heavy-slot.test.ts` proves a run that finds the slot busy exits 75 within seconds naming the holder and its minutes held, a `--wait` run gives up at its limit, a second run with `--wait` waits for the first and names it, waiters get the slot in the order they came and ahead of a run that comes as the holder ends, a run killed in line does not hold up the next, burners left running hold the slot, a killed run frees it, the command sees `HEAVY_SLOT`, and while the backpressure file exists a new run and a waiter exit 75 at once quoting its first line, while the holder and a run inside it go on.

Leads take turns with Tart VMs the same way, since macOS runs at most two and a third `tart run` fails with "The number of VMs exceeds the system limit". A lead runs each step that needs a VM as `runner/vm-slot run KEY [tart set flags] -- <command>`. It takes a `lockf` lock on `/tmp/vm-slot-1.lock` or `/tmp/vm-slot-2.lock`, or waits for one and prints who holds both. Holding slot N, it deletes any `vm-slot-N` clone left behind, clones `bao-vm` (`VM_SLOT_BASE`) as `vm-slot-N`, applies the flags with `tart set`, starts `tart run --no-graphics`, waits until `tart exec` answers, and runs the command with `TART_VM=vm-slot-N`. The command and its children inherit the lock, as with `screen-lock`. A watcher in its own process group waits for that lock to free, then runs `tart stop` and `tart delete`, so the clone goes when the last of them ends, however it ends; `tart run` runs in its own group too and does not hold the lock. A macOS VM started outside `vm-slot` still counts, so a run that holds a slot waits until fewer than two macOS VMs run, and names them. Linux VMs, such as `ci-runners` on alex-m5, do not count, since the limit covers only macOS guests: `vm-slot` skips a running VM when `tart get` reports `linux`. Runs on one host boot one at a time: a run takes `/tmp/vm-slot-boot-<host>.lock` before its `tart list` and holds it until its VM answers `tart exec`, and a run that waits for it prints the holder once. Why: `tart list` and `tart get` run `diskutil image info` on each VM's disk, and a VM whose disk diskutil holds in the first second of its `tart run` fails with `VZErrorDomain Code=1` ("Internal Virtualization error"). On 2026-12-15 and 16, one of two runs started 1 s apart on m5 failed so in 3 of 8 tries, from the other run's `tart list` and `tart get` ([ALE-1163](https://linear.app/aaalexliu/issue/ALE-1163)). A `tart list` from outside `vm-slot`, such as one run by hand on m5, can still break a boot, so a run whose `tart run` stops with that error boots the clone once more, saying so in one line, and exits 1 only if the second boot fails too. `tart run` logs to `/tmp/vm-slot-N.log`. `runner/vm-slot.test.ts`, on a fake `tart`, proves a third run waits while two hold slots and starts when one ends, a killed command leaves no clone, a background job keeps its VM until it ends, VMs started outside make a run wait, a running Linux VM does not, two runs started together both boot on a `tart` that fails a VM listed as it starts, a boot such a list breaks boots again, and a left-behind clone is replaced.

The VMs run on alex-m5, Alex's 48 GB laptop, and on the runner's Mac only while m5 is away (see below): on alex-m1's 16 GB, 86% of the SSD writes since Nov 10 were swap, most of it with two VMs up ([ALE-543](https://linear.app/aaalexliu/issue/ALE-543), [ALE-556](https://linear.app/aaalexliu/issue/ALE-556)). Leads, keys and worktrees stay on alex-m1; m5 only runs `tart`, as the Standard user `agent`, with no secrets. `agent` keeps a login session open, switched away from Alex's: with none, every `tart run` over ssh stops with "Failed to get current host key", since Virtualization.framework makes that key only for a logged-in user. After m5 restarts, Alex logs in to `agent` once and switches back. `vm-slot` puts `runner/vm-host/` first on `PATH`, so every `tart` call, its own and the command's, runs `ssh alex-m5-agent tart <args>` (`VM_SLOT_HOST` names another ssh alias), each argument quoted with `printf %q`. Only `tart exec -i` passes stdin, so `tar | tart exec -i` still streams from the worktree into the VM, and any other call runs `ssh -n` and cannot eat the caller's input. `tart run` runs as `caffeinate -i tart run`, so m5 stays awake while a VM runs. The slot locks stay on alex-m1, since only its leads use m5's VMs, and `tart list` on m5 still counts VMs started outside `vm-slot`. Before each boot `vm-slot` reads `pmset -g batt` and `vm_stat -c 2 10` on m5 over ssh, and waits, printing each new reason once, while m5 does not answer ssh, runs on battery, or swaps more pages a minute back in than the runner config's `maxSwapInsPerMinute`. VMs run in `agent`'s account, so they cannot reach Alex's clipboard. A VM reaches alex-m1 at its tailnet address, `tailscale ip -4` (100.102.40.32), with no tunnel, so a script that serves something on alex-m1 for the VM listens there; `${ip%.*}.1` is now m5, and alex-m1 holds that address only while a VM of its own runs. The tests run `vm-slot` against a fake `ssh` that runs the remote command with zsh and a host `PATH` that holds the only `tart`, so a call that stays local fails; they prove arguments, streamed stdin and the caller's stdin arrive intact, `tart run` runs under `caffeinate -i`, and a host that swaps makes a run wait with one line per reason and no `tart` call. The base image is m5's own copy of `bao-vm` in `/Users/agent/.tart/vms`; a new `bao-vm` reaches m5 as alex-m1's folder streamed over ssh: `tar -C ~/.tart/vms/bao-vm -cf - config.json nvram.bin disk.img | ssh alex-m5-agent 'mkdir -p ~/.tart/vms/bao-vm.new && tar -C ~/.tart/vms/bao-vm.new -xf - && rm -rf ~/.tart/vms/bao-vm && mv ~/.tart/vms/bao-vm.new ~/.tart/vms/bao-vm'`, 15 minutes for 37 GB over the home Wi-Fi on 2026-11-30.

While m5 is away, a run boots its VM on alex-m1 instead of waiting. On 2026-12-05 m5 slept off the charger ([dotfiles#22](https://github.com/aaalexliu/dotfiles/pull/22)), Tailscale showed it offline, and no lead could get a VM for hours ([ALE-747](https://linear.app/aaalexliu/issue/ALE-747)). When m5 does not answer ssh or runs on battery, `vm-slot` takes one of the runner config's `vmLocalFallbackSlots` (default 1), a `lockf` lock on `/tmp/vm-slot-local-N.lock`, gives up its m5 slot, and boots `vm-slot-local-N` from alex-m1's own `bao-vm` with the local `tart`, after the same battery and `maxSwapInsPerMinute` check on alex-m1. A VM started outside `vm-slot` on alex-m1 counts against that number, so by default no second VM runs there. A run that finds both m5 slots held checks every 10 s, with `pmset` alone, whether m5 is away, and if so takes a free local slot: the holders may be runs whose m5 went away under them. A run whose m5 only swaps still waits for m5, since that passes in minutes. While the local slots are held, or alex-m1 swaps, the run keeps its m5 slot and waits, naming the holder or the reason, and boots on whichever host frees first. Each run prints one line naming its host: `vm-slot: KEY boots vm-slot-1 on alex-m5-agent, the VM host`, or `vm-slot: KEY boots vm-slot-local-1 on this Mac, alex-m1, since alex-m5-agent is unreachable over ssh: ...`. One local VM, not two: two 6 GB guests on alex-m1 took swap-ins from 30k to 1.4M pages a minute ([pstack-pi#181](https://github.com/aaalexliu/pstack-pi/pull/181)); on 2026-12-05 it had 48% free and no swap-ins. alex-m1's `bao-vm` has the same `disk.img` and `nvram.bin` as m5's (SHA-256, 2026-12-05); its `config.json` differs only in memory, 4 GB against m5's 6 GB, which keeps a guest light on alex-m1's 16 GB. A step that needs m5's size passes `--memory 6144`. The tests prove a host that is unreachable or on battery sends a run to this Mac with that line and leaves no clone there, a second run waits while the first holds the local slot and boots on m5 once m5 answers, a run that finds both m5 slots held boots locally once m5 goes away, a VM started outside on this Mac makes a fallback run wait, alex-m1 swapping holds a fallback run, and with `vmLocalFallbackSlots` 0 an unreachable host makes a run wait as before.

When a limit holds back a ticket with an event, the runner replies once to the latest event, in its thread when it was a comment, with what it waits on, such as "Seen. Waiting to start: all 4 lead slots are busy (2 leads, 2 sub-leads)." It finds its earlier replies among its comments on the ticket and its sub-issues, so it keeps no state for this.

### The queue

When more tickets wait than slots are free, the runner starts them in this order:

1. The highest Linear priority: Urgent, High, Medium, Low. A ticket with no priority counts as Medium, so a ticket filed without one goes ahead of a Low one and behind a High one.
2. Within a priority, the ticket whose oldest unseen event is oldest.

Tickets with no event keep Linear's order after them: Todo first, then the oldest. They start nothing, so their place only orders the asks.

Every start takes its turn. A webhook about a ticket with no live lead runs the rule for every ticket, in this order, not only for the ticket it names, so an event on a Low ticket cannot take a free slot ahead of a High ticket that waits. When a lead exits, the heartbeat does the same within 30 s, so the head of the queue gets the first chance at the freed slot. On those passes the runner reads each ticket that has unseen events again, about 310 points each.

Low means "last": on each pass a Low ticket takes a free slot after every higher ticket has had its turn. As between any two priorities, a higher ticket that a passing problem holds back on its turn, such as a failed Linear write or swap over the limit, can lose that slot to a lower one. Until 2026-12-22 its first start also waited until fewer than half the slots were busy. That night 28% of slot time on alex-m1 went unused from 12:08 to 6:00 AM EST while about 15 Low tickets waited, because two leads were enough to hold them all. The cost of order alone: Low leads can fill every slot, and since the runner never stops a lead, the next High ticket then waits for one to end.

Priority orders starts only. The runner never stops a running lead for a higher ticket, a live lead gets every event at once whatever its priority, and "blocked by" still holds a Todo ticket whatever its priority. Why: leads parked "not now" follow-ups in Backlog with no delegate, because the runner started any delegated Todo ticket the moment a slot was free ([ALE-541](https://linear.app/aaalexliu/issue/ALE-541)).

Run one runner per Linear team.

## The status comment

Each ticket gets one runner comment, edited in place: the state, the host, the tmux session, the Pi session id, the worktree or the folder with no repo, and commands to watch the lead (`tmux attach`) or take it over (touch `.runner/takeover` first, so the runner does not nudge or investigate until you quit Pi; if the lead exits first, a second Pi starts under `.runner/held`).

## Ticket lines

- `Lead model: ...` and `Review model: ...` override `models` for this ticket.
- `Needs: screen` marks work that drives the screen. It only informs other leads through `running.json`; it does not hold a ticket back.
- `Start at: 2026-12-01 09:00` holds a Todo ticket until that time. See [Scheduled tickets](#scheduled-tickets).

The first label that names a repo in the config picks the repo. With no such label, the lead starts in `<worktreeRoot>/job-<key>`, a folder with no repo, and the start message lists each repo label with its folder, the last part of its `path`, as `Bao (bao-browser)`. That lead picks one and adds it with `ticket.ts label <name>`, which takes only a label the config maps to a repo or the folder of exactly one repo, then exits. Why folders: leads see folders, passed one where a label differed, and got refused; one with only the labels searched `~/.config` for the map and printed unrelated credential files into its log ([ALE-1007](https://linear.app/aaalexliu/issue/ALE-1007)). The state names the folder with no repo as the lead's `dir`, so the runner's next pass starts a fresh lead in the worktree, with every event since the ticket was filed; with a webhook that pass is the backup poll. The ticket's checkout is `job-<key>-<slug>`, under the repo's own `worktreeRoot` if it names one and the top-level `worktreeRoot` if not, on branch `job/<key>-<slug>`, found there by key and reused; the runner never removes a checkout or resets a branch.

### Scheduled tickets

To have the runner start a ticket later, file it as usual, Todo and delegated, with one line in its description:

```text
Start at: 2026-12-01 09:00
```

The time is `YYYY-MM-DD HH:MM`, or `YYYY-MM-DD` for the start of that day, in this Mac's local time. Until then the runner starts no lead. It replies once, "Seen. Waiting to start: scheduled to start at Dec 1, 2026, 9:00 AM EST", which shows how it read the line. From that time on the ticket is an ordinary one, and the next pass that takes it starts it. No timer fires at that time: with a webhook that pass is the backup poll at the latest, so the lead starts up to 10 minutes late, and with no webhook it is the next poll.

- A line the runner cannot read, such as `Start at: tomorrow 9am` or a time with a zone, holds the ticket, and the reply gives the format. So a typo never starts a ticket early. A `T` may join the date and the time.
- The line is one that begins with the words `Start at` and then a colon, in either case, with only punctuation before and between them. So markdown around the label or the time, as in `**Start at:** 2026-12-01` or `- _Start at:_ 2026-12-01`, cannot hide the line. A ticket that mentions `Start at:` in the middle of a line is not scheduled; one whose line begins "Start at: the README" is held until you reword it.
- An edit to the description is an event, so the runner reads a changed line within seconds. Delete the line to start the ticket now.
- Only a Todo ticket waits. Once its lead has started, the line means nothing.
- A "blocked by" issue still holds the ticket after its time, and the reply names both.
- A comment before the time gets its 👀 and the same reply in its thread. The lead reads it when it starts.

This is for a one-off that exists now and runs later, such as a reminder or a check a week after a release. For a ticket that repeats, use `routines` in the [config](#config).

### Checkouts

Each ticket gets its own repo, not a linked worktree. A linked worktree's `.git` is a one-line file that points at the main checkout's `.git`, so every worktree of a repo shares one stash list, one set of branches and one config. Two leads that each ran `git stash` and `git stash pop` swapped changes that way on 2026-11-29 ([ALE-407](https://linear.app/aaalexliu/issue/ALE-407)).

So the runner keeps a seed per repo: `.seeds/<repo label>` beside the repo's ticket checkouts. The seed is a clone with its own `.git` and the repo's `origin`, checked out at `origin/<base>` with `npm ci` done, and no lead works in it. Before each start the runner fetches it with `maintenance.autoDetach` off, so the `git maintenance` a fetch starts ends before the fetch returns, and runs `npm ci` again only when a `package-lock.json` changed. Then it copies the whole folder, `.git` and `node_modules` included, with `cp -c`, which uses APFS `clonefile`: the copy points at the seed's disk blocks, and a block takes new space only when one side writes it. The copy then checks out `job/<key>-<slug>` from `origin/job/<key>-<slug>` if it was pushed, else from `origin/<base>`, and runs `npm ci` only if that changed a lockfile. On bao on 2026-11-29 a copy took 4.6 s and about 10 MB, where a worktree plus `npm ci` took 6.0 s and 547 MB. With maintenance left to run in the background, it held `.git/objects/maintenance.lock` after the fetch, and `cp -c` failed on that lock when it listed it and then could not find it ([ALE-901](https://linear.app/aaalexliu/issue/ALE-901)). Copies keep the setting, so a lead's checkout, which its sub-leads copy, waits for its own maintenance too.

`clonefile` is APFS only, so this is a Mac feature. Elsewhere `cp --reflink=auto` makes a reflink copy on Btrfs or XFS and a full copy otherwise; the tests run that way on Linux.

The copy drops the source's `.runner/`, uncommitted changes, untracked files and stash; ignored files such as build output stay.

A lead makes each sub-lead's checkout with `ticket.ts checkout <KEY>`, the same copy with the lead's own checkout as the source. It makes a linked worktree instead when copies are off, when the copy fails, or when the lead's checkout is itself a linked worktree, since a copy of one would share its worktree entry in the repo's `.git`.

If any step fails, the runner removes the half-made copy and makes a linked worktree as before, and the start message gives the lead the error. While `<worktreeRoot>/copy-on-write-off` exists, the runner makes linked worktrees and no seed. A lead or agent that hits a problem with copies files a ticket and writes its link into that file; the next start reads it, with no runner restart. Each start, and each `ticket.ts checkout`, asks Linear about every ticket key the file names; once all of them are Done or Canceled, it deletes the file and makes a copy. A file that names no ticket, or a key Linear cannot answer for, keeps copies off. Nobody deleted the file after [ALE-901](https://linear.app/aaalexliu/issue/ALE-901) was fixed, so leads got linked worktrees with no `node_modules` for three days ([ALE-1064](https://linear.app/aaalexliu/issue/ALE-1064)).

## Mechanism ledger

Every mechanism in `runner.ts`, `routines.ts`, `checkout.ts`, `reap.ts` and `sessions.ts`: 27 writes and processes, 27 facts, 20 config fields, 16 other inputs and 16 timers. [ledger.test.ts](ledger.test.ts) fails when the ledger misses a config field, a state file, a Linear mutation or a tmux command the code has, or names a config field or function the code no longer has. It cannot check the timers, the "Paid for by" column or the "Fired" column; a person fills those in.

The last column counts fires on the one live host from 2026-11-14 to 2026-11-17 10:00 EST. It has three sources:

- the launchd log: 58 lines with no timestamps. Output from before launchd, when the runner ran by hand in tmux, was not kept.
- the `.runner/` folders of the 12 ticket worktrees and the files under `worktreeRoot`, as they stood at the end.
- the Pi session logs of those 12 tickets.

The runner does not log a Linear write, a webhook delivery or a pass, so those rows say "log does not show it". Webhook mode went live on 2026-11-17 09:56 EST, 10 minutes before the count, so its rows have almost no history. "None found" means no PR or review names an incident. "New, no history" marks a row that merged after the count.

### Writes and processes

| Mechanism | Where | Paid for by | Fired |
| --- | --- | --- | --- |
| Linear: assign you with each ask, and unassign you while a lead runs with no open ask (`issueUpdate`) | `ask`, `unassign`, `poll` | [#71](https://github.com/aaalexliu/pstack-pi/pull/71). [ALE-734](https://linear.app/aaalexliu/issue/ALE-734) moved asks to a mention only; [ALE-1257](https://linear.app/aaalexliu/issue/ALE-1257) assigns you again while an ask is open | New, no history |
| Linear: move a Todo ticket to In Progress (`issueUpdate`) | `poll`, `setState` | [#61](https://github.com/aaalexliu/pstack-pi/pull/61). None found | Log does not show it. At most once per ticket; 12 tickets started |
| Linear: the status comment, posted once (`commentCreate`) then edited (`commentUpdate`) | `status`, `renderStatus`, `commands` | [#68](https://github.com/aaalexliu/pstack-pi/pull/68): the lead moved into tmux, so a person needs the commands to reach it. None found | Log does not show it. At least one write per lead start (15), nudge (1) and ask. Passed events: new, no history |
| Linear: "Seen. Waiting to start" reply (`commentCreate`) | `ack` | [#100](https://github.com/aaalexliu/pstack-pi/pull/100): a comment on a blocked ticket got no answer for hours | Log does not show it. The log has 57 "Not starting" lines, all on the screen limit that [#108](https://github.com/aaalexliu/pstack-pi/pull/108) removed, and 0 on slots or memory |
| Linear: 👀 on a person's comment (`reactionCreate`) | `react` | [#110](https://github.com/aaalexliu/pstack-pi/pull/110): an ack within seconds. None found | Log does not show it; 0 failed reactions |
| Linear: file a routine's ticket (`issueCreate`) | `createDueRoutines` | [#70](https://github.com/aaalexliu/pstack-pi/pull/70): Linear's recurring issues are UI only and whole days only. None found | 0. The live config has no `routines` |
| tmux: `new-session` for the lead | `launch` | [#68](https://github.com/aaalexliu/pstack-pi/pull/68) | 15 starts on 12 tickets (session logs) |
| tmux: `kill-session` on a leftover session of the same name, before a start | `launch` | [#68](https://github.com/aaalexliu/pstack-pi/pull/68). None found | Log does not show it |
| tmux: `set-option @job-runner`, and `kill-session` if the tag fails | `launch` | [#78](https://github.com/aaalexliu/pstack-pi/pull/78): the review of [#74](https://github.com/aaalexliu/pstack-pi/pull/74) found the reaper could kill a session a person made | Tag: each start since [#78](https://github.com/aaalexliu/pstack-pi/pull/78). Failed tag: log does not show it |
| tmux: `kill-session` on a closed ticket's session | `reapClosed` | [#74](https://github.com/aaalexliu/pstack-pi/pull/74), [#78](https://github.com/aaalexliu/pstack-pi/pull/78) | Log does not show it; 0 failed checks |
| Process: `ps` and `lsof`, then SIGKILL to processes left in the checkouts and `/tmp` scratch folders of tickets Linear confirms closed | `reapClosed`, `reap`, `leftovers`, `checkouts`, `scratch` | [ALE-1177](https://linear.app/aaalexliu/issue/ALE-1177): dev servers, pglite and test browsers of Done tickets held about 3.3 GB on 2026-12-15 and held up new leads. [ALE-1379](https://linear.app/aaalexliu/issue/ALE-1379): leads also leave them in `/tmp/ale-*` folders: alex-m1 had 193 such folders for 84 tickets on 2026-12-17 | New, no history |
| tmux: `set-environment`, so subagent windows match the lead, `JOB_RUNNER_NO_MERGE` and `JOB_RUNNER_HEAVY_SLOT` included | `envScript`, `alexMerges` | [#74](https://github.com/aaalexliu/pstack-pi/pull/74). [#164](https://github.com/aaalexliu/pstack-pi/pull/164): the no-merge guard must reach subagents and sub-leads. [#81](https://github.com/aaalexliu/pstack-pi/pull/81): `CMUX_*` from another session broke the `subagent` tool | Each start (15) |
| tmux: `send-keys` Escape, the nudge, Enter | `checkStall` | [#105](https://github.com/aaalexliu/pstack-pi/pull/105): a lead sat idle for 21 hours | 1, on 2026-11-16 (session logs) |
| tmux: `send-keys` a person's event, then Enter, into a live lead | `pass`, `eventText` | [#112](https://github.com/aaalexliu/pstack-pi/pull/112): a running lead did not hear a comment or a closed sub-issue until it exited | New, no history |
| tmux: `kill-session` then `new-session` for `KEY-stall` | `investigate` | [#105](https://github.com/aaalexliu/pstack-pi/pull/105) | 0. No `stall.sh`, `stall-input.md` or investigator session exists |
| Process: the lead, `pi --session-id` | `launch` | [#68](https://github.com/aaalexliu/pstack-pi/pull/68). [#74](https://github.com/aaalexliu/pstack-pi/pull/74): the lead decides when to exit | 15 |
| Process: a second `pi` under `.runner/held` after a take over | `launch` | [#68](https://github.com/aaalexliu/pstack-pi/pull/68). None found | Log does not show it. No `takeover` or `held` file exists |
| Process: the investigator, `pi -p` with `stall.md` | `investigate` | [#105](https://github.com/aaalexliu/pstack-pi/pull/105) | 0 |
| Process: `/bin/sh -c` for `linearTokenCommand` (each Linear call), `ghTokenCommand` (each start) and `webhookSecretCommand` (once) | `gql`, `envScript`, `main` | [#61](https://github.com/aaalexliu/pstack-pi/pull/61), [#74](https://github.com/aaalexliu/pstack-pi/pull/74), [#110](https://github.com/aaalexliu/pstack-pi/pull/110): tokens never land on disk | Log does not show it |
| Process: the ticket's checkout. The seed: `git clone`, `git config maintenance.autoDetach false`, `git fetch`, `git checkout`, and `npm ci` when it has no `node_modules` or a lockfile changed. The copy: `cp -c`, `git fetch`, `git checkout -B`, `git clean`, and `npm ci` when the branch changed a lockfile. The fallback: `git fetch`, `git worktree prune`, `git worktree add` | `makeCheckout`, `refreshSeed`, `copyCheckout`, `checkout` | [#61](https://github.com/aaalexliu/pstack-pi/pull/61), [#68](https://github.com/aaalexliu/pstack-pi/pull/68). [ALE-407](https://linear.app/aaalexliu/issue/ALE-407): linked worktrees share one stash, and two leads' pops swapped their changes | Worktrees: 12. Copies: new, no history |
| Process: `git fetch origin main` and `git checkout --detach origin/main` in the runner's own checkout, then exit for launchd when runner code changed | `deploy`, `redeploy` | [ALE-406](https://linear.app/aaalexliu/issue/ALE-406), [#160](https://github.com/aaalexliu/pstack-pi/pull/160): the checkout sat 8 commits behind main, so two merged reviewer fixes never ran | New, no history |
| Process: `sysctl -n vm.swapusage`, before each start | `swapUsedMB`, `poll` | [ALE-402](https://linear.app/aaalexliu/issue/ALE-402): builds took 199 s while the Mac swapped, and the free-memory gate it replaced never held a start. [ALE-1371](https://linear.app/aaalexliu/issue/ALE-1371): one 10 s `vm_stat` reading per pass let 3 leads start in 2 seconds with 11.5 GB of swap in use | New, no history |
| HTTP: a GET to `pingUrl` after each pass that succeeded: the backup poll with a webhook, every poll without one | `ping`, `serve`, `main` | [#220](https://github.com/aaalexliu/pstack-pi/pull/220): a runner whose process stayed alive could stop doing work, and nothing said so | Not set. New, no history |
| Process: an HTTP server on `127.0.0.1:<webhookPort>` | `serve` | [#110](https://github.com/aaalexliu/pstack-pi/pull/110) | Started once, 2026-11-17 09:56 EST. Deliveries: log does not show it |
| File: the ticket's checkout folder and branch `job/<key>-<slug>`, under its repo's `worktreeRoot` or the top-level one, and the repo's seed `.seeds/<repo label>` beside it | `makeCheckout`, `refreshSeed`, `workFor` | [#61](https://github.com/aaalexliu/pstack-pi/pull/61). [#164](https://github.com/aaalexliu/pstack-pi/pull/164): git picks the SSH key, and Pi its login, by folder | 12. A repo's own `worktreeRoot`: new, no history |
| File: the folder with no repo, `<worktreeRoot>/job-<key>`, for a ticket with no repo label | `workFor`, `launch` | [ALE-212](https://linear.app/aaalexliu/issue/ALE-212): the runner dropped [ALE-108](https://linear.app/aaalexliu/issue/ALE-108), whose label Alex added 21 s after delegating it | New, no history |
| File: a `.runner/` line in the checkout's `.git/info/exclude` | `makeCheckout` | [#61](https://github.com/aaalexliu/pstack-pi/pull/61) | Log does not show it. Once per repo, and once per copy |

### State and remembered facts

A file path with no folder is in `<worktree>/.runner/`.

| Mechanism | Where | Paid for by | Fired |
| --- | --- | --- | --- |
| `session-id`: the lead's Pi session, kept across starts | `launch`, `sessionId` | [#68](https://github.com/aaalexliu/pstack-pi/pull/68) | In 12 of 12 worktrees |
| `input.md`: the start message | `launch`, `startMessage` | [#68](https://github.com/aaalexliu/pstack-pi/pull/68) | Written 15 times |
| `work.json`: the ticket, so the heartbeat needs no Linear call | `launch`, `serve` | [#110](https://github.com/aaalexliu/pstack-pi/pull/110) | In 7 worktrees, every live lead, on 2026-11-17 |
| `lead.sh`: the launch script | `launch`, `envScript` | [#68](https://github.com/aaalexliu/pstack-pi/pull/68) | In 12 worktrees |
| `start-failed`: the token step that stopped `lead.sh` before Pi, and its stderr; the investigator's is `stall-start-failed` | `envScript`, `launch`, `startFailure` | ALE-240 (2026-11-25): a failed `gh auth token` killed the lead with no trace | New, no history |
| `pane`: the lead's tmux pane, for the nudge and for passed events | `launch`, `checkStall`, `pass` | [#105](https://github.com/aaalexliu/pstack-pi/pull/105) | In 3 worktrees |
| `stall-input.md`: the investigator's task | `investigate` | [#105](https://github.com/aaalexliu/pstack-pi/pull/105) | 0 |
| `stall.sh`: the investigator's launch script | `investigate` | [#105](https://github.com/aaalexliu/pstack-pi/pull/105) | 0 |
| `takeover`: a person touches it; the runner stops nudging and reaping | `launch`, `checkStall`, `reapClosed`, `commands` | [#68](https://github.com/aaalexliu/pstack-pi/pull/68), [#78](https://github.com/aaalexliu/pstack-pi/pull/78). None found | In 0 worktrees. Log does not show past use |
| `held`: `lead.sh` renames `takeover` to it while the second `pi` runs | `launch`, `checkStall`, `reapClosed` | [#68](https://github.com/aaalexliu/pstack-pi/pull/68), [#78](https://github.com/aaalexliu/pstack-pi/pull/78). None found | In 0 worktrees. Log does not show past use |
| `<worktreeRoot>/.state/KEY.json`: the ticket's `seen` time, the lead's `dir` and this lead run's `stall` | `readState`, `writeState`, `poll` | [#71](https://github.com/aaalexliu/pstack-pi/pull/71) (start), [#105](https://github.com/aaalexliu/pstack-pi/pull/105) (stall), [#109](https://github.com/aaalexliu/pstack-pi/pull/109): 62 asks in 26 minutes (failed start), [#112](https://github.com/aaalexliu/pstack-pi/pull/112) (passed events). [ALE-202](https://linear.app/aaalexliu/issue/ALE-202) folded their four files into this one | New, no history |
| `<worktreeRoot>/copy-on-write-off`: while it exists, tickets get linked worktrees; it holds the link to the ticket that says why | `copyOff`, `copiesOff`, `makeCheckout`, `startMessage` | [ALE-407](https://linear.app/aaalexliu/issue/ALE-407): an agent that hits a problem with copies turns them off with no runner restart. [ALE-1064](https://linear.app/aaalexliu/issue/ALE-1064): the runner deletes it once the tickets it names close. It replaced `started`, which no open ticket used on 2026-11-29 | New, no history |
| `<worktreeRoot>/running.json`: the live leads, for other leads | `writeRunning`, `runningEntry` | [#108](https://github.com/aaalexliu/pstack-pi/pull/108): two screen tickets could not run at once | Rewritten each pass and heartbeat. It lists 0 leads now |
| tmux option `@job-runner`: marks a session the runner made; its `session_path` is the lead's folder | `launch`, `leadSessions`, `subLeads` | [#78](https://github.com/aaalexliu/pstack-pi/pull/78) | Each start since [#78](https://github.com/aaalexliu/pstack-pi/pull/78) |
| Linear: the status comment, found by its `**Runner:**` start | `status`, `statusComment` | [#68](https://github.com/aaalexliu/pstack-pi/pull/68) | Log does not show it |
| Linear: a `Seen.` reply newer than the event means "acked" | `ack` | [#100](https://github.com/aaalexliu/pstack-pi/pull/100) | Log does not show it |
| Linear: the runner's own 👀 means "reacted" | `react`, `eventsOf` | [#110](https://github.com/aaalexliu/pstack-pi/pull/110) | Log does not show it |
| Linear: an ask (`**Needs @<handle>:**`, or `**Needs Alex:**` before 2026-12-05) with no comment by `askAssignee` after it is an open ask; one that links a Canceled blocker means the runner asked about that blocker | `nextMove`, `poll`, `ask` | [#109](https://github.com/aaalexliu/pstack-pi/pull/109): 62 asks in 26 minutes; the open ask is the circuit breaker. [ALE-452](https://linear.app/aaalexliu/issue/ALE-452): a Canceled blocker gets one ask, and Alex's answer starts the lead | New, no history |
| Linear: the `runner-routine <name> <time>` line marks a filed run | `createDueRoutines`, `newEvents` | [#70](https://github.com/aaalexliu/pstack-pi/pull/70) | 0 |
| Memory: `quiet`, tickets read with no events, so they are not read again | `poll` | [#107](https://github.com/aaalexliu/pstack-pi/pull/107): the per-ticket read costs about 310 points of a shared budget | Log does not show it |
| Memory: `reacted`, comments given a 👀 this run | `react` | [#110](https://github.com/aaalexliu/pstack-pi/pull/110) | Log does not show it |
| Memory: `typed`, when each event was last typed into a live lead | `pass` | [#112](https://github.com/aaalexliu/pstack-pi/pull/112) | New, no history |
| Memory: `handled`, `delivered` and `since`, behind the "missed:" lines | `poll`, `serve` | [#110](https://github.com/aaalexliu/pstack-pi/pull/110) | 0 "missed:" lines |
| Memory: `queue`, one pass at a time | `serve` | [#110](https://github.com/aaalexliu/pstack-pi/pull/110) | Log does not show it |
| Memory: `said`, lines already logged | `main`, `serve` | [#68](https://github.com/aaalexliu/pstack-pi/pull/68) | 57 lines got through |
| Memory: `repoLocks`, one checkout setup per repo at a time, since starts share the seed | `checkout` | [#68](https://github.com/aaalexliu/pstack-pi/pull/68): two starts fought over `.git/config.lock` | Log does not show it |
| Memory: `alexUrl`, your Linear profile link | `ask` | [#68](https://github.com/aaalexliu/pstack-pi/pull/68) | Log does not show it |

### Config fields

"Fired" says what the live config sets.

| Mechanism | Where | Paid for by | Fired |
| --- | --- | --- | --- |
| `linearTokenCommand` | `gql`, `envScript`, `createDueRoutines` | [#61](https://github.com/aaalexliu/pstack-pi/pull/61) | Set |
| `ghTokenCommand` | `envScript` | [#74](https://github.com/aaalexliu/pstack-pi/pull/74) | Set |
| `team` | `linearClient`, `startMessage`, `createDueRoutines` | [#61](https://github.com/aaalexliu/pstack-pi/pull/61) | Set |
| `runnerUser` | `linearClient`, `createDueRoutines` | [#61](https://github.com/aaalexliu/pstack-pi/pull/61) | Set |
| `askAssignee` | `poll`, `ask`, `startMessage` | [#68](https://github.com/aaalexliu/pstack-pi/pull/68) | Set |
| `repos`, each with optional `worktreeRoot` and `merge` | `workFor`, `launch`, `startMessage`, `loadConfig`, `alexMerges` | [#61](https://github.com/aaalexliu/pstack-pi/pull/61). [#164](https://github.com/aaalexliu/pstack-pi/pull/164) (`worktreeRoot`, `merge`): one runner serves repos that need their own folder and repos you merge | 6 labels for 4 clones. `worktreeRoot` and `merge`: new, no history |
| `models` | `workFor` | [#61](https://github.com/aaalexliu/pstack-pi/pull/61) | Set |
| `thinking` | `launch`, `investigate` | [#61](https://github.com/aaalexliu/pstack-pi/pull/61) | `high`, the default |
| `pollSeconds` | `main` | [#61](https://github.com/aaalexliu/pstack-pi/pull/61) | 30, the default |
| `webhookSecretCommand` | `main` | [#110](https://github.com/aaalexliu/pstack-pi/pull/110) | Set. Webhook mode since 2026-11-17 |
| `webhookPort` | `serve` | [#110](https://github.com/aaalexliu/pstack-pi/pull/110) | Not set; default 8787 |
| `maxLeads` | `startBlock`, `poll` | [#68](https://github.com/aaalexliu/pstack-pi/pull/68). | 20. It blocked 0 starts in the log |
| `maxSwapInsPerMinute` | `loadConfig`; only vm-slot and slowdown.ts read it | [ALE-402](https://linear.app/aaalexliu/issue/ALE-402). [ALE-1371](https://linear.app/aaalexliu/issue/ALE-1371): the runner's start check reads swap in use and the backpressure file instead | New, no history |
| `vmLocalFallbackSlots` | `loadConfig`; only vm-slot reads it | [ALE-747](https://linear.app/aaalexliu/issue/ALE-747): on 2026-12-05 alex-m5 slept off the charger and no lead could get a VM | New, no history |
| `stallMinutes` | `checkStall` | [#68](https://github.com/aaalexliu/pstack-pi/pull/68). [#105](https://github.com/aaalexliu/pstack-pi/pull/105) cut the default to 5 | 5, the default. 1 nudge |
| `toolQuietMinutes` | `checkStall`, `poll` | [#105](https://github.com/aaalexliu/pstack-pi/pull/105): a busy lead must not be nudged at 5 minutes | Not set; default 60. 0 fires |
| `host` | `status`, `ask` | [#61](https://github.com/aaalexliu/pstack-pi/pull/61) | Set |
| `worktreeRoot` | `workFor`, `writeRunning`, `stateFile` | [#61](https://github.com/aaalexliu/pstack-pi/pull/61) | Set |
| `pingUrl` | `ping`, `serve`, `main` | [#220](https://github.com/aaalexliu/pstack-pi/pull/220): a runner whose process stayed alive could stop doing work, and nothing said so | Not set. New, no history |
| `routines` | `loadConfig`, `createDueRoutines` | [#70](https://github.com/aaalexliu/pstack-pi/pull/70) | Not set. 0 routine tickets |

### Other inputs

| Mechanism | Where | Paid for by | Fired |
| --- | --- | --- | --- |
| `JOB_RUNNER_CONFIG`: the config file | `configFile`, `loadConfig`, `ticket` | [#61](https://github.com/aaalexliu/pstack-pi/pull/61) | Log does not show it |
| `JOB_RUNNER_PI`, `JOB_RUNNER_TMUX`, `JOB_RUNNER_SYSCTL`: stand-in binaries | `bin` | [#61](https://github.com/aaalexliu/pstack-pi/pull/61): the tests | Tests only |
| `JOB_RUNNER_SCRATCH`: a stand-in for `/tmp`, where the reaper looks for scratch folders | `scratch` | [ALE-1379](https://linear.app/aaalexliu/issue/ALE-1379): the tests, so a pass never reads this Mac's real `/tmp` | Tests only |
| `/tmp/runner-backpressure` (`JOB_RUNNER_BACKPRESSURE`): while it exists no lead starts; its first line says why | `slowedDown`, `startBlock`, `poll` | [ALE-1371](https://linear.app/aaalexliu/issue/ALE-1371): the start check knew nothing of a slowdown it did not see in its own reading | New, no history |
| `PI_AUTH_PROFILE`, `PI_CODING_AGENT_DIR`, `JOB_RUNNER_CONFIG`: the variables a lead keeps | `KEEP_ENV`, `envScript`, `agentDir` | [#68](https://github.com/aaalexliu/pstack-pi/pull/68); `JOB_RUNNER_CONFIG` so `ticket.ts` reads the runner's config | Log does not show it |
| `--dry-run` | `main`, `poll` | [#61](https://github.com/aaalexliu/pstack-pi/pull/61) | Log does not show it |
| `--once` | `main` | [#61](https://github.com/aaalexliu/pstack-pi/pull/61) | Log does not show it |
| Ticket line `Lead model:` or `Implement model:` | `workFor` | [#61](https://github.com/aaalexliu/pstack-pi/pull/61), [#68](https://github.com/aaalexliu/pstack-pi/pull/68) | Log does not show it |
| Ticket line `Review model:` | `workFor` | [#61](https://github.com/aaalexliu/pstack-pi/pull/61) | Log does not show it |
| Ticket line `Needs: screen` | `needsScreen`, `runningEntry`, `startMessage` | [#68](https://github.com/aaalexliu/pstack-pi/pull/68). [#108](https://github.com/aaalexliu/pstack-pi/pull/108) made it a note for other leads | On 7 of 12 tickets. 57 "Not starting" log lines before [#108](https://github.com/aaalexliu/pstack-pi/pull/108), none since |
| Ticket line `Start at:` | `startHold`, `nextMove` | [ALE-542](https://linear.app/aaalexliu/issue/ALE-542): a one-off meant for a later day sat in Backlog, or undelegated, until someone moved it | New, no history |
| Linear: the ticket's "blocked by" relations (`inverseRelations` of type `blocks`) | `blockersOf`, `nextMove`, `poll` | [ALE-452](https://linear.app/aaalexliu/issue/ALE-452): a ticket queued behind another had to sit in Backlog until someone moved it | New, no history |
| Linear: the ticket's priority (`priority`: 1 Urgent to 4 Low, 0 none) | `poll` | [ALE-541](https://linear.app/aaalexliu/issue/ALE-541): the runner started any Todo ticket when a slot was free, so leads parked "not now" follow-ups in Backlog | New, no history |
| tmux: each pane's session and folder (`list-panes -a`). A folder `<lead worktree>-<KEY>` in a lead's session is a sub-lead, which holds a lead slot | `subLeads`, `poll` | [ALE-1378](https://linear.app/aaalexliu/issue/ALE-1378): on 2026-12-17, with `maxLeads` 4, four leads ran with 5 sub-leads beside them | New, no history |
| `review.ts`'s round files in `$TMPDIR/job-runner-reviews`, and each reviewer's Pi session log: a running reviewer holds a lead slot | `reviewers`, `reviewsDir`, `poll` | [ALE-1378](https://linear.app/aaalexliu/issue/ALE-1378): the same evening 2 reviewers ran beside them | New, no history |
| The repo label | `workFor` | [#61](https://github.com/aaalexliu/pstack-pi/pull/61) | 12 tickets |

### Timers and schedules

| Mechanism | Where | Paid for by | Fired |
| --- | --- | --- | --- |
| Poll every `pollSeconds`, with no webhook | `main` | [#61](https://github.com/aaalexliu/pstack-pi/pull/61) | Ran until 2026-11-17 09:56 EST. Passes: log does not show it |
| Routine check, then the checkout update, every `pollSeconds` | `main`, `createDueRoutines`, `redeploy` | [#70](https://github.com/aaalexliu/pstack-pi/pull/70), [#160](https://github.com/aaalexliu/pstack-pi/pull/160) | Runs; 0 routines to file. Checkout update: new, no history |
| Heartbeat every 30 s, with a webhook | `main`, `serve` | [#110](https://github.com/aaalexliu/pstack-pi/pull/110) | Since 2026-11-17 09:56 EST. Log does not show it |
| Backup poll every 10 minutes, with a webhook | `main`, `serve` | [#110](https://github.com/aaalexliu/pstack-pi/pull/110). None found | Every 10 minutes for 10 minutes; 0 "missed:" lines |
| Quiet limit while idle: `stallMinutes` | `checkStall`, `heartbeat` | [#105](https://github.com/aaalexliu/pstack-pi/pull/105): a lead sat idle for 21 hours | 1 nudge |
| Quiet limit while busy: `toolQuietMinutes`; a reviewer's log quiet that long no longer holds a lead slot | `checkStall`, `heartbeat`, `reviewers` | [#105](https://github.com/aaalexliu/pstack-pi/pull/105) | 0 |
| 500 ms between Escape and the nudge | `checkStall` | [#105](https://github.com/aaalexliu/pstack-pi/pull/105) | 1 |
| An event the lead's log does not show is typed again at most once in 60 s | `pass` | [#112](https://github.com/aaalexliu/pstack-pi/pull/112): a dialog can swallow typed text | New, no history |
| Webhook timestamp window: 60 s | `serve` | [#110](https://github.com/aaalexliu/pstack-pi/pull/110): the endpoint is public, so a replay must fail | Log does not show it |
| Linear 429: wait `Retry-After` or 60 s, then try again, with no limit | `gql` | [#107](https://github.com/aaalexliu/pstack-pi/pull/107) | 0 "rate limit hit" lines |
| A state or assignee change within 2 s after an integration's link is the integration's | `eventsOf` | [#107](https://github.com/aaalexliu/pstack-pi/pull/107): an opened PR looked like a person's move | Log does not show it |
| Routine Linear call and token command: 30 s limit | `createDueRoutines` | [#70](https://github.com/aaalexliu/pstack-pi/pull/70) | 0 |
| Routine schedule: `daily HH:MM`, `weekly Mon HH:MM` | `parseSchedule`, `lastDue` | [#70](https://github.com/aaalexliu/pstack-pi/pull/70) | 0 |
| Ping: 10 s limit, then one log line | `ping` | [#220](https://github.com/aaalexliu/pstack-pi/pull/220): a ping must never hold up the runner | New, no history |
| A failed pass waits for the next pass | `poll`, `main` | [#61](https://github.com/aaalexliu/pstack-pi/pull/61) | 0 "failed" lines |
| A failed start waits for a new event | `poll`, `writeState` | [#109](https://github.com/aaalexliu/pstack-pi/pull/109): 62 asks in 26 minutes | 0 failed starts on disk |

Size limits are not in the ledger: 100 sub-issues, 50 relations to a ticket (a Todo ticket with more waits, and says why), pages of 25, a 1 MB webhook body, a 1 MB log tail and a passed event cut at 1,500 characters.

## Config

The runner reads `~/.config/job-runner/config.json`, or the file named by `JOB_RUNNER_CONFIG`. Start from [config.example.json](config.example.json).

| Field | Meaning |
| --- | --- |
| `linearTokenCommand` | A shell command that prints a Linear token for the runner's app user. The lead gets the same token |
| `ghTokenCommand` | Optional. A shell command that prints a GitHub token; the lead and its subagents get it as `GH_TOKEN` |
| `team` | The Linear team key, such as `ENG` |
| `runnerUser` | The app user's name as Linear shows it on the delegate field |
| `askAssignee` | Your name in Linear. Asks mention you, and only your comment answers one |
| `repos` | Linear label name to `{path, base, worktreeRoot, merge}`. `path` is a local clone with an `origin` remote. `worktreeRoot`, optional, is the folder for that repo's ticket worktrees, for a Mac where git picks the SSH key or Pi picks its login by folder; default the top-level `worktreeRoot`. `merge`, default true: with false, the repo's leads never merge and ask you to, as the merge gate section says |
| `models` | `lead` and `review`, each a `pi --model` value. The lead passes `review` to its reviewer. Pick `review` from a different model family than `lead`, such as OpenAI against Anthropic, so the reviewer does not share its author's blind spots |
| `thinking` | The lead's `pi --thinking` level. Default `high` |
| `pollSeconds` | Seconds between polls with no webhook, and between routine checks and checkout updates. Default 30 |
| `webhookSecretCommand` | Optional. A shell command that prints the Linear webhook signing secret, such as `security find-generic-password -s linear-runner-webhook -w`. Without it the runner polls every `pollSeconds` |
| `webhookPort` | The port on 127.0.0.1 the webhook listens on, at `/linear`. Default 8787 |
| `maxLeads` | Leads that run at once. Default 2 |
| `maxSwapInsPerMinute` | `vm-slot` boots no VM while the Mac swaps more pages than this a minute back in, and the [slowdown monitor](#the-slowdown-monitor) counts the Mac slowed down above it. Default 150000, between the fast and slow builds on alex-m1 |
| `vmLocalFallbackSlots` | VMs `vm-slot` may run on this Mac while the VM host does not answer ssh or runs on battery. Default 1; 0 makes runs wait for the host |
| `stallMinutes` | Minutes with no session log write, while the lead is idle, before the runner nudges it, and again before it starts an investigator. Default 5 |
| `toolQuietMinutes` | The same limit while a tool or model call is in flight; the nudge first presses Escape to stop it. Default 60 |
| `host` | The host name the status comment uses for `ssh`. Default: this Mac's name |
| `worktreeRoot` | The directory for ticket worktrees, unless a repo names its own, and always for `.state/`, `running.json` and the folders with no repo |
| `pingUrl` | Optional. A [healthchecks.io](https://healthchecks.io) ping URL, such as `https://hc-ping.com/<ping-key>/<host>-job-runner`. The runner fetches it after each pass that succeeds: each backup poll with a webhook, each poll without one. Give the check a period of 10 minutes with a webhook, or a few `pollSeconds` without, so it emails you when the pings stop |
| `routines` | Optional recurring tickets: `{name, schedule, repo, title, prompt}`. See below. For a one-off, see [Scheduled tickets](#scheduled-tickets) |

Every `pollSeconds`, [routines.ts](routines.ts) files the latest due run of each routine as a Todo issue delegated to the runner, labelled `repo`, titled `<title> (<date>)`, with `prompt` as its description. A `schedule` is `daily HH:MM` or `weekly Mon HH:MM`, in this Mac's local time; the runner refuses to start, `--dry-run` included, on any other. A routine that fails, or whose token command or Linear call passes 30 s, is logged and retried next poll, without holding up tickets. The description ends with the marker `runner-routine <name> <due time>`, and the runner skips a run whose marker already exists, so a restart never files twice. After downtime it files only the latest missed run. From then on it is an ordinary ticket.

`JOB_RUNNER_PI`, `JOB_RUNNER_TMUX` and `JOB_RUNNER_SYSCTL` replace those binaries, and `JOB_RUNNER_BACKPRESSURE` the backpressure file. The tests use them for stubs.

## Run it

```sh
node runner/runner.ts --dry-run
node runner/runner.ts --once
```

`--dry-run` prints each ticket's next move and writes nothing. `--once` runs one full poll, with no webhook server, and exits; leads keep running in tmux. For a daemon, copy [launchd.example.plist](launchd.example.plist) to `~/Library/LaunchAgents/local.job-runner.plist`, fill in the placeholders, and `launchctl bootstrap gui/$(id -u)` it. Its `PATH` must reach `node` 24 or later, `pi`, `gh`, `git`, `curl` and `tmux`, and `gh` must be logged in to the account that pushes. Run the runner from a pstack-pi checkout: it loads `subagent-done.ts` and the prompts from there.

The [slowdown monitor](#the-slowdown-monitor) is a second agent: copy [slowdown.example.plist](slowdown.example.plist) to `~/Library/LaunchAgents/local.runner-slowdown.plist`, fill in the same placeholders, and bootstrap it. It runs once a minute, reads the runner's config, and logs one line a run to `~/Library/Logs/runner-slowdown.log`. Point it at the runner's checkout, so it moves to new code with the runner, and at the runner's named `node`, so macOS shows the same name for both.

## How the checkout gets updated

The daemon updates the checkout it runs from, which is `~/dev/pstack-pi-runner` on alex-m1, by itself. Every `pollSeconds`, between passes, it runs `git fetch origin main`. When HEAD is behind `origin/main`, it runs `git checkout --detach origin/main` and logs `Moved the runner checkout ...`. So the next lead and the next `review.ts` round run a merged `runner/` change within one poll, with no manual step. A running lead keeps its system prompt, and it reads any prompt or script it opens after the move at the new commit.

- When the move changes the runner's own code (`runner/*.ts`, tests aside), the runner waits for queued passes, exits, and launchd (`KeepAlive`) starts it on the new code. Leads keep running in tmux.
- A checkout on a branch never moves. A checkout with local edits, staged or not, doesn't move either, and the runner logs the edits as an error every poll until they go. To deploy again, commit or drop the edits, or check the checkout out detached.
- `--once` and `--dry-run` never move the checkout. Installing the Pi package (`pi update`) is a separate step.

## Set up the webhook

1. Make a signing secret and store it: `security add-generic-password -s linear-runner-webhook -a "$USER" -w "$(openssl rand -hex 32)"`. Set `webhookSecretCommand` to `security find-generic-password -s linear-runner-webhook -w`. Or copy the secret Linear shows in step 3 into the keychain instead.
2. Expose the local port with Tailscale Funnel: `tailscale funnel --bg --https=10000 --set-path=/linear http://127.0.0.1:8787/linear`. `tailscale funnel status` prints the public URL.
3. In Linear, Settings > API > Webhooks > New webhook: the Funnel URL ending in `/linear`, team ALE, and the data change events Issues, Comments and Issue labels. Paste the secret from step 1 as the signing secret, or put Linear's into the keychain.
4. Restart the runner. It logs `Listening for Linear webhooks on 127.0.0.1:8787/linear`. Comment on a delegated ticket: the comment gets 👀 within seconds.

## Test it

```sh
node --test runner/*.test.ts
```

The tests use a fake Linear behind an injected `fetch`, stub `pi`, `tmux` and `sysctl` scripts, and real git repos in a temp directory. They make no network calls.

### Budgets

The runner is meant to stay thin. [budget.test.ts](budget.test.ts) holds it to [budget.json](budget.json) in two ways, and CI runs it on every push and pull request.

- **Counts are strict: one in, one out.** The budgets cover four counts: writes and processes, remembered facts, timers and schedules, and config fields. The first three are the row counts of the [mechanism ledger](#mechanism-ledger); the fourth is the `Config` type. A PR that adds one must remove one of the same kind.
- **Sizes are loose ceilings.** `runner.ts` fails above 1,150 lines and `prompts/lead.md` above 1,700 words. They are alarms, set well above today's sizes, so a bug fix never meets them.

An ordinary PR does not touch `budget.json`. A PR that cuts mechanisms lowers the count budgets to match. To raise a budget or a ceiling, get Alex to record the new number in the decision log of `~/dev/agent-memory/orchestration/README.md` first.

What the count check cannot see: [ledger.test.ts](ledger.test.ts) checks the ledger against the code for config fields, state files, Linear mutations and tmux commands. It does not check timers or in-memory facts. Those two counts hold only while review keeps the ledger true.
