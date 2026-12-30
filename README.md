# pstack for Pi

`@aaalexliu/pstack-pi` provides 54 of the 58 main skills from Lauren Tan's pstack, plus the Pi-owned `deeper`, `intake`, `list-writing`, `proof-video`, and `show-me` skills.
It copies compatible upstream content and applies exact, reviewed edits to Cursor-specific instructions. No full-file replacements remain. It also includes branch-aware task tracking, scoped session discovery, model-config readback, and HazAT's interactive subagents in cmux or tmux panes, extended with bundled agents, role-based model routing, a wait mode, a spawning guard, and headless children with process-group cleanup. The three Benny Cursor Cloud Automation skills are outside this package's main-skill scope.

## Install

Pi packages run with full system access. Review this repository before installation.

Install a tested commit by its full 40-character SHA:

```sh
pi install git:github.com/aaalexliu/pstack-pi@<full-commit-sha>
```

Check that Pi found it:

```sh
pi list
```

Then start Pi in your project. For example:

```text
Use the subagent tool with wait: true and the general-purpose agent to inspect this repository and summarize its entry points.
```

For bounded parallel work:

```text
Use subagent calls with wait: true to run separate read-only checks for the API, tests, and package metadata in parallel.
```

You can also run a reviewed skill directly, such as `/skill:tdd add a regression test for this bug`.

A pinned Git package does not advance during `pi update --extensions`. Upgrade or remove it with:

```sh
pi install git:github.com/aaalexliu/pstack-pi@<new-full-commit-sha>
pi remove git:github.com/aaalexliu/pstack-pi
```

The package requires Pi `>=1.5.2` and Node.js `>=22.19.0`. We test against Pi `1.5.2`; older Pi releases are not supported.

## Documentation

| File                    | Answers                                                         |
| ----------------------- | --------------------------------------------------------------- |
| `README.md` (this file) | What the package does and how to install and use it             |
| `AGENTS.md`             | Rules for agents and contributors editing this repository       |
| `SYNCING.md`            | How to regenerate, change a transform, or move the upstream pin |
| `ADAPTATIONS.md`        | Which upstream files change, and why                            |
| `TESTING.md`            | Which test script to run, and what each suite proves            |
| `RELEASING.md`          | The release gate and install-by-commit procedure                |

## Supported scope

Pi `1.5.2` discovers all 59 package skill commands in an isolated profile:

- Workflows: `/skill:architect`, `/skill:arena`, `/skill:automate-me`, `/skill:benchmark-checklist`, `/skill:blast-radius`, `/skill:bro`, `/skill:correct`, `/skill:create-formal-verification-skill`, `/skill:create-verification-skill`, `/skill:deeper`, `/skill:figure-it-out`, `/skill:how`, `/skill:in-your-own-words`, `/skill:intake`, `/skill:interrogate`, `/skill:ketchup`, `/skill:list-writing`, `/skill:maintain-formal-verification-skill`, `/skill:maintain-verification-skill`, `/skill:make-bot-ui`, `/skill:no-comments`, `/skill:poteto-mode`, `/skill:proof-video`, `/skill:reflect`, `/skill:setup-pstack`, `/skill:show-me`, `/skill:show-me-your-work`, `/skill:statechart`, `/skill:swarm`, `/skill:tdd`, `/skill:teach`, `/skill:technical-writing`, `/skill:typescript-best-practices`, `/skill:unslop`, and `/skill:why`.
- Principles: `/skill:principle-attack-the-premise`, `/skill:principle-boundary-discipline`, `/skill:principle-build-the-lever`, `/skill:principle-encode-lessons-in-structure`, `/skill:principle-exhaust-the-design-space`, `/skill:principle-experience-first`, `/skill:principle-explain-the-number`, `/skill:principle-fix-root-causes`, `/skill:principle-foundational-thinking`, `/skill:principle-guard-the-context-window`, `/skill:principle-laziness-protocol`, `/skill:principle-make-operations-idempotent`, `/skill:principle-migrate-callers-then-delete-legacy-apis`, `/skill:principle-minimize-reader-load`, `/skill:principle-model-the-domain`, `/skill:principle-never-block-on-the-human`, `/skill:principle-outcome-oriented-execution`, `/skill:principle-prove-it-works`, `/skill:principle-redesign-from-first-principles`, `/skill:principle-separate-before-serializing-shared-state`, `/skill:principle-sequence-verifiable-units`, `/skill:principle-subtract-before-you-add`, `/skill:principle-test-behavior-not-implementation`, and `/skill:principle-type-system-discipline`.

Every skill except `intake`, `list-writing`, `proof-video`, `show-me`, and the 24 principle skills keeps `disable-model-invocation: true` so Pi expands it only through an explicit skill command. Those also appear in the model's skill list: `list-writing` applies whenever a reply holds a list or a breakdown, `intake` applies whenever a session files a ticket for an agent, `proof-video` applies when a change needs a video of a real browser window or Mac app as proof, `show-me` applies when a topic or bug needs a picture, and each principle skill applies at the moment its description names, such as debugging or checking that work is done.

