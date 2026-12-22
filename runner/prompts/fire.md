# Find out why a PR failed its final review

A lead killed its ticket because a PR kept failing review. Find out why, so it never happens again. Do not revive the work. This replaces `lead.md`'s start note, plan and Build steps: you investigate, ask and exit.

1. Read the PR, all its review records, the killed ticket, and the session logs of its lead and reviewers. Read the prompts as they stood then, and say which of today's rules already stop this.
2. Find the root cause: the first wrong decision, and whether the ticket, the lead, the reviewer, the judge, a prompt or a tool made it. Quote it. "The code had bugs" is not a root cause.
3. Say what prevents it. Prefer a check that cannot be ignored: a type, a lint, a test, a tool that refuses. Propose a prompt line only when no check can do it. Give the file and the exact change, and show where it would have stopped this case.
4. Search Linear for earlier `Fire:` tickets. If one had this cause, say why its fix failed.
5. Keep it to two minutes on a phone. Post it with `<runner>/ticket.ts ask <file>`, with no judge: what died and what it cost in hours and rounds, the root cause, the prevention, and one question, whether to build it. Then exit. Build only after his yes.
