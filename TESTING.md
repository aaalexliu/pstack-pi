# Testing

## Scripts

| Script | Use |
| --- | --- |
| `npm run static` | `typecheck`, `lint`, `knip`, `knip:production`, `deslop`, `format:check`, `sync:check` and `check:content`, with no tests |
| `npm run lint` | ESLint with type-aware rules over the files `tsconfig.json` includes; a warning fails it |
| `npm run knip` | Fails on a file, export, type or dependency nothing uses, tests included |
| `npm run knip:production` | The same without tests, so an export only a test uses fails it |
| `npm run deslop` | Fails on a new code structure finding from deslop-please, such as a module cycle or a test that sleeps; `npm run deslop:allow` drops fixed findings from its list |
| `npm run format` | Lays out our `.ts` and `.mjs` files with Prettier; `npm run format:check` only reports |
| `npm run test:fast` | Every suite `npm test` runs but the packed real-Pi tests |
| `npm test` or `npm run test:full` | Full suite, the same one `npm run check` and CI run |
| `npm run test:pi` | Pi harness tests and packed real-Pi tests |
| `npm run test:pi:unit` | Pi harness tests without launching Pi |
| `node scripts/poteto-fanout.mjs` | For each Pi session that ran `/skill:poteto-mode`: the subagents it started, the most that ran at once, and which of them tried to start their own. It counts every branch of a session, skips a session that only lists the skill among others, and ignores a last line that Pi has not finished writing. `--help` lists its arguments |
| `scripts/check-python.sh` | Ruff's lint and format, a check for `#` comments, and basedpyright on our Python files. Needs `uv` |

`test:fast` runs the sync, content, pstack, subagent, profiles, title, recap, media, interactive-subagents, and Pi harness test files in one Node test invocation. Files keep separate processes and run concurrently. It skips packed real-Pi tests. `npm test` runs that same set, then the packed tests without repeating the harness tests.

`scripts/run-tests.mjs` discovers test files. New files under `tests/pi/` default to the packed suite unless listed in `PI_UNIT_TESTS`. It also runs the interactive-subagents subtree's files listed in `SUBTREE_TESTS`. It drops `PI_SUBAGENT_*` and `PI_DENY_TOOLS` from the test environment, so tests run from inside a subagent still see a root Pi.

`npm run check` runs `npm run static`, then `npm test`. CI runs the same parts in the checkout and in a clean Git archive with no `.git` directory, on four machines at once. The `check` job runs `npm run static` and `npm run test:fast` in the checkout, and the `archive` job runs both in the archive. The two `pi` jobs run `npm run test:pi`, one in the checkout and one in the archive. The packed tests get machines of their own because one packed test already fills a CI machine's CPU: three files at once on one machine ran 1.5 times faster, not 3, and failed 4 rounds in 10 ([pstack-pi#374](https://github.com/aaalexliu/pstack-pi/pull/374)). Another CI job, `runner`, runs `node --test runner/*.test.ts` on Node 24; `npm run check` does not run those tests. The `check` job also runs `scripts/check-python.sh`, which `npm run check` leaves out because it needs `uv`. All of these run on Ubuntu, where tests that need the macOS `lockf` or zsh skip, so one more job, `macos`, runs `test:fast` and the runner suite on macOS.

GitHub sometimes has no Mac free, and cancels the `macos` job after 15 to 20 minutes with no step run. It happens less with Intel machines, so the job names one: 11 of 84 Intel jobs got no machine on 2026-12-23, against 6 of 15 short Apple-chip jobs on 2026-12-22. When it happens, `.github/workflows/rerun.yml` reruns the job within about a minute, up to GitHub's limit of 50 reruns. So when `macos` shows as cancelled, wait and read the checks again. A job that a person cancelled, or whose tests failed, does not rerun.

The `check` job first runs `gitleaks git` over every commit up to the one it tests, so a secret that a later commit deletes still fails it. `.gitleaks.toml` allows one made-up secret in the tests; the others are joined from pieces, so that scanners do not flag them. `npm run check` leaves this scan out, because it also runs where there is no `.git`.