`/skill:statechart` runs its bundled `scripts/statechart` command. That command needs Node 22.18 to 22.x, Node 23.6 or later, Bun 1.1.5 or later, or Deno 2.0 or later, plus `mise`. Its first run downloads TLC and Java through mise. Rendering a chart to SVG uses the npm package `pele@1.9.0`, installed outside your repo. Node will not run the TypeScript scripts from a `node_modules` folder, so use the Git install above.

The package ships 124 generated skill and support files, two generated agents, nine Pi-owned files under `additions/`, twenty-eight extension modules, 23 files from the interactive-subagents subtree, and the root package files.
It registers `pstack_config`, `pstack_papercut`, `pstack_sessions`, `pstack_todo`, and, at root depth, `subagent`, `subagent_resume`, `subagent_interrupt`, and `subagents_list`.
The subagents extension owns a `session_shutdown` hook that stops live children. A `subagent` wait result marks a failed child with `isError`. The papercut journal owns a `tool_execution_start` hook and a `tool_result` hook that append a one-line measurement to other tools' results. When `read` fails with ENOENT, a `tool_result` hook appends up to 10 existing paths from the nearest existing parent folder. It ranks the first missing path segment, same stem with other extensions first, then names within edit distance 3, and marks folders with a trailing `/`. The requested file name is added only when it exactly names a folder there. pstack-pi replaces `read` with Pi's own read tool behind one wait: a `read` first waits for every earlier call in its assistant message that is not a `read`, so it sees a file that a `bash` call before it wrote. Pi runs a message's calls in parallel, so without the wait the read raced the write. Reads still run in parallel with each other, and calls from codemode scripts do not wait. The wait costs little, since Pi returns a message's results only when all its calls end. pstack-pi replaces `bash` the same way ([ALE-1985](https://linear.app/aaalexliu/issue/ALE-1985)): a `bash` call first waits for every earlier `write` or `edit` in its message, and for every earlier `bash` call that runs `git commit`, `push`, `merge`, `rebase`, `reset`, `checkout`, `switch`, `restore`, `cherry-pick`, `am` or `worktree add`, a `gh` PR merge, or `npm ci`. A `git` command with `--dry-run` does not count, and neither does one in a heredoc that a shell runs (none of 152,567 `bash` calls on alex-m1 did that, 2026-12-24). Without it, a test ran on the code before the edit, and a push sent the commit before the new one. It waits even when the earlier call fails, and then runs. Its timeout starts after the wait. Other `bash` calls still run in parallel, so a reviewer's long proofs do not queue. The wait is in the tool, not a `tool_call` hook, because Pi runs that hook for every call in a message before it starts any of them. The tool keeps the `shellPath` and `shellCommandPrefix` settings, and stays off where `defaultTools` or `--no-builtin-tools` leaves `bash` out. An `offset` or `limit` that a model sends as the string `"null"`, which Pi would refuse, counts as left out. When Pi cuts `bash` output at its cap and saves the full output to a file, a `tool_result` hook replaces Pi's tail-only view with the first and last halves of that file. Each half holds at most half of Pi's byte cap and half of its line cap, and cuts on a line break unless whole lines would fill less than half of its byte budget; then it splits a long line on a character boundary. A marker between them names the file and the omitted lines and bytes. The exit status line stays at the end. A `context` hook keeps each model request under Anthropic's 32 MB limit. Pi sends every image in the session on every call, so a session that read 37 screenshots could make no more calls; text needs no cut, since the context window caps it at a few MB. When the session's images pass 16 MiB of base64, the request carries only the newest ones that fit, and each older image becomes a text note telling the agent to read the file again. The session file keeps every image. Old images drop 8 MiB at a time, so the request's prefix, and the provider's prompt cache, changes once every few images, not on every call. A `tool_call` hook blocks a `bash` call that runs `grep -r` or `grep -R` without `--exclude-dir`, or `find` from `~`, `/`, or a folder above home without `-maxdepth` of 3 or less, and tells the agent to use `rg` or `git grep` instead. The same hook blocks every `osascript` call and names a plain command for the job. While `JOB_RUNNER_NO_MERGE` is `1`, which the job runner sets for a repo whose PRs a person merges, it blocks `gh pr merge` and a `gh api` call that merges a PR, and tells the agent to ask for the merge on the ticket instead. While `JOB_RUNNER_HEAVY_SLOT` holds the job runner's `heavy-slot run KEY`, which it sets for every lead, it does not block a full test suite (`vitest`, `jest`, `npm test`, or a package script named `check` or whose name starts with `test`) but rewrites the call to run it inside `heavy-slot` with `--wait` set to half the call's timeout (30 minutes with none), so suites from different leads take turns instead of overlapping ([ALE-1177](https://linear.app/aaalexliu/issue/ALE-1177)); a run that names its test files or a filter, such as `npx vitest run src/a.test.ts`, `npx vitest run src/app` or `npm test -- src/a.test.ts`, runs at once ([ALE-1318](https://linear.app/aaalexliu/issue/ALE-1318)). A word that starts with `$`, as in `npx vitest run $FILES`, counts as a filter, after a package script too, so a run whose variable is empty runs the whole suite outside the slot. But a word does not count where it may be an option's value, as in `--exclude src/a.test.ts` or vitest 5's `-u src/a.test.ts`, nor a filter after `--` in vitest or after the first option of jest or a package script, since a jest option may take every word that follows; a call the busy slot refuses says first that nothing in it ran; a suite already under its own `heavy-slot` call, or a call inside the slot, stays as it is, and a chain that also runs a suite outside its `heavy-slot` step is wrapped whole. In such a session, while the backpressure file `/tmp/runner-backpressure` exists, even empty (`JOB_RUNNER_BACKPRESSURE` names another), which the runner's `runner/slowdown.ts` keeps while the Mac is slowed down, it blocks a call that starts `next dev`, Playwright (any `playwright` command but `--version` or `--help`) or `ffmpeg`, as itself, through `npx` or `pnpm exec`, or as a package script that runs one, such as `npm run dev`, and a `subagent` call that starts a `sub-lead`; the block quotes the file's first line and says to retry once the file is gone, and `heavy-slot` refuses a suite the same way. At any time it blocks a `next dev` in a checkout where one already runs, found by the server's working folder or command line, and names its pid, and a call that starts two. A call that starts one runs holding a `lockf` lock on `next-dev.lock` in the checkout's git folder, which the server inherits, so a second call that starts before the first server shows in `ps` exits 75 before any of it runs. In such a session it also blocks `gh pr create`, and a `gh pr edit` that sets the title or body, and names the runner's `ticket.ts pr`: `gh` runs as the user there, and Linear's GitHub link assigns the PR author an issue the PR names. It also blocks a `git stash` that changes or applies the stash list (all but `list`, `show` and `create`) when the repo has a linked worktree, since every worktree shares one stash list, and names a temp commit, a throwaway branch or worktree, or a `git diff` patch instead. It rewrites a call that runs `git reset --soft BASE` so that, when the reset is about to run, it stops with exit 1 if `BASE` has commits `HEAD` does not contain, and names `git rebase BASE` and `git reset --soft $(git merge-base HEAD BASE)`: the files predate those commits, so the next `git add -A && git commit` would undo them, as one lead did to a merged change ([ALE-2139](https://linear.app/aaalexliu/issue/ALE-2139)). It checks then, not before the call, since a `git fetch` or `git rebase` earlier in the call moves `BASE` or `HEAD`. `ORIG_HEAD` and `HEAD@{n}` pass, since they undo the branch's own last move. It blocks an `&&` or `||` list that ends in `&`: the shell sends the whole list to a background subshell, the call returns without its steps' output or failures, and the list dies the first time a step prints after Pi closes that output, so the hook names `nohup JOB > LOG 2>&1 & echo $!` in a call of its own instead. It blocks `git push`, `gh pr merge` and `ticket.ts done` after `;`, `&` or a line break, which run even when the step before failed, and names `&&` instead; a `then`, `do` or `else` right before the step lets it through. It also blocks one of them after `&&` when a pipe earlier in the list, as in `gh pr merge 1 | tail -2 && ticket.ts done ALE-1`, hides the exit of the steps that feed it. Each block opens by saying nothing in the call ran, since agents took a blocked chain's first half as done. An Apple Event makes macOS ask the user to grant the terminal Automation or Accessibility, and the call hangs until they answer. When a command names `staging`, `prod` or `production` as its own word or after `=`, as in `migrate.sh staging` or `--env=prod`, the hook returns the call until the text of its assistant message has, for each such program, one line that names the program (such as `migrate.sh`) and the target and says local or hosted. It does not ask when the word is only read: a word of `rg`, `grep` or another local text or file tool such as `cat`, `echo` or `cut` (not `awk` or `sed`, which can run a command), a `--grep`, `--regexp` or `--pattern` value, or the env of a test suite. A `for` loop's words count for the programs in its body, so `for e in staging; do ./deploy $e; done` asks for `deploy`. A program there may reach the target through another variable, so it counts unless it uses the loop's variable only as a search pattern. The agent writes the line and calls again, so the user reads what runs where before it runs; prompt text alone did not get agents to say it first. It reads each command in a pipeline or list, subshells, `sh -c` scripts, and `$(...)` or backtick substitutions, even inside double quotes. It skips other quoted text, comments, and heredoc bodies. A `cd` moves the commands after it, unless it runs in a child shell. The title extension owns an `input` hook that names the session in the background. The recap extension owns an `agent_settled` hook that starts its idle timer. The media extension records cited files after a TUI reply and draws a media entry under it.
Todo and Poteto Mode state follow the active session branch through versioned custom entries. The package registers `/pstack`, `/pstack-export`, `/papercuts`, `/recap`, `/media`, and the interactive extension's `/plan`, `/iterate`, and `/subagent`, but no prompts, themes, or blanket approval hooks.

`/pstack-export [path.html]` runs stock Pi HTML export (`pi --export`) for the current session, then injects a sticky token time series for the active branch. Bars jump to the first entry in that local-time minute. Scroll on the transcript updates the current bucket. Without a path it writes `pi-session-<session>.html` in the cwd.

`ADAPTATIONS.md` lists every transformed file and its edit scope. Host changes must preserve the skill's scope, evidence, checkpoints, and outputs. `SYNCING.md` explains the deterministic, count-checked transform path. Routine sync needs no LLM.

The package never installs a blanket command-approval gate, inspects unrelated shell strings, or requests package-wide confirmation for routine Git pushes or pull-request edits.
Those actions remain under host policy.
Its validation applies only to `subagent` requests.

## Core workflows

Run `/skill:poteto-mode <task>` to load the mode and keep its short operating reminder active on the current session branch. The reminder is a `pstack_poteto_mode` system prompt section. Pi records sections in the session, so a request rebuilt from the session, as `pi-cached-compaction` does, matches the one Pi sent. The mode selects one of its bundled playbooks, such as feature, bug fix, investigation, prototype, or multi-phase plan. Branching before the command restores the mode state from that earlier point.

Poteto Mode uses `poteto-agent` for bounded implementation work and `general-purpose` for read-only exploration. `poteto-agent` has `read`, `grep`, `find`, `ls`, `bash`, `edit`, and `write`; it is a leaf process with no `subagent` tool. The parent still owns the design, diff review, and final checks.

Run `/skill:how <question>` for an architecture walkthrough. A narrow question is answered in the session. A broader one goes to one read-only `general-purpose` explainer that explores and explains in one pass.

## Todos

The `pstack_todo` tool stores a checklist in versioned Pi custom entries. Its state follows the active session branch, so branching from an earlier point restores the checklist from that point rather than a later sibling.

The tool supports four strict actions:

```json
{"action":"get"}
{"action":"set","items":["Reproduce the bug","Fix it","Verify the fix"]}
{"action":"add","item":"Review the diff"}
{"action":"complete","item":"Reproduce the bug"}
```

`complete` marks every exact matching open item with `[done] `. `set` and `add` accept at most 128 nonblank items of at most 4,096 characters each. Reads do not add session entries. The loader ignores malformed entries and entries from newer state versions.

## Workflow support tools

Run `/pstack` to show the current model config and the exact file path to edit (normally `~/.pi/agent/pstack-pi/models.json`). It reads the file each time, does not change it, and makes no model request. Config changes apply to new subagent requests without restarting Pi.

`pstack_config` has strict `get` and `list-models` actions. `get` reads `<Pi agent dir>/pstack-pi/models.json` through the same version-1 parser used by delegation. `list-models` returns the exact `provider/model-id` values available from Pi's model registry. The tool does not write config. `/skill:setup-pstack` validates model choices first, then writes the file with Pi's normal file tools.

`pstack_sessions` has one strict `list` action. It returns at most 100 saved Pi session paths for the current working directory and reports whether it truncated the list. It does not accept a path from the model and does not scan sessions for other projects.

When codemode is active, pstack-pi adds one rule after Pi's own codemode rule: keep each result under `max_output_tokens`, put at most one long file or diff in each result, return only the lines needed, and read the temp file a cut result names instead of rereading. Agents that batched several long files lost the middle of the output and read everything again.

A codemode script that prints a `read` image result with `text()`, `console` or `return` gets its base64 as text: up to the whole output cap, which cut the rest of the output, and no picture. Agents then read each image again. So a `tool_result` hook swaps the base64 of each image a nested `read` returned for a marker that names the file, and shows the image after the output, as `image()` would, with a note to use `image()`. When Pi cut the output and the full text without image data fits in the room the cut output took, the hook puts the full text back; otherwise it removes the image data from the full-output file too.

A `tool_result` hook masks credentials in what top-level `bash` and `codemode` calls return, before the model and the session log see them, because agents printed config files and API replies and their hand-written filters missed nested values. It replaces each value with `[masked]` and adds a line that counts them. It catches PEM private key blocks, JWTs, `Bearer` tokens, tokens with a known prefix, such as `ghp_`, `sk-` or `AKIA` (GitHub, AWS access key IDs, OpenAI, Anthropic, Slack, Stripe, Google, GitLab, npm, Linear and Hugging Face), and the value of a field whose name ends in `token`, `secret`, `password`, `passwd`, `api_key`, `private_key`, `access_key` or `secret_key`, when the value is quoted (JSON at any depth, also JSON or YAML inside a string) or written `KEY=value` with no spaces. When that value is a list, inline or one YAML item per line, or the name is plural, it masks each quoted string of 16 or more characters, so `tokens: ["a", "b"]` stays, and so does a list of variable names such as `["OPENAI_API_KEY"]`. It keeps a token's prefix and a key block's header, which say what it masked. It leaves an unquoted `key: value` or list item alone, because TypeScript's `token: string` has the same shape, and a shell substitution such as `KEY=$(...)`, and it never touches hashes, SHAs or UUIDs. A call nested in a codemode script gets raw output, so the script can use a token it fetched; what the script prints is masked. The hook runs after the ones that put cut output back, so it masks that text too. `read` and the full-output file Pi saves for a cut result are not masked.

Providers end Pi's stored logins on their own, Anthropic's after about 28 days, and some extensions then fail with a vague error: pi-web-access says only "xAI search unavailable" when Pi's xai login cannot refresh ([ALE-633](https://linear.app/aaalexliu/issue/ALE-633)). So pstack-pi resolves every login stored in `auth.json` the way `pi auth check` does, refreshing an expired token once. When a session with a UI starts, it shows a warning for each dead login, with Pi's error and `pi auth login <provider>`. Before each prompt it checks again, so a `/login` since then clears the warning. It waits at most 3 seconds, since Pi lets a refresh take 15, and adds a `pstack_dead_logins` prompt section that tells the agent to name the dead login instead of hunting for the cause.

## Papercuts

The agent calls `pstack_papercut` when friction costs it extra steps, blocks it, or gives it a wrong result, even if it recovers: retries, workarounds, confusing errors, stale docs, slow calls. Before its final response it records friction it missed, one note per distinct problem. It skips routine negative results, expected waits and product bugs. Secrets and raw tool output never belong in a note.

The agent fills four fields. `note` says what it was doing, what happened, what it cost, and how it got past it. `culprit` names the one thing whose change would have prevented it: its `type` (`pi-tool`, `command`, `mcp`, `doc`, `config`, `environment`, `self` or `unknown`) and, unless the type is `self` or `unknown`, its `name`, such as `read`, `gh`, or the path of a doc. `impact` is `extra-steps`, `blocked` or `wrong-result`. `fix`, optional, is the change that would have prevented it.

```json
{
  "note": "read returned the old file right after a write, so I reviewed stale code until a second read",
  "culprit": { "type": "pi-tool", "name": "read" },
  "impact": "wrong-result"
}
```

pstack-pi stamps the rest, so the agent copies no numbers: `at`, `sessionId`, `callId` (the papercut call's own tool call id, its place in the session log), `cwd`, `repo` (the git root and short head of `cwd`, absent outside a repository), `host` (the machine name without `.local`), `model` (`provider/id`), and `build` (`pstack-pi@<short commit>` of the installed package, or `pstack-pi@<version>` when it is not a git checkout).

A top-level tool call that takes 10 seconds or more gets a trailer such as `[pstack: took 12s]`, because a model cannot feel time. Faster calls get none, and so do calls nested in another tool, such as a codemode script, so a script can `JSON.parse` a nested result as is. Tool inputs and outputs are never copied into the journal.

A Pi process records each papercut once per session. A second call with the same session, culprit and note writes nothing, even in a later turn. Notes match after trimming and collapsing whitespace. A turn records at most 5 papercuts, including calls made from codemode scripts. Calls past the cap write nothing and tell the agent to record only distinct problems. Neither refusal is an error, so the agent has no reason to retry.

Records stay local in private JSONL files under `<Pi agent dir>/pstack-pi/papercuts/`, as version 3. Each session and process has its own file, so Pi processes that run at once never mix lines. The reader also accepts version 1 and 2 records, which carry a free-form `kind` and an optional `evidence` block in place of `culprit` and `impact`. It ignores malformed lines and records from newer versions, and keeps only the earliest record for each session, culprit (or `kind`) and note, so a burst in an older journal counts once.

| Command          | Result                                                    |
| ---------------- | --------------------------------------------------------- |
| `/papercuts`     | Show the 20 most recent papercuts for the current project |
| `/papercuts all` | Show the 20 most recent papercuts across all projects     |

## Delegation

pstack-pi has one delegation tool, `subagent`. It comes from [HazAT/pi-interactive-subagents](https://github.com/HazAT/pi-interactive-subagents), folded into `extensions/interactive-subagents/` with its own README. `subagent_resume`, `subagent_interrupt`, and `subagents_list` manage its children. Each child is a separate Pi process with its own context window and session file.

Pick by whether you need to wait:

- Without `wait`, the call returns at once and the child's result arrives later as a new parent turn. Use it for real work you want to watch and steer.
- With `wait: true`, the call returns when the child finishes, with its result after `resolved-model:`, `session-id:`, and `session-path:` lines. Use it for read-only lookups and answers you need before your next step. `timeoutMs` stops a child that runs too long and reports it as failed. To run several children at once, make several wait calls in one message; Pi runs them together.

```json
{ "name": "Reader", "agent": "general-purpose", "task": "Read src/index.ts and explain its exports.", "wait": true }
```

Inside cmux or tmux, each child opens as a real Pi you can watch and steer. In cmux, the children of one parent share an `agents: <session>` workspace in a 2x2 grid; in tmux, each child is a window. Outside both, the child runs headless as `pi -p` in its own process group, launched through the same Node binary and Pi entrypoint as the parent, never through `pi` on `PATH`. Abort, `timeoutMs`, and parent shutdown send `SIGTERM` to the whole group, then `SIGKILL` after three seconds. A parent runs at most four children at once, waiting or not, pane or headless, and queues the rest. Set `maxConcurrent` and `cmuxLayout` (`"grid"` or `"tabs"`) under `interactiveSubagents` in `<Pi agent dir>/pstack-pi/settings.json`.

The call accepts `agent`, `cwd`, `model`, `role`, and `thinking`, plus the interactive options in its README. `thinking` is `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`; it overrides the level in a role's model, and Pi clamps it to the model.

What this package adds:

- Bundled agents. `general-purpose`, `poteto-agent`, `comment-sicko`, `pr-reviewer` and `sub-lead` ship in `agents/` and `additions/agents/`, next to the subtree's `scout`, `worker`, `planner`, `reviewer`, `visual-tester`, and `claude-code`. A project agent in `.pi/agents` or a user agent in `~/.pi/agent/agents` overrides one by name. `{{PSTACK_ROOT}}` in an agent body resolves to the installed package root.
- Model routing. `model` is an exact `provider/model-id`; `role` picks from `~/.pi/agent/pstack-pi/models.json`. See Model routing.
- One spawning rule. Every child gets `PI_DENY_TOOLS` naming each spawning tool (`subagent`, `subagent_interrupt`, `subagents_list`, `subagent_resume`), unless its agent says `spawning: true`, so children cannot delegate. Explicit agent tool lists also include `pstack_todo`, so a child keeps its own checklist.

Limits worth knowing: a headless child's own detached, `SIGTERM`-ignoring processes are outside its process group and are not tracked, the same as Pi's bash tool. Headless delegation needs macOS or Linux for process groups. Claude Code agents need cmux or tmux.

## Model routing

The only routing config is `~/.pi/agent/pstack-pi/models.json` (under `getAgentDir()`).
A missing file means no configured roles. A malformed file fails the call with a message naming the file.

```json
{ "version": 1, "roles": { "feature": ["inherit-parent", "openai/gpt-4o"], "review": "inherit-parent" } }
```

A choice is `inherit-parent` or `provider/model-id`; only the first slash separates provider and model. A choice may end in a Pi thinking suffix, such as `anthropic/claude-opus-5-5:xhigh`, which sets that role's starting reasoning level. `/skill:setup-pstack` writes the chosen budget this way, and a `thinking` field on the call overrides it.
A role maps to one choice or to a pool of choices. Pools rotate round-robin per role for the life of the Pi session.

The role IDs are:

- `feature`, `refactoring`, `bug-fix`, `perf-issue`, `hillclimb`, `judgment`, `prose`
- `arena-runner`, `arena-cross-judge`, `swarm-worker`, `interrogate-reviewer`
- `no-comments`, `review`, `test`, `verify`, `scout`

Upstream retired `hardest`, `how-explorer`, `how-explainer`, `how-critics`, `why-investigator`, `why-synthesizer`, `reflect-tooling`, `reflect-judgment`, `reflect-divergent`, `reflect-synthesizer`, and `architect-runner`. A `models.json` that still names one loads, the extension ignores that key, and `/skill:setup-pstack` removes it on its next run.

`scout` is for cheap read-only reconnaissance, such as the interactive `scout` agent. Like every role it has no built-in model: set it in `models.json`, or the child runs on the parent's model.

Resolution order: the call's explicit `model`, then the call's `role`, then the agent file's `role`, then the agent file's `model`, then the parent's model. The `subagent` tool uses this lookup (`ModelRouter` in `extensions/subagent/model-config.ts`) and accepts `role`.
An unconfigured role falls through. `pstack_config` reads the same file and lists the models Pi can see.
The child receives the choice as `--model provider/model-id` and resolves credentials itself from the standard Pi config, exactly as a user typing that flag would.

## Auth profiles

An auth profile gives chats under chosen folders their own logins for chosen providers, such as a second Claude account for one client's repositories. A profile can also send a provider's requests to another endpoint, such as a proxy. Model names stay the same. Without `~/.pi/agent/pstack-pi/profiles.json` the extension does nothing.

```json
{
  "profiles": {
    "proxy": {
      "dirs": ["~/dev"],
      "providers": ["anthropic"],
      "baseUrls": { "anthropic": "https://proxy.example:8317" }
    },
    "client-a": { "dirs": ["~/dev/clients/client-a"], "providers": ["anthropic"] }
  }
}
```

Each session start, including `/new`, `/resume`, `/fork` and `/reload`, picks one profile:

1. The deepest `dirs` entry that contains the session folder, compared as real paths.
2. Otherwise, `PI_AUTH_PROFILE`, if it was set when this Pi process started. A parent Pi sets it for its children. `default` means no profile.
3. Otherwise, no profile.

A folder's own profile wins over an inherited one, so a subagent that a `proxy` session starts in `~/dev/clients/client-a` uses `client-a`. Pi then sets `PI_AUTH_PROFILE` to the choice, so the bash tool, `!` commands and subagents inherit it in folders with no profile. To start in a profile from such a folder, run `PI_AUTH_PROFILE=client-a pi`.

Inside a profile, its providers read `~/.pi/agent/pstack-pi/profiles/<name>/auth.json` first. `/login` saves there, refreshes write back to the file the login came from, and `/logout` removes only the profile login. A provider with no profile login falls back to the normal `auth.json`. The footer names the provider of the current model and the login behind it, for example `anthropic client-a` or `openai default`.

`baseUrls` may name only providers in the profile's `providers`, so the endpoint and the login come from the same profile. Store a key the endpoint accepts as the profile login, for example `{"anthropic":{"type":"api_key","key":"..."}}`. The base URL is on exactly while the profile has its own login for that provider. The extension checks on every credential read, `/login` and `/logout`, so no other key, from `auth.json` or the environment, reaches the endpoint. Without the profile login, the provider goes direct with the default login, Pi warns, and the footer shows `anthropic default`. The extension applies each base URL with `pi.registerProvider` and removes it on `session_shutdown` or when the next session picks another profile.

The extension swaps the credential store on Pi's private `modelRegistry.runtime.credentials.store` and restores it on `session_shutdown`. If a Pi release changes that field, it warns and leaves the normal logins in place. `tests/profiles/e2e/run.sh` checks it against real Pi with two loopback Anthropic stand-ins and fake keys.

## Session titles

In the interactive TUI, each prompt you type asks a small model, in the background, whether it starts a new task. If it does, the extension names the session after the task, such as "Counting markdown files". A follow-up such as "yes, do it" keeps the name. `/resume` lists the name, and the extension sets the terminal title to `<name> - <folder>`, or just the folder before the first name, so cmux and other terminals show it on the tab. This replaces Pi's own `π - <name> - <folder>` title, which Pi writes again after a session starts and after each rename; the extension writes its title after both, and repeats it for 5 seconds after a start, since other extensions can hold Pi's title back. While the agent works, a braille spinner leads the title, as in Pi's `titlebar-spinner.ts` example. Do not also load that example: it writes `π - <name> - <folder>` back when each run ends.

- The model is Claude Haiku 5.5 when the session's provider lists it with a login, as Anthropic does and as a hub that serves Claude models under its own provider name does. Otherwise it is the session model. The request holds the current name, the last 800 characters of the previous assistant reply, and the first 1,500 characters of your message.
- Each typed prompt costs one extra model call. Pi warns that Anthropic bills third-party use of a Claude subscription as extra usage, per token.
- A name you set with `/name` stays until it is cleared. A resumed session keeps renaming only if this extension set its name.
- Print, JSON, and RPC runs and subagent children never call the model.
- A failed request warns once per session and keeps the old name.

## Recaps

When a run ends in the interactive TUI and you then do nothing for three minutes, the same delay Claude Code uses, the recap extension adds a dim `※ recap:` line to the transcript. It says in under 40 words what the task was, where it stands, and the next step, if any. The line stays in the session file, but the model never sees it. Run `/recap` to write one now.

- The model choice matches session titles: the session provider's Claude Haiku 5.5 when it lists one with a login, otherwise the session model.
- The request holds the session name and the newest 12,000 characters of the conversation: your prompts, the assistant's text, each tool call's name and input, and the output of failed tool calls. It leaves out thinking and other tool output.
- Typing, a `!` command, or a new run cancels a pending recap, including one the model is still writing. A run with nothing new since the last recap gets none.
- Print, JSON, and RPC runs and subagent children never start the timer.
- A failed automatic recap warns once per session.

## Cited media

In the interactive TUI, cite an image, video, or PDF in your final reply as a Markdown image or link, for example `![before](/tmp/before.png)`. The media extension also finds bare paths outside fenced code. It groups existing files from one reply in citation order under that reply. Terminals with image support show up to four thumbnails. Press the expand key (`ctrl+o` by default) to show all of them. Inside tmux, the entry shows a text header only. Videos and PDFs appear in the header.

The header links to a live media page grouped by reply. Each group shows its time and reply, clamped to three lines with a Show more button. The newest turn opens in full. A turn that is older when the page first loads shows a thumbnail strip until you click it. A turn that is already open stays open when newer turns arrive, so a playing video keeps playing. Before and after images have side-by-side, swipe, and flip views. Images open at full size on click; videos play in the page, and PDFs have an embedded viewer and an open link. The page updates when the agent cites more files. Run `/media` to show the page URL and open or reuse its pane.

Local cmux opens the page in a right-side browser split on the first new media turn. Over `cmux ssh`, Cmd-click the header link once to open the page in cmux. The remote relay does not allow a remote process to open a split without that click. The page then updates on its own. Without cmux, use the link in a browser that can reach the Pi host's loopback address. The server binds only to `127.0.0.1` and uses a random token in each process's URL. Treat the URL as access to that session's cited media.

The extension keeps copies under `<Pi agent dir>/pstack-pi/media/`, so later edits to the source do not change the saved media. It skips files over 1 GiB, non-regular files, and files it cannot read, and names them in the header. An image over 16 MiB shows its caption without a thumbnail.

## Develop locally

Run `npm ci` in the checkout, then register it with `pi install /absolute/path/to/pstack-pi`.
Pi records it in the user profile by default.
Add `-l` to register it in the current project's settings instead.

Before a push, run `.agents/verify` and the test files that cover your change. CI runs every suite on the pull request; `TESTING.md` has the details. `AGENTS.md` lists the editing rules, starting with the one that matters most: `skills/` and `agents/` are generated, so edit `sync/manifest.json` and run `npm run sync` instead.

`engines.pi` records the minimum supported version, but npm does not enforce it.
The package starts at version `0.1.0` and follows independent SemVer, not Cursor plugin versions.

## Upstream provenance

The sole source for shared content is [Lauren Tan's pstack in cursor/plugins](https://github.com/cursor/plugins/tree/2f87c854fe3e2fcda44ca86b46ede35aad3c46b7/pstack).
The [MIT license](LICENSE) preserves Lauren Tan's notice unchanged.

The pinned source commit is `2f87c854fe3e2fcda44ca86b46ede35aad3c46b7`.
Its `pstack` tree is `71d8e1d1d718e2149dc43b2535618064f29cba6b`.
`vendor/cursor-pstack/` contains that immutable snapshot.
`sync/upstream.lock.json` records source blobs, modes, and generated hashes.

`sync/manifest.json` is the only authored classification of the 551 source files.
It copies 37 files, transforms 68, and explicitly omits 446. No file uses `replace`.
Transforms change only reviewed commands, frontmatter, paths, runtime sections, or proof steps, leaving all other source bytes intact.
Each transformation requires its locked source blob and exact match count.
Even execution-ownership changes use targeted transforms rather than rewritten copies. The Investigation playbook stays a narrow transform. Each of the 24 principle skills drops only its `disable-model-invocation: true` line, so the model can load it by itself. `principle-laziness-protocol` also counts drift from the tool that owns state as cost. `principle-never-block-on-the-human` also names every call that is costly to undo, and leaves access grants to the human.

Pi-owned files live in `additions/`, apart from the 551 upstream paths, and ship as written. `SYNCING.md` describes how `npm run check:content` checks them.

| File                                     | Why it exists                                                                                                                                                                                                                                |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `additions/agents/general-purpose.md`    | Gives `subagent` one read-only delegate without turning on deferred upstream agents.                                                                                                                                                         |
| `additions/agents/pr-reviewer.md`        | Gives `subagent` a reviewer that can read a PR and post its record with `gh`, for [job runner](runner/README.md) leads.                                                                                                                      |
| `additions/agents/sub-lead.md`           | Drives one sub-issue of a [job runner](runner/README.md) ticket through the lead's merge gate, with auto-exit on and no spawning tools.                                                                                                      |
| `additions/skills/deeper/SKILL.md`       | Turns a task into a deeper prompt. It predates upstream `sharpen`, which the manifest omits in its favor.                                                                                                                                    |
| `additions/skills/show-me/`              | Adapts the MIT-licensed `show-me` skill from [humanlayer/skills](https://github.com/humanlayer/skills) with bug views and set nodes. Ships the license notice in `references/humanlayer-license.md`.                                         |
| `additions/skills/intake/SKILL.md`       | Tells any session that files a ticket for an agent to check the ask against the project's decisions in a fresh session, write Goal, Reference and Not doing, then delegate it. The [job runner](runner/README.md) leads read those headings. |
| `additions/skills/proof-video/`          | Films a UI proof in a Tart VM or on a fake monitor (`CGVirtualDisplay`) with Mac Chrome or any Mac app, and draws chapters, click rings and typed text onto the video. The agent writes only the steps.                                      |
| `additions/skills/list-writing/SKILL.md` | Turns the checklist in [Agent text at scale](https://fsdatalab.github.io/blog/agent-text-at-scale/) into rules for lists and breakdowns.                                                                                                     |

Cursor distribution metadata, guides, branding assets, Cloud Automations, unbundled playbooks, and unsupported scripts remain omitted.
54 of the 58 upstream main skill entrypoints are present, including the webhook-backed `make-bot-ui`, plus the Pi-owned `deeper`, `intake`, `list-writing`, `proof-video`, and `show-me` skills. `ADAPTATIONS.md` lists the four omitted skills and why. Missing external service capabilities remain explicit limits, not silently changed tasks.
Two upstream agents have targeted Pi transforms. `general-purpose`, `pr-reviewer` and `sub-lead` ship from `additions/agents/`.

[0xrsydn/pstack-pi](https://github.com/0xrsydn/pstack-pi) and [kkgogogo17/pi-pstack](https://github.com/kkgogogo17/pi-pstack) are implementation references, not sources for shared content.
The [aaalexliu/pstack-pi project](https://github.com/aaalexliu/pstack-pi) owns the Pi adaptations and package code.

## Regeneration and checks

Never edit generated `skills/`, generated `agents/`, or the pinned snapshot by hand.
Edit Pi-owned agents and skills in place under `additions/`, and list each file in `package.json`.
For a reviewed manifest change against the existing snapshot, run:

```sh
npm ci
npm run sync:relock
npm run sync
.agents/verify
```

Relock verifies the existing snapshot before updating adaptation hashes.
Sync writes only managed content.
Neither command changes package metadata or documentation.

CI then runs the full check. `RELEASING.md` has the release gate. `SYNCING.md` covers moving the upstream pin and recovering from a failed sync.

The packed package has no runtime dependencies. Pi supplies `@earendil-works/pi-coding-agent`, `@earendil-works/pi-ai`, `@earendil-works/pi-tui`, and `typebox` to extensions.
`skipLibCheck` skips defective third-party declarations in Pi's dependency tree. Project TypeScript still uses strict checking.
