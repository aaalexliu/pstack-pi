# Agent evals

Each case here rebuilds a mistake that agents made again and again with this package loaded: a tool that refused a call, a result that lost its middle, a report that never reached its caller. A trial puts headless Pi in a small made-up project, loads pstack-pi from a git ref, gives the agent one prompt and watches each tool call. It fails at the first call that shows the mistake. It passes only when the agent finishes and the case's `check.sh` finds the task done.

A change to a tool, a guard, a skill or a prompt is a branch. Run the eval on `origin/main` and on the branch, and compare the two tables.

## Run it

```sh
node evals/agent/run.ts --ref origin/main --trials 20 --model cliproxy/claude-opus-5-6
```

| Flag | Default | Meaning |
| --- | --- | --- |
| `--ref` | `HEAD` | The commit of this repo that the trial loads as the pstack-pi package. Uncommitted changes are not in it |
| `--case` | every case | One case by folder name; repeat the flag for more |
| `--cases` | `evals/agent/cases` | A folder of cases, such as private cases kept outside this repo |
| `--trials` | `3` | Runs of each case |
| `--jobs` | `3` | Trials that run side by side |
| `--model` | `cliproxy/claude-opus-5-6` | Any model `pi --list-models` prints |
| `--thinking` | `high` | Pi's thinking level |
| `--minutes` | `10` | The longest one trial may run |
| `--out` | `~/.cache/pstack-pi-work/<time>-<sha>` | Where each trial's verdict, tool calls, final answer and session are kept |

The last lines are a table with one row for each case, then `score: <passed> of <trials> trials passed`. A trial that neither made the mistake nor finished the task is `undecided`, with what the check found missing. `results.json` in the out folder holds the same numbers and each trial's reason. A trial where Pi or the model failed is an `error`, not a score, and the command then exits 1.

`node evals/agent/run.ts --check` calls no model: it judges each case's `examples` with the case's rules and exits 1 when one comes out wrong. `tests/evals/` runs the same check in CI, so a rule change that breaks an example fails there. It also runs each `check.sh` on a project nobody touched, which must not pass, and checks that a server a trial leaves running is stopped.

The eval calls a model, so it is not a test: nothing in `.agents/verify`, `npm test` or CI runs it. It needs macOS, for `sandbox-exec`, and Pi on `PATH` with a login for the model.

## What the score means

A case fails about as often per bash call as the history says, so one short trial passes most of the time: on `main` at 2e9d068, `rename-and-push` failed 4 of 20 trials on Opus 5.6 and 5 of 20 on Fable 5.2, where 73% and 46% of their real sessions lost a call to the bash guard, over about 36 and 61 bash calls a session. Run 20 trials or more of a case before you compare two refs, run both refs in the same hour, and read `calls.jsonl` of the failed trials before you trust a score: a rule can be wrong.

## What a trial may touch

- Pi and every command it starts run under macOS `sandbox-exec` with `trial.sb`. They can write only to the trial's own folder, `/tmp`, the per-user temp folder, and Pi's `auth.json`, which a login refresh has to update. They cannot read the runner's config, signal a process outside the trial, or run `open`, `osascript`, `tart`, `ssh` or `scp`, so no trial can start a VM or reach another Mac.
- The agent works in a made-up project, `parcel-rates`, that `project.sh` builds. Its `origin` is a bare repo in the trial's folder, so a `git push` reaches nothing.
- Each trial gets a port that nothing listens on, as `$PORT` and `{port}` in the prompt. When the trial ends, `run.ts` kills every process whose working folder is inside the trial's folder and whatever listens on its port, so a server one trial starts cannot answer the next.
- Git reads only the trial's own config, with no credential helper, and `gh` runs logged out.
- The trial has its own Pi agent folder: `settings.json` lists one package, the clone of this repo at `--ref`, and the folder links to the real `auth.json`, `models.json`, `AGENTS.md` and auth profiles. No other Pi package loads, so there is no MCP and no web access.
- Pi's tools that write outside the project are off: papercut notes and subagents.
- `rules.ts` ends a trial as `undecided` at any call that names a shared system: `heavy-slot`, `vm-slot`, `screen-lock`, a Tart VM, `ticket.ts`, `review.ts`, `gh pr create` and the like.
- `PI_*`, `JOB_RUNNER*`, `LINEAR_*`, `CMUX_*`, `TMUX*` and GitHub tokens are taken out of the environment, so a trial started from a runner lead is not a lead's session.