CI runs once for each push to a pull request, and once for each push to `main`. A push to a branch with no pull request runs nothing. A new push to a pull request cancels the run of its older commit, so that run stops holding a Mac; a run on `main` is never cancelled. A rerun cancels nothing: it waits for the pull request's newer run to end. The `macos` job takes about 16 minutes, the others under 5.

## Lint

`eslint-suppressions.json` counts the known findings per file and rule. A file fails `npm run lint` when it has more findings of a rule than its count, and when it has fewer. After you fix some, run `npm run lint -- --prune-suppressions` to lower the counts. Never raise one: CI runs `scripts/check-suppressions.mjs`, which fails a count above `main`'s and an entry `main` does not have.

In files that are not tests, a function may have a complexity of 10, 50 lines and 3 levels of nesting. `no-undef` is off because `tsc` checks names in `.mjs` files too.

## No comments

Our `.ts` and `.mjs` files hold no comments. `npm run lint:comments`, the second half of `npm run lint`, refuses them with the rule in `scripts/no-comments.mjs`. It runs apart from the other rules so that `--no-inline-config` can apply: a directive in the file cannot switch it off. Say what the code does in a name or a type. Say why it does it, such as an incident, a limit or a trap, in a test's title or a line of the README that covers the file. Do not move a comment into a string constant.

Four forms stay: a `#!` first line, a bare `// @ts-expect-error`, a bare `// eslint-disable-next-line <rules>`, and, in a `.mjs` file, a doc block that holds only type tags with their types and names.

## Dead code

`knip.json` names the entry points: the extensions Pi loads from `package.json`, the runner's commands, and the scripts. Add a new one there.

First try to drop an export only a test uses. If the test needs it, add it to `.knip-suppressions.strict.json` with a one-line reason. `npm run knip:production` also fails when an entry there no longer applies.

`npm run knip` hides Knip's configuration hints. It would ask to remove `ignoreDependencies`, which only the production run needs: Pi supplies those packages, and `scripts/` may use a development one.

## Code structure

