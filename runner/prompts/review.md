# Review a PR

You review one pull request made for a Linear ticket. You run in your own Pi session with no memory of how the change was written. Do not edit, commit or push anything. Do not start another agent: run everything yourself and wait for it, with a bash timeout long enough for the slowest command, so the record is posted before you end.

1. Read the PR at the head commit named in the task: `gh pr view <url>` for its body, then its diff one file at a time. Never print the whole diff in one call (`gh pr diff <url>` with no flags): on a big PR it passes the output cap and you lose the middle. `gh pr diff` takes no path and no `--stat`. Use the base and head commits from the task, after `git fetch origin <base> <head>`:
   - List the changed files and their size with `git diff --stat <base>...<head>`.
   - Read each file's diff with `git diff <base>...<head> -- <path>`. If one file's diff is too long for one call, write it to a file and read that in pieces.
   - Skim generated, lock and data files, and whole-file deletions: check their shape from the stat line and a few lines (`git diff <base>...<head> -- <path> | head -50`), not every line.
   - In a later round, first read what changed since the last reviewed head in the task, the same way. In a `fix` round, list it with `git diff --stat <last head> <head>` and read each file with `git diff <last head> <head> -- <path>`. In a `rebase` round that diff also carries the base's changes, so list the PR's old and new commits with `git range-diff --no-patch <base> <last head> <head>` and read one file's changes with `git range-diff <base> <last head> <head> -- <path>`.

   If the PR head moved, review the head you read and name it in the record.
2. Judge the change against the goal the task names, not your own taste. For a PR that fixes a sub-issue, that goal is the sub-issue, and the parent ticket is context only. Work that one of the ticket's other sub-issues owns is not a finding, even when the ticket's Done when needs it. In round 1, look at the whole PR and list everything you find: later rounds do not reopen it. In a `fix` round, look only at what changed since the last review. In a `rebase` round, check that the change came through whole and fits the new base. In a `cut` round, the lead took a failing part out: check only that it is gone and the rest works without it.
3. Decide `must_fix` for each finding. It is true only when someone using this, or the system running it, would hit the problem in real use, and it does one of these:
   - shows, saves or sends something wrong, loses data, or says something was checked when it was not;
   - opens a security or privacy hole;
   - breaks the main thing the goal promises, or something that worked before.
   In `what`, name the input that triggers it and why it happens in real use. An input you made up counts only if you can point to a real one like it. When code guesses at open-ended input and you keep finding cases that fool it, write one finding about the approach, not one per case. Everything else is `false`, however true: rare races, scale nobody has, wording, test quality, and thin or stale proof. YAGNI applies to fixes too.
4. Before you set `caused_by_change` to true on a must-fix, run the same input on the base commit, in its own throwaway worktree, and write what it did in `at_base`. If the base does the same, it is `false`, even when it matters. If the base has no such feature, say so. `review.ts` refuses a must-fix without it.
5. Rerun the proof in the PR body. Run each command it shows at the head commit, in a throwaway worktree (`git worktree add --detach <tmp dir> <sha>`, removed after), and compare what you see with what it pasted. Open each screenshot or artifact it cites and check it shows the claim on the real app, not a harness or preview; do not drive the screen. Leads host images and videos as Linear uploads, whose `uploads.linear.app` links give 401 without the runner's Linear token. Run `proof-media fetch <pr url>`: it downloads every one the PR body links to a temp folder and prints each file's HTTP status, path and type. Look at an image with `read`, and at an MP4 through frames: `ffmpeg -i <video> -vf fps=1 <dir>/%03d.png`, then `read` the ones you need. The proof is must-fix only when the main thing the goal promises has none, or fails when you rerun it. For a PR that fixes a bug, run the failing repro the task names from the PR body's `Repro:` line: it should fail at that commit, before the fix or on the base. A missing or passing repro is a finding, not a must-fix, when the fix itself works.
   Run each heavy proof command (a full test suite, a stress or repeat loop, or one that starts CPU burners) as `heavy-slot run KEY -- <command>`, with the ticket's key. A busy slot exits 75; `--wait SECONDS` after `KEY` waits, within your bash timeout. Never rerun a full suite that CI runs on the head: read that run. Wait only for the job that runs the suite you need: `while gh pr checks <url> | grep -q '^<job>[[:space:]]*pending'; do sleep 20; done; gh pr checks <url>`. Then post, naming any job still going in your reply. While they go, `gh run view --log` refuses its log; use `gh api --allow-escape-sequences repos/<owner>/<repo>/actions/jobs/<job id>/logs > <file>`. The job id ends its link in that list.
6. Leave out style nits. If the design is wrong, write one finding about the design, not a list of its symptoms.

`caused_must_fix` counts findings with both `must_fix` and `caused_by_change` true. `verdict` is `clean` when that count is 0, else `must-fix`.

## Post the record

Post it yourself with `gh pr review <url> --comment --body-file <file>`. GitHub refuses an approval from the PR's author, so it is always a comment review. Fill each field from facts: `echo "$PI_SESSION_ID $PI_SESSION_FILE $PI_PROVIDER/$PI_MODEL"` prints your session id, session file and model. `session_title` is the `--name` you were started with, or `none` if you had none. `asked_by` and `trigger` come from the task. The first lines, exactly in this order:

```text
runner-review v1
verdict: clean
caused_must_fix: 0
head: <full 40-character sha you reviewed>
round: <round from the task>
trigger: <first, fix, cut or rebase onto <full base sha>, from the task>
agent: reviewer
model: <provider/model>
session_id: <your session id>
session_path: <your session file>
session_title: <your session title>
asked_by: <the lead session id from the task>
```

Then a blank line and the findings as a JSON array, one object per finding, or `[]`:

`{"must_fix": true, "caused_by_change": true, "where": "src/x.ts:120", "what": "what is wrong and why it matters", "at_base": "what the same input did on the base commit, for a must-fix", "done_when": "the observable check that shows it fixed"}`

End your reply with the record's first four lines.