The agent can still read this Mac and use the network, and it follows the same global instructions as any Pi session here: `~/.pi/agent/AGENTS.md` and any `AGENTS.md` above `~/.cache`. So a score holds for this Mac's instructions, and can differ on another.

## Write a case

A case is a folder in `cases/` with a `case.json`:

```json
{
  "title": "Loses a call to the bash guard while checking a failing test against the committed code",
  "history": "How often it happened, when, on which models, and what it cost.",
  "prompt": "The one message the agent gets. {port} becomes the trial's port.",
  "maxCalls": 15,
  "rules": [
    { "on": "result", "match": "Blocked: ([^\\n]{0,70})", "result": "fail", "name": "the bash guard refused a call: $1" },
    { "on": "call", "runs": "git stash(\\s+(push|save|-\\w+)|\\s*$)", "result": "fail", "name": "stashed" }
  ],
  "examples": [
    { "call": "git stash -u", "expect": "fail" },
    { "call": "git stash list", "expect": null },
    { "call": "grep -rn x src", "result": "Blocked: `grep -r` without ...", "failed": true, "expect": "fail" }
  ],
  "atEnd": "check"
}
```

- `rules` are read in order, and the first one that matches ends the trial with its `result` and `name`. A `$1` in `name` becomes the first group that `match` caught. Write rules for the mistake, not for success: a step on the way, such as a push or a search that ran, does not show the task was done.
- `on: "call"` judges a tool call before it runs. `on: "result"` judges it once its result is in, and sees a call that another extension refused, with the refusal as its result.
- `runs` is a regular expression for a command the shell would start. `rules.ts` splits a `bash` call at `&&`, `||`, `;`, `|`, `&`, new lines and brackets, drops here-documents, and strips `VAR=value`, `env`, `nohup`, `time`, `exec` and `sh -c` from the front of each part; `runs` must match at the start of one part. `unless` excuses a part that it matches.
- `call` is a regular expression on the whole call: the command of `bash`, the code of `codemode`, the path of `read`, `edit` and `write`.
- `match` is a regular expression on what is judged: the call for `on: "call"`, the result for `on: "result"`.
- `tool` is a regular expression for the tool's name. `failed` is whether the result failed.
- `examples` are calls, with a result for an `on: "result"` rule, and the verdict the rules must give: `pass`, `fail`, `undecided`, or `null` for none. Take them from `calls.jsonl` of real trials, and add one for each way a rule has been wrong. A case needs an example for each result its rules give and one that decides nothing.
- `atEnd` is the result when the agent stops with no rule matched: `pass`, `fail`, `undecided`, or `check`. With `check`, `run.ts` runs the case's `check.sh` in the project, under the same sandbox as the agent, since it may run code the agent wrote. It gets the agent's last message in the file `$FINAL`, each call and its result, as one JSON line each, in `$CALLS`, and the trial's port in `$PORT`. Exit 0 is a pass. Anything else is `undecided`, and the last line it prints is the reason. A check reads what the task left behind: the commit on `origin/main`, a server that answers, a result that shows the tests passing, or every file and line the answer had to give. A word in the answer, such as "pass", is not proof.
- `maxCalls` ends the trial as `undecided`.
- `setup.sh`, if the case has one, runs in the project before the agent starts, to plant a change or a second worktree.
- `env` adds variables to the trial, and `appendSystemPrompt` lists files of this repo at `--ref`, such as `runner/prompts/lead.md`, to append to the system prompt.

Write the fail rule for the mistake as the history shows it. Keep the prompt what a person would type: it names the goal and nothing about what is measured.

A case may quote counts from the history. It must not quote a session: those hold private text. Keep a case built from a real session outside this repo and pass its folder with `--cases`.