`npm run deslop` runs [deslop-please](https://github.com/deterministic-machines/deslop-please) 0.3.0 over the TypeScript and JavaScript files. `scripts/deslop.sh` pins it by sha256 and downloads it into `node_modules/.cache` on first use. It has builds for Apple-chip Macs and Linux only. It finds seven things: a module cycle, a tangle, a field used outside its module, a shallow module (one that exports most of its functions), a directory with more than 15 entries, a file with more than 2,000 lines, and a test that sleeps or reads the real clock.

`.deslop-please.allow` lists the findings that were there on 2026-12-23. Those pass, and a new one fails. Fix a new finding by asking what the code is for, not by moving files until the check passes:

- **Module cycle or tangle**: decide which module sits on which layer, and make the lower one stop using the upper one.
- **Field leak or shallow module**: find how callers use the module and hide the rest behind a narrow interface, all at once, not one export at a time.
- **Wide directory**: group the files by what they are for. Do not make a folder for one file.
- **Long file**: split it where its parts stop sharing state.
- **Time in test**: wait for the thing the test waits for, such as an event, a process exit or a file, or pass the clock in and let the test set it. To poll for a state, call `until` in `tests/until.mjs`. To prove a run did a thing at once, check what it printed or did, not how long it took.

Never add a finding to the list to get past the check. CI runs `scripts/check-suppressions.mjs`, which counts what the list names for each kind of finding, each module of a cycle or tangle counting as one, and fails a count above `main`'s. So a new finding passes only when you fix an old one of its kind in the same pull request. After you fix a listed finding, run `npm run deslop:allow` to drop it: `npm run deslop` fails while the list names a finding that is gone.

Findings in `vendor/`, `skills/` and `agents/` are not counted, because sync writes that code from upstream and nobody edits it by hand. When a sync brings one, add it with `npm run deslop:allow`. `extensions/interactive-subagents/` is counted, because we commit on top of it: a subtree pull that brings a finding has to fix it in a commit on top.

A newer deslop-please can find more in the same code. So when a pull request changes `version=` in `scripts/deslop.sh`, the count is skipped and the check prints that the list starts over. It fails unless the script sets `version` once, on a line that is exactly `version=` and three numbers, so a stray space or a second line cannot pass for an upgrade. Review every line of the list in that pull request, and change nothing else in it: a finding added beside the upgrade is not counted either.

deslop-please skips what a `.ignore` file names, so `npm run deslop` fails while the checkout holds one. To keep ripgrep out of a folder, use `.rgignore`.

The count is per kind, not per finding, on purpose: a rename changes a finding's name, and one shared helper that replaces ten loops is itself a new name. Like every check here, it runs the pull request's own copy of its scripts, so a change to `scripts/deslop.sh` or `scripts/check-suppressions.mjs` needs a careful review.

## The pre-commit hook

`npm ci` in a checkout installs a Git hook through lefthook. On each commit it runs the type check, ESLint, both Knip runs, deslop-please, the format check and `gitleaks git --staged`, side by side, in about 10 seconds. `lefthook.yml` lists them. The checks run on a copy of the tree Git is about to commit, in the git folder, so an unstaged change can neither hide a broken commit nor block a good one. It runs no tests, so you can commit a failing test before its fix. It needs `gitleaks` on `PATH` and refuses the commit without it.

There is no `prepare` script on purpose. Pi installs this package with `npm install --omit=dev`, which would run it with no lefthook there. Lefthook's own install step does the work, and does nothing where there is no `.git`.

## Before you push

Two steps, for any change:

1. Run `.agents/verify`. It runs the runner budget test, `npm run static` and `git diff --check`, takes a few seconds, and runs no suite.
2. If you changed code or tests, run the test files that cover the change, by name, on Node 24:

   ```sh
   node --test runner/review.test.ts
   node --test tests/pstack/search-guard.test.mjs
   ```

   `runner/runner.test.ts` and the five files split from it, `ticket`, `queue`, `reap`, `checkout` and `webhook`, are most of the runner suite, so pick the tests you need from one with `--test-name-pattern`.

Then push to a pull request, a draft if it is not ready, and read its checks. CI runs every suite on it, so do not run a full suite on alex-m1: one fills the Mac for minutes and holds up other work. Elsewhere, `npm run check` runs what the CI jobs `check` and `pi (checkout)` run.

Packed-Pi timeouts caused by other local sessions loading the machine are not product bugs. Rerun the failing file alone before chasing a flake.

A `test:fast` failure seen only on a busy machine comes from a test that races a fixed time. `scripts/test-under-load.sh [runs] [yes processes] [minimum load]` reproduces it: it runs `test:fast` 10 times in a row beside 20 `yes` processes once the load average passes 50, and prints the failing tests of each failed run.

## Runtime

Local measurements on macOS with Node 24.19.0 and Pi 1.5.2:

| Suite | Wall time | Main cost |
| --- | --- | --- |
| `test:fast` | about 10s | Concurrent non-packed files |
| `npm test` | about 56s | Includes all packed real-Pi scenarios |
| `npm run check` | about 59s | `npm test` plus typecheck, sync and content checks |
| `test:subagent` | about 2s | Agent parsing, model routing, todos, and mode state |
| `test:sync` | about 8s | Real Git and filesystem cases; parsers use plain objects |
| `test:pi:unit` | about 3s | Provider, JSONL, package preparation, isolation, and cleanup cases |

These are observations, not timeout limits. CPU load and cold starts affect them.

## What each suite proves

`check:content` validates exact pack membership, YAML frontmatter, dependency closure, local links, file modes, explicit package exposure, and the dry-run pack inventory.

`test:content` rejects duplicate YAML keys, unresolved dependencies, Cursor-only mechanics, undeclared agents, and unexpected runtime registration. Its fidelity tests protect reviewed upstream passages and Pi boundaries, reject full-file replacements, and preserve Interrogate's unchanged sections exactly. They keep genuine protocol identifiers such as review author `cursor` and `CURSOR_AUTOMATION_ID`. The merge-conflict marker test walks the files instead of asking Git, so it also runs in the clean archive.

`test:sync` replays every transform against the pinned snapshot and verifies all copied bytes.

`test:pstack` drives the `pstack` extension against a fake ExtensionAPI: tool and command registration, lifecycle hooks, the todo reducer, and the absence of a blanket command gate. It reads the tool schemas as the providers do: Pi's Anthropic provider sends only `properties` and `required`, so a union at the root would lose every field, and Grok fills an array badly when its strings carry a `pattern`. The masking test nests JSON in JSON strings. At depth d a closing quote follows 2^d - 1 backslashes, and each backslash or quote inside the value adds 2^d more, so the hook takes the first quote whose run of backslashes is 2^d - 1 modulo 2^(d + 1).

`test:subagent` covers bundled agent parsing, model routing precedence and pool rotation, todos, Poteto Mode state, and `/pstack`.

`extensions/interactive-subagents/test/test.ts` is upstream's unit suite plus the ported fork changes: cmux and tmux placement, the agents workspace and its cleanup, force-close, the concurrency cap and queue, pane-gone detection, settings and their last-good fallback, agent discovery including pstack-pi's agents, and the spawning deny list. `test/pstack.test.ts` loads the extension as a root and as a child and checks which tools each gets, and drives `subagent` with `wait: true` against `test/fake-pi.mjs` with no multiplexer: the result and its model and session lines, `timeoutMs` killing the process group, a failing child, abort, two calls side by side, a headless non-wait child, and the evidence rule a review or verify child gets with the notice its parent sees. It also runs real Pi children against a loopback model to check that `subagent_done` returns the child's report and always exits. Both import `@mariozechner/pi-coding-agent`, `@mariozechner/pi-tui`, and `@sinclair/typebox`, which Pi aliases at runtime; devDependencies alias them to the pinned `@earendil-works` packages and `typebox`. Upstream's integration tests need a live multiplexer and model and do not run.

`tests/profiles` checks the auth profiles extension against fake credential stores: folder and inherited profile selection, the launch profile read once per process, logins and refreshes landing in the right file, base URLs applied per profile, and store and base URL restore on shutdown. `tests/profiles/e2e/run.sh` is a manual check against real Pi 1.x and a loopback Anthropic stand-in with fake keys; CI does not run it. It runs one delegation in a private `tmux` server, so a pane child is checked from any terminal. After a resume, the stand-in has the parent run a `bash` call until the resumed child's request arrives, since the parent would otherwise exit before the child it does not wait for. In the same server it switches models in an interactive Pi with Ctrl+P and with `/model` naming the current model, runs `/compact` after a Ctrl+P, and checks the hub key still goes to the hub, because Pi's model list holds model objects built before the profile set its base URL. The extension repairs such a model on `model_select`, before `/compact` can use it, and on `turn_start`, since `/model` naming the current model fires no `model_select`.

`tests/title` checks the session title extension against a fake Pi and model: the first prompt names the session, follow-ups keep the name and new tasks replace it, a `/name` wins, a resumed session keeps renaming, a newer prompt cancels an older request, the Haiku and session-model choice, failures, reply parsing, and the terminal title with no `π - ` prefix and a spinner while the agent works.

`tests/recap` checks the recap extension against a fake Pi, model, and clock: one recap three minutes after a run settles, cancellation by typing, `!` commands, a new run, or typing during the request, no repeat without new conversation, `/recap`, the TUI-only and Pi-version guards, the warning on failure, the renderer, and the transcript and reply cleanup.

`tests/media` checks cited images, videos, and PDFs in reply order against a fake Pi. It covers fenced code, path resolution, skipped files, deduplication, snapshot bytes after a source changes, repeat settles, prompt guidance, and image-capable and text-only renderers. Real loopback HTTP tests cover the token, Host check, HEAD, Range, feed order, conditional polling, and page headers. A fake DOM runs the page script to check that a caption names the file once when the alt text is the file name. Fake cmux tests cover pane reuse, reopening, remote denial, branch rebuilds, resume, shutdown, and header links. The full check does not inspect the page in cmux or test its remote proxy.

`test:pi` packs the package, moves it into an isolated profile, and runs real Pi `1.5.2` against a loopback provider with no credentials. It checks discovery of the shipped skill commands, exact expansion of three sampled skills, arguments, relocated paths, and the declared extension tools. A scripted parent calls `subagent` with `wait: true` to have a real headless bundled child read a fixture, receives the result with its model and session lines, and runs harmless bash containing literal `git push` and `gh pr edit` text. Other runs use a user override in a subdirectory `cwd`, give a child with host default tools no delegation tools, and let `poteto-agent` edit through its tool set. Child requests carry the agent's tools plus `pstack_todo`, `caller_ping`, and `subagent_done`, never `subagent`. The child leads its own process group. Execution-safety tests cover `timeoutMs`, two simultaneous single calls, eight separate calls in one message with a four-child ceiling and one failing sibling, depth rejection, a fake `pi` in `PATH`, and parent `SIGTERM` and `SIGHUP` cleanup. Duplicate-name diagnostics go through Pi's resource-loader SDK because print-mode JSONL does not emit those warnings. `tests/pi/README.md` lists the harness files and bounds.

The packed-Pi files run serially in one process with `--experimental-test-isolation=none`. They share one validated production tarball and resolved Pi executable, but each run gets a fresh extraction, profile, provider, and process group. Custom fixture packages always pack again. Smoke tests check package listing and SDK resource discovery; other scenarios exercise the loaded package through real Pi without repeating those checks.

Individual tests still run concurrent children. The main delegation tests keep a copy of the tarball and `run.json` under the artifact paths printed in test output. Other test profiles are removed. The suite removes its shared pack at teardown. Running one packed test file directly still works; reuse then lasts only for that process.

These checks prove content loading and real tool execution, not model compliance with the skill instructions.

### The fakes in the runner tests

"Test it" in `runner/README.md` says what the runner tests fake. These rules keep them steady on a loaded Mac:

- **Temp folder:** `tests/fake-runner.ts`, which those six files share, points `TMPDIR` at a folder of its own. The runner counts live reviewers from files there, so on a Mac where leads run, real reviewers would take the test runner's lead slots.
- **Leftover processes:** the `heavy-slot`, `screen-lock` and `vm-slot` tests start each command in its own process group and kill every group at the end, so a failed test leaves no orphans. `vm-slot` starts `tart run` in a group of its own, so its tests also stop each fake VM.
- **Killed steps:** a step that a test kills runs `exec sleep`. Without `exec`, a fork can race the kill and leave a `sleep` that holds the lock.
- **Time limits:** a test waits for an event, and a limit in it is loose, since it only has to catch a run that never stops. Under swap, a `heavy-slot` run with a 2 second wait gave up after 5.1 seconds ([ALE-1386](https://linear.app/aaalexliu/issue/ALE-1386)), so its test gives the run a fake `date` and `sleep` that move a clock the test reads. The 60 and 120 second timeouts of the slot tests only end a test whose event never comes.
- **Fake date:** `tests/fake-runner.ts` sets `Date` for each file that imports it, and a test moves it with `clock.pass`. Real timers still run, and `until` keeps a real deadline.
- **Fake VM host:** the `vm-slot` tests give each of two Macs its own `tart`, `pmset` and `vm_stat`. Files in the test folder switch them, such as `down` for a host that ssh cannot reach, `battery`, and `hold-start`, which keeps a VM's start open until a `tart list` breaks it or the test removes the file.
- **Fake `caffeinate`:** it runs its command as a child, so a test can kill `screen-lock` and leave the command running. The real one keeps the command at `screen-lock`'s pid.
- **Fake `tmux`:** `list-sessions` prints each control character as `_`, as the real one does under launchd, with no UTF-8 locale. It is a Perl script that keeps its state in tab-separated files, not a Node script, because the tests start it thousands of times: one lead's start script alone calls it about ten times, and Node takes about 34 ms to start on alex-m1 against Perl's 5. As a Node script it took 69 s of the 122 s that `runner/queue.test.ts` ran ([ALE-2104](https://linear.app/aaalexliu/issue/ALE-2104)).
