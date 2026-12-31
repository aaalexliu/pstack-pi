---
name: intake
description: File a ticket for an agent to build, so the agent starts from the right reading. Use whenever you file or delegate a Linear ticket that an agent runner will work on, or when the user asks you to hand work to an agent.
---

# Intake

A ticket that an agent builds starts while the person who asked is still here. A few short headings, written now, stop most of the surprises that show up after the build. The agent does not need more than this, and the person should not need to read more than this.

## Steps

1. Restate the goal in your own words, not the user's. Show it to them before you file. A misreading costs one line now and a whole build later. Run the check under "Check the ask against what is decided" and show its objections with the goal.
2. Write the ticket with these headings, in this order:

   ```markdown
   ## Goal
   What the work is for, in your own words. One to three sentences.

   ## Reference
   An existing product, screen, file or past ticket it should feel like. Link it.

   ## Not doing
   What is out of scope, so the agent does not build it.

   ## Done when
   The evidence that proves it works: a command and its expected output,
   a screenshot of the real app, or an artifact.
   ```

   `Done when` is required when the result is judged by eye or changes what a user sees, and optional otherwise. Name the evidence itself, not a wish: "`npm test` prints `pass 12`", or "a screenshot of the settings page in the running app shows the new toggle", not "it works". If you cannot name the evidence, the work is not scoped yet: ask the user before you file.

   When the person points at a sketch or mock, link that one under `Reference` and list its parts under `Done when`. Describing it in words is not enough: the agent then builds another style.

3. Add the label that names the repo, if the runner picks repos by label. If the runner config has no repo for that label, the lead stops and asks, so map the label to its repo in the config yourself and restart the runner before you delegate. Do not stop to ask. Add `Needs: screen` on its own line when the work drives the Mac's screen, a browser, or a simulator.
4. Set the ticket's state to `Todo` and delegate it to the runner's app user in the same step, unless other tickets block it. The runner picks up only `Todo` tickets delegated to it. When other tickets block this one, including ones you have yet to file, create it with no delegate, link each blocker as "blocked by", then delegate: the runner can start a delegated ticket within seconds, before a later link exists. Do not assign it to the person: the agent owns it. Leave the assignee empty in the create call itself, because a Linear tool that acts as the person, such as a connector signed in as them, may assign them by default; never create it assigned and then unassign, since each assignment notifies them. The person is assigned only while an agent's ask waits on them (a comment that opens `**Needs @<their handle>:**`, which also @mentions them), and unassigned once they answer. Never assign them on a PR either. Set a priority on every ticket, Urgent, High, Medium or Low, and add one line under Goal on why: the runner tries Urgent first, then High, Medium and Low, so a Low ticket gets a free slot last. For work that should start later, such as a reminder or a check after a release, file it the same way and add `Start at: 2026-12-01 09:00` on its own line: the runner holds the ticket until that time, in its Mac's local time, and a date alone means the start of that day. The runner replies on the ticket with the time it read, or with the format when it cannot read the line. Do not park such a ticket in Backlog.
5. Tell the user the ticket link and the goal line you wrote.

## Check the ask against what is decided

People reverse their own rules without noticing, and a session that has been talking with them tends to agree. So the check runs in a separate session with fresh context, such as a subagent. Give it only three things: the ask as you restated it, the project's design record (its principles, its decision log, and its list of what was tried and dropped; the repo's agent instructions name it when one exists), and the titles of the open tickets. Do not give it this conversation.

Ask it for at most three objections, one line each, each with a link to the line or ticket it rests on:

- The ask breaks a principle or reverses a logged decision.
- The ask brings back something that was tried and dropped.
- The ask overlaps or conflicts with an open ticket.

When the work is costly to undo, ask it one more question: what must be true for this to be the right thing to build, and what is the cheapest way to test that?

An objection with no link does not count. With no objection, say nothing about the check. Otherwise the person answers each one with "amend" or "drop". Amend means the rule changes: add a line to the decision log, or write under Goal that the agent must. Drop means the ask changes or goes.

The check never holds a ticket back. If the person is not there to answer, file the ticket with a `Conflict:` line under Goal for each objection, and follow their newest instruction. If you cannot start a separate session, run the check yourself and say that you did. A project with no design record gets only the open-ticket check.

## Rules

- Ask the user only for what you cannot fill yourself. If they gave no reference, ask once; if they have none, write "None".
- Write "decided" only over what the person said or agreed to. Put your own choices about how to build it, such as how many PRs or where a proof runs, under "My picks", and say the agent may change them for a safer way to the same result. A lead may change how the work ships, but it asks before it goes against any other decision, so a pick filed as one can block the work on a question the person never cared about. When the person does care how it ships, such as docs before the feature, write their reason beside it: the lead then keeps to it.
- Before you file, check that no `Done when` line needs a yes the person has not given, such as access to production data. Get the yes now, or name a proof that needs none.
- Keep each heading short. A long ticket hides the goal.
- Put file and app names that contain a dot, such as `Bao.app` or `notes.md`, in backticks. Linear turns a bare name that looks like a domain into a link to that domain, and editing the ticket afterwards did not remove it.
- Do not leave calls that are costly to undo for the agent, such as a data model, a public API, a migration, money, or anything outside the Mac. Ask the person now, while they are here, and write the answer under Goal. If they cannot answer yet, do not file the ticket.
- Do not build the work yourself in the session that files it.
