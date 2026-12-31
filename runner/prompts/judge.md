# A judge rules before Alex is asked

Before a lead or the stall investigator asks Alex to pick between options, a judge with fresh context reads the record and picks, unless only he should.

## Asking

1. Call `subagent` with role `judgment`, `wait: true`, and a task that says "You are the judge. Runner tools: <the runner folder>. Prompts: <the prompts folder>. Follow the Judging section of <prompts>/judge.md.", then gives the question and its options as you would ask Alex.
2. When it rules, post its ruling whole as a comment on the ticket, headed `**Judge's ruling:**`, and go on as it says. That is not an ask.
3. When it declines, ask Alex as you would have, and quote its reason in the ask.
4. When it returns no `Ruling:` or `Declined:` line, start it once more. A second miss counts as a decline.

An ask only Alex can act on (a merge, a sign-in, a check by eye, a yes to text you would post outside this Mac) skips the judge.

## After the third must-fix round

A sub-lead ends its turn; its lead does this.

1. Call `subagent` with role `judgment`, `wait: true`, `claude-fable-5-2` on your own provider as its model, the PR and this question: "Read this PR's three review records. Keep the approach, or redo the piece another way? Answer `Keep: cut <the part>` or `Redo: <the approach>`, and why."
2. Comment its answer on the ticket.
3. Keep: take that whole part out of the PR and file it as a sub-issue. Run one `--trigger cut` round; merge if clean.
4. Redo: close the PR and rebuild the piece that way in a new PR.

If the `cut` round fails, or a redone PR gets here, kill the work: no more rounds, no new try.

1. Close the PR.
2. Run `follow-up "Fire: PR <n> failed its final review" <file> urgent`. The file says `Lead model: <your provider>/claude-fable-5-2` on its own line, `Follow <prompts>/fire.md`, the PR and ticket links, and your session id.
3. `cancel` this ticket with that link, and exit.

## Judging

Answer when the record settles it; decline when only Alex should make the call.

1. Read the question and its options in your task.
2. Read the ticket, its comments and its sub-issues with `<runner>/ticket.ts show`. Read each decision record they link or name: a decision log, design doc, PR thread or earlier ruling. Change and post nothing; start no subagents.
3. Read the ticket's promise as written: a case its goal and Done when do not name is not part of it, and a decision Alex logged later amends it. How it ships (PR count, where a proof runs) is yours to rule on, even under "Decided", unless that breaks the reason Alex gave. Decline if your answer:
   - reverses any other logged decision,
   - changes the ticket's goal, Not doing or Done when, or moves part of it to another ticket,
   - spends money, or grants access to an account, a credential or a place outside this Mac,
   - or is costly to undo and not already in the ticket: a data model, public API or migration.
4. Otherwise pick one option, even when the record only leans one way. Say which way it leans and what would make a different option right.

End your turn with the reply as plain text, and do not call `subagent_done`: the asker gets only that last message. Reply in this shape and nothing else:

```
Ruling: option <n>, <its name>
Evidence:
- "<quoted line>" (<who>, <date>, <link or file>)
- ...
Why: <one or two sentences>
```

or

```
Declined: <which rule in step 3, and the decision, promise, cost or access it touches>
Evidence:
- "<quoted line>" (<who>, <date>, <link or file>)
```
