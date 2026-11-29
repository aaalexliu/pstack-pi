# Reviewed Pi adaptations

**No full-file replacements remain.** The production manifest classifies 551 upstream files as 36 copies, 69 exact transforms, and 446 omissions. The statechart test suite and its two dev configs account for 378 of the omissions. Pi-owned content ships from `additions/`, outside the generated folders: the `general-purpose` agent and the `deeper`, `intake`, `list-writing`, and `show-me` skills. None is an upstream replacement.

Every transform starts from the pinned upstream file. It changes exact literal regions with checked occurrence counts; everything else stays verbatim. The importer requires the expected Git blob and locks the transform digest and output hash. Routine sync runs no LLM and performs no fuzzy matching.

The 31 former replacements were rebuilt from upstream, not encoded as whole-file patches of the rewrites. Thirty became targeted transforms. `skills/poteto-mode/playbooks/investigation.md` is a narrow reader-explanation transform, not a copy. Each principle skill, including the new `principle-explain-the-number` leaf, drops only its `disable-model-invocation: true` line. `principle-laziness-protocol` also rewrites its "Minimize the diff" bullet, and `principle-never-block-on-the-human` changes one line and adds one. `benchmark-checklist` is a copy. `correct` only rewrites the Pi skill command. `deeper` lives in `additions/` and has no upstream file. `show-me` lives there too. It adapts HumanLayer's MIT `show-me` skill, not a pstack file, and ships that license notice under `references/`. So does `list-writing`. It, `intake`, `show-me`, and the 24 principle skills are the only skills without `disable-model-invocation: true`, so the model can load them for any list or breakdown, for any ticket it files for an agent, to explain a topic or bug visually, and for the moment each principle names.

The `c742dd6` pin added eight upstream skills. Five ship as narrow transforms: `in-your-own-words`, `create-formal-verification-skill`, `maintain-formal-verification-skill`, `statechart`, and `ketchup`. Three upstream skills are omitted:

- `poteto-help` is a Cursor setup guide that links to the omitted guide pages.
- `ketchup-video` renders a subtitled slide video and embeds it in the reply in place of ketchup's summary. Pi cannot play a video in the transcript, so the reply's main output would become a file path.
- `sharpen` asks the same four questions as the Pi-owned `deeper` addition, which predates the pin.

The package also omits `recall`. It reads only local sessions on one machine, and a separate session search already covers past sessions.

`statechart` ships its 27 runtime scripts as byte-for-byte copies. The `scripts/statechart` wrapper keeps its executable mode and runs `statechart.ts` with Node 22.18 to 22.x, Node 23.6 or later, Bun 1.1.5 or later, or Deno 2.0 or later. Its first run installs TLC and Java with mise and needs the network. The upstream suite under `scripts/test/` and the `scripts/package.json` and `scripts/tsconfig.json` that serve it stay omitted. The runtime never reads them, and the suite needs fast-check, Pele, Java, and TLC. Node refuses to strip types under `node_modules`, so the skill runs from a Git or local-path install, not an npm install. The content checker treats `skills/<name>/scripts/` as code: it checks bytes and mode, not instruction prose.

The `2f87c85` pin cut most skills to shorter texts. `how`, `why`, `reflect`, and `architect` became single files with no reference folders, and `how` and `reflect` lost their subagent panels. Upstream deleted the Orchestrate playbook and `check-plan.mjs`, and added `skills/poteto-mode/worker.md`, which ships because every poteto-mode kickoff points the child at it. Upstream also retired 11 model roles. Pi retires the same roles: an older `models.json` that names one still loads, and the extension ignores that key. Transforms whose upstream text was gone were dropped, not carried forward.

## Transformed files

The manifest contains the exact ordered `find`, `replace`, and `count` values for each file below. The table records why the edits exist, including small correctness fixes kept from the fidelity audit. It does not list copies or omissions; use `sync/manifest.json` for the complete inventory.

| Upstream file | Edit scope |
| --- | --- |
| `agents/comment-sicko.md` | Explicit read tools; the agent traces symbols itself and asks the parent to run `/skill:why`. The parent supplies Git/context and applies proposed deletions. |
| `agents/poteto-agent.md` | Remove the background field and the Cursor model slug; add Pi tools and a bounded implementation role. The skill-read sentence names `{{PSTACK_ROOT}}/skills/poteto-mode/SKILL.md`, so the Cursor plugin-cache search is gone, and principle leaves live under `{{PSTACK_ROOT}}/skills/`. |
| `skills/architect/SKILL.md` | Pi skill command in the invocation hint. |
| `skills/arena/SKILL.md` | Pi command, todos, the full configured `arena-runner` panel with at least two runners, isolated writers, bounded batches of parallel calls, file receipts, and a read-only cross-judge from another vendor, tried in configured order and then from `list-models`. A vendor is the company behind the model line, not the selector's provider. Models or reviewers the user names replace the panel; if one cannot run, the parent says so and asks before substituting. |
| `skills/automate-me/SKILL.md` | Pi skill/session paths, chat choices, bounded history readers, and native skill authoring. |
| `skills/create-verification-skill/SKILL.md` | Pi output paths and command names; use a shell-callable control tool and a file-relative example link. The deliverable becomes an executable `.agents/verify` with `launch`, `doctor`, `drive <feature>`, and `cleanup`, whose no-argument run prints PASS, FAIL, or SKIP per step and the evidence directory. A person and an agent run it the same way, and the job runner already calls it before review. The generated skill points at the command and keeps the proof standards. The interview, feature map, and proof rules stay upstream. |
| `skills/create-formal-verification-skill/SKILL.md` | Pi skill commands, including the three `/skill:statechart` references. The link to `../statechart/SKILL.md` and the rest of the statechart paragraph stay upstream. |
| `skills/create-verification-skill/references/feature-map-example/search.md` | Restore the query and results before recording proof after the clear-query step. |
| `skills/figure-it-out/SKILL.md` | Pi command and todos; bounded readers/writers, parent-owned services, and isolated scratch outputs. |
| `skills/how/SKILL.md` | Replace Cursor's Task spawn with a bounded Pi leaf reader, and answer narrow questions in the session. Check outside-product documentation and separate guarantees from assumptions. Explanations lead with the surrounding workflow, one concrete example, and no coined phase name. |
| `skills/in-your-own-words/SKILL.md` | Pi skill command only. |
| `skills/interrogate/SKILL.md` | Replace only the panel line and the adversary agent. Adversaries run as writable `poteto-agent` children in their own worktrees because each finding needs a run. The brief, verification, and output stay verbatim. |
| `skills/ketchup/SKILL.md` | Pi skill commands. A real Pi session showed a Markdown image in a reply as its alt text only, with the path dropped, so the reply shows each screenshot with the read tool and gives its absolute path. Pi plays no video, so the reply gives video paths. Pi has no `/visualize`, so charts become text bar charts in a code block. Mermaid stays because Pi draws supported Mermaid diagrams in the transcript. |
| `skills/maintain-formal-verification-skill/SKILL.md` | Pi skill commands only. |
| `skills/maintain-verification-skill/SKILL.md` | Pi skill paths/commands, bounded source readers, parent driving, and authorized publication. Drive and fix through `.agents/verify`, treat a skill step that repeats the command as drift, and end a run that changed the command with one no-argument run. |
| `skills/make-bot-ui/SKILL.md` | Replace Cursor routine/secret-card UI assumptions with documented service access and private local secret setup. Keep the webhook protocol. |
| `skills/no-comments/SKILL.md` | Pi reviewer and skill commands; parent applies deletions and owns external checks. |
| `skills/poteto-mode/SKILL.md` | Remove unsupported frontmatter, Cursor plugins, and `Task` defaults. The worker.md kickoff line goes in the `subagent` `task` field. Writers spawn as `poteto-agent` and readers as `general-purpose`. Defaults name `wait: true`, an explicit `role`, bounded parallel batches, and the `/skill:setup-pstack` role map in place of the Cursor rule file. The default model slugs become role models and panel pools, because Pi ships no model ids. Match the model to the job passes the level as the `subagent` `thinking` field, starts from the selector's `:<level>` suffix, keeps the upstream xhigh cap, and drops the fast-slug rule because Pi has no fast mode. Resume names `subagent_resume`. Add Pi boundaries, string-checklist API examples, and one line naming the unbundled playbooks and their fallbacks, because the index derives `playbooks/<title>.md` from each title. Name principle leaves as sibling skills such as `/skill:principle-prove-it-works` so Pi's skill-relative base does not invent `principles/`. Explanations lead with the surrounding workflow, one concrete example, and no coined phase name. During live design discussion, confirm or delegate widespread edits and stop when the user asks why. |
| `skills/poteto-mode/worker.md` | Use the one PR style: area-colon titles and only the Why, What changed, Scope and Verification sections, with risk and rejected alternatives folded into Scope. The rest ships verbatim, because every `subagent` kickoff tells the child to read it first. |
| `skills/poteto-mode/playbooks/investigation.md` | Explanations lead with the surrounding workflow, a concrete example, and no coined phase name. |
| `skills/poteto-mode/playbooks/authoring-a-skill.md` | Replace Cursor built-in create-skill with Pi skill-authoring docs or an installed create-skill / figure-it-out path. |
| `skills/poteto-mode/playbooks/bug-fix.md` | Replace the Cursor loop command and default model with local checkpoints and the bug-fix role. |
| `skills/poteto-mode/playbooks/eval.md` | Replace Cursor agent-transcripts paths with project-scoped Pi session paths. Run poll-and-pack tasks on their role model at `thinking: "medium"` instead of a Cursor model slug. |
| `skills/poteto-mode/playbooks/feature.md` | Replace default models and nested delegation with parent-dispatched leaf implementation. |
| `skills/poteto-mode/playbooks/hillclimb.md` | Replace the default hillclimb model with configured judgment roles; state the Autonomous Run wake gap instead of promising an absent playbook. |
| `skills/poteto-mode/playbooks/multi-phase-plan.md` | Link Prototype at its Pi-installed path; keep upstream's shorter plan and its unit, live, perf, and review gates. |
| `skills/poteto-mode/playbooks/opening-a-pr.md` | Replace Cursor's `/deslop` and built-in PR tool with local diff review, `/skill:no-comments`, and forge CLI. Keep area-colon titles and the four-section PR body: impact-first Why, visual What changed, risk and tradeoffs in Scope, and short pasted proof in Verification. |
| `skills/poteto-mode/playbooks/perf-issue.md` | Use available surface-control tools and configured judgment roles instead of control-skill and default model ids. Retarget the Hillclimb cross-link to a same-directory path. |
| `skills/poteto-mode/playbooks/prototype.md` | Use available surface-control tools instead of assuming a control skill. An observation proves only the contract it ran; rerun it after the contract changes. |
| `skills/poteto-mode/playbooks/refactoring.md` | Replace the default refactoring model and control skill with configured mechanical-edit roles and available surface-control tools. |
| `skills/poteto-mode/playbooks/runtime-forensics.md` | Use available surface-control tools instead of assuming a control skill; parse large artifacts in a bounded leaf task. |
| `skills/poteto-mode/playbooks/trace-forensics.md` | Rewrite `subagent (` phrasing to a bounded leaf task so the content gate stays clean. |
| `skills/poteto-mode/playbooks/visual-parity.md` | Use available surface-control tools and an explicit local loop instead of control-skill and `/loop`. |
| `skills/reflect/SKILL.md` | Use the active Pi transcript, Pi skill paths, and source edits for bundled skills instead of Cursor paths and installed-package edits. |
| `skills/correct/SKILL.md` | Pi skill command only. |
| `skills/principle-attack-the-premise/SKILL.md` | Drop `disable-model-invocation: true` so the model can load it by itself. |
| `skills/principle-boundary-discipline/SKILL.md` | Drop `disable-model-invocation: true` so the model can load it by itself. |
| `skills/principle-build-the-lever/SKILL.md` | Drop `disable-model-invocation: true` so the model can load it by itself. |
| `skills/principle-encode-lessons-in-structure/SKILL.md` | Drop `disable-model-invocation: true` so the model can load it by itself. |
| `skills/principle-exhaust-the-design-space/SKILL.md` | Drop `disable-model-invocation: true` so the model can load it by itself. |
| `skills/principle-experience-first/SKILL.md` | Drop `disable-model-invocation: true` so the model can load it by itself. |
| `skills/principle-explain-the-number/SKILL.md` | Drop `disable-model-invocation: true` so the model can load it by itself. |
| `skills/principle-fix-root-causes/SKILL.md` | Drop `disable-model-invocation: true` so the model can load it by itself. |
| `skills/principle-foundational-thinking/SKILL.md` | Drop `disable-model-invocation: true` so the model can load it by itself. |
| `skills/principle-guard-the-context-window/SKILL.md` | Drop `disable-model-invocation: true` so the model can load it by itself. |
| `skills/principle-laziness-protocol/SKILL.md` | Rewrite the "Minimize the diff" bullet: the smallest change leaves the system correct, goes through the update path of the tool that owns the state, and counts drift and recovery work as complexity. Drop `disable-model-invocation: true` so the model can load it by itself. |
| `skills/principle-make-operations-idempotent/SKILL.md` | Drop `disable-model-invocation: true` so the model can load it by itself. |
| `skills/principle-migrate-callers-then-delete-legacy-apis/SKILL.md` | Drop `disable-model-invocation: true` so the model can load it by itself. |
| `skills/principle-minimize-reader-load/SKILL.md` | Drop `disable-model-invocation: true` so the model can load it by itself. |
| `skills/principle-model-the-domain/SKILL.md` | Drop `disable-model-invocation: true` so the model can load it by itself. |
| `skills/principle-never-block-on-the-human/SKILL.md` | One line: every call that is costly to undo still needs the human, including a data model or public API, a migration, and money, not only irreversible actions. One added line: access is the human's to grant, so name the grant or login a blocked path needs, and switch routes only if the new one keeps the same outcome. Drop `disable-model-invocation: true` so the model can load it by itself. |
| `skills/principle-outcome-oriented-execution/SKILL.md` | Drop `disable-model-invocation: true` so the model can load it by itself. |
| `skills/principle-prove-it-works/SKILL.md` | Drop `disable-model-invocation: true` so the model can load it by itself. |
| `skills/principle-redesign-from-first-principles/SKILL.md` | Drop `disable-model-invocation: true` so the model can load it by itself. |
| `skills/principle-separate-before-serializing-shared-state/SKILL.md` | Drop `disable-model-invocation: true` so the model can load it by itself. |
| `skills/principle-sequence-verifiable-units/SKILL.md` | Drop `disable-model-invocation: true` so the model can load it by itself. |
| `skills/principle-subtract-before-you-add/SKILL.md` | Drop `disable-model-invocation: true` so the model can load it by itself. |
| `skills/principle-test-behavior-not-implementation/SKILL.md` | Drop `disable-model-invocation: true` so the model can load it by itself. |
| `skills/principle-type-system-discipline/SKILL.md` | Drop `disable-model-invocation: true` so the model can load it by itself. |
| `skills/setup-pstack/SKILL.md` | Pi model discovery and version-1 role JSON instead of Cursor rules; keep the budget ask in chat, confirmation, validation, and the verification and formal verification skill offers. Defaults stay `inherit-parent` because Pi cannot assume Cursor's model slugs. Each role's default effort is `high` for `arena-runner`, `arena-cross-judge`, `swarm-worker`, and `interrogate-reviewer` and `xhigh` otherwise; the three budgets move it on upstream's ladder and write it as a `:<level>` thinking suffix on each real selector, capped at `xhigh`, which Pi reads from `--model`. In place of the `# defaults: 3` migration, a re-run drops retired role keys from an existing `models.json` and turns a `:max` suffix into `:xhigh`. |
| `skills/show-me-your-work/SKILL.md` | Scoped Pi sessions, a manual TSV appender, append-only corrections, and explicit selection of a reviewer from another vendor. |
| `skills/statechart/SKILL.md` | Pi skill command in the invocation hint only. Pi renders `mermaid` code blocks in interactive transcripts, so the chart and Pele rules stay upstream. |
| `skills/statechart/references/render.md` | Paint the chart background from `--pele-bg`. Pele draws no full background, so in dark mode a browser showed the light title and edge-label boxes on a white canvas. |
| `skills/swarm/SKILL.md` | Local leaf workers and Pi model roles instead of cloud fields; retain logical coverage across bounded batches of parallel calls. |
| `skills/teach/SKILL.md` | Parent-owned research and available visual tools; keep teaching and progressive-diagram rules. The person is not in this code: workflow and one example first, then file and function names. |
| `skills/technical-writing/SKILL.md` | Change one skill command to Pi syntax; allow short pasted proof in PR bodies and link long output. |
| `skills/typescript-best-practices/SKILL.md` | Remove unsupported paths frontmatter. |
<<<<<<< HEAD
=======
| `skills/unslop/SKILL.md` | Add rule 34 in upstream's one-line style: reject a coined local name for a step or phase. Say what happens, or use a name the code, the docs, or the user already use. |
| `skills/why/SKILL.md` | Present the answer as a workflow and one concrete example before the evidence, with no coined phase name. |
>>>>>>> sync-2f87c85/skills-misc

## Alex's poteto-mode cuts

On 2026-11-28 Alex made poteto-mode the mode he calls by hand and cut it in place ([ALE-385](https://linear.app/aaalexliu/issue/ALE-385)). Each cut below is its own transform. Its reason is his decision, not a host limit, so the fidelity contracts it broke were removed with it. `tests/content/fidelity.test.mjs` fails if a cut route comes back.

| Cut | Where | Decision |
| --- | --- | --- |
| The `PR status` bullet routing to Babysit and Shipping | `skills/poteto-mode/SKILL.md` | Merge gates go; his own rules say how to land a PR. The `shipping chain` contract goes with it. |
| The local Babysit and Shipping gate sections | `skills/poteto-mode/SKILL.md`, in the transform that adds Host boundary | Merge gates go. |
| Babysit and Shipping in the playbook list and in the unbundled-playbooks line | `skills/poteto-mode/SKILL.md` | Merge gates go. |
| "Opening a PR does not start a babysit." | `skills/poteto-mode/playbooks/opening-a-pr.md` | Merge gates go. The `babysit separate` contract goes with it. |
| "no babysit" | `skills/poteto-mode/playbooks/investigation.md` | Merge gates go. |
| The `unslop` and `technical-writing` routes, now one bullet pointing at the user's own writing rules | `skills/poteto-mode/SKILL.md` | Prose routes go; his writing rules apply. |
| "unslopped prose" in the description, now "plain prose" | `skills/poteto-mode/SKILL.md` | Prose routes go. |
| Step 4, "Apply the **unslop** skill to the reply" | `skills/poteto-mode/playbooks/investigation.md` | Prose routes go. |
| `../<name>/SKILL.md` and `../principle-prove-it-works/SKILL.md`, now `/skill:<name>` | `skills/poteto-mode/SKILL.md` | No path climbs with `../`. A path stays only for the mode's own `playbooks/`. |

Two lines keep "shipping" in its plain sense and route to no merge gate: "Shipping UI / IDE / CLI" in `SKILL.md` and "`interrogate` before shipping" in `playbooks/feature.md`.

## Preserved behavior and host limits

Upstream tells each delegating skill to pick a subagent's reasoning level and fast or standard speed. Pi keeps the reasoning level, which the `subagent` tool takes as `thinking`, and drops the speed, because Pi has no fast mode. The transform applies in every file that has the clause.

Removing a tool reference must not remove the work it supported. Pi readers return evidence requests when only the parent can run Git or external tools. The parent owns orchestration and integration. Logical panels and coverage may span several bounded requests; the eight-task limit does not shrink the planned work. Missing service access remains an explicit gap, not a successful step.

Tier A poteto-mode playbooks ship as copies or narrow transforms: `opening-a-pr`, `refactoring`, `pause-safely`, `hillclimb`, `perf-issue`, `authoring-a-skill`, `eval`, `runtime-forensics`, `trace-forensics`, and `visual-parity`. `pause-safely` needed no host edits and is a byte-for-byte copy. `trace-forensics` only rewrites the `subagent (` phrasing that the content gate rejects. Babysit, Shipping, bugbot-triage, Tier B (`autonomous-run`, `session-pickup`, `worktree-cleanup`), Tier C autopilot playbooks, and the other upstream scripts remain omissions. References to still-omitted workflows name the absent file and a local fallback instead of promising an unavailable path.

`tests/content/workflow-contracts.json` records reviewed upstream passages separately from Pi boundary clauses. `tests/content/fidelity.test.mjs` checks both against the package-loaded files, rejects full replacements, and checks that command edits do not alter scratch paths. Production tests replay every transform and verify all copied bytes. These tests check instructions and loading, not model compliance.

## Interactive subagents

`extensions/interactive-subagents/` is a squashed `git subtree` of [HazAT/pi-interactive-subagents](https://github.com/HazAT/pi-interactive-subagents) at v3.7.2, commit `c100577ebf7393a11d098ad9810ec6c269dcfc30`. Its MIT `LICENSE` ships with it. It runs non-blocking subagents in cmux or tmux panes the user can watch and steer. Upstream's names stay: the `subagent`, `subagent_resume`, `subagent_interrupt`, and `subagents_list` tools, `subagent_done` and `caller_ping` in children, and the `/plan`, `/iterate`, and `/subagent` commands. Upstream's `@mariozechner` and `@sinclair/typebox` imports stay; Pi 1.5.2 aliases them.

Each change below is one or more commits on top of the subtree. The first group ports [aaalexliu/pi-interactive-subagents](https://github.com/aaalexliu/pi-interactive-subagents) (fork commit `f767085`) without its tool rename, its `interactive-subagents.json`, or its `agentDirs` setting. `SYNCING.md` explains how to pull a new upstream tag.

| Change | Why | Files |
| --- | --- | --- |
| Force-close finished child panes in cmux. Cleanup runs in `finally`. | cmux 0.65 refuses `close-surface` while the pane still owns a process. The close failed and the parent lost the child's report. A close failure can no longer replace the result. | `pi-extension/subagents/cmux.ts`, `pi-extension/subagents/index.ts` |
| Children get no spawning tools unless their agent says `spawning: true`. | Only the parent delegates. No separate depth variable. | `pi-extension/subagents/index.ts`, `README.md`, `test/pstack.test.ts` |
| Cap running children per parent at `maxConcurrent`, default 4, and queue the rest. | Bounds load. A queued call returns at once and starts when a slot frees. | `pi-extension/subagents/index.ts` |
| cmux puts each parent's children in one `agents: <session>` workspace, as a 2x2 grid or as tabs. The workspace closes only when nothing else is in it. A new workspace waits until cmux accepts its ref. | Keeps children out of the user's own panes. A terminal the user opened there survives, and a child no longer fails to start right after another workspace closes. | `pi-extension/subagents/cmux.ts`, `pi-extension/subagents/cmux-layout.ts`, `pi-extension/subagents/index.ts` |
| tmux opens each child as a window in the parent's session. | Full-size panes instead of ever narrower splits. | `pi-extension/subagents/cmux.ts` |
| A destroyed pane, window, or workspace ends the child's watcher and frees its slot. A Claude child's sentinel is checked again after a pane-gone read. | The parent gets a stopped report with the session path instead of waiting forever. A result written during that read is kept. | `pi-extension/subagents/cmux.ts`, `pi-extension/subagents/index.ts` |
| `maxConcurrent` and `cmuxLayout` live under `interactiveSubagents` in `<agent dir>/pstack-pi/settings.json`. A missing file or key means the defaults. A bad file keeps the last good settings. | One settings file for the package, which keeps unknown keys. A file saved mid-edit never fails cleanup, admission, or spawns. | `pi-extension/subagents/config.ts`, `pi-extension/subagents/index.ts`, `README.md` |
| Agent frontmatter lists accept YAML flow lists such as `tools: [read, bash]`. | pstack-pi's agents use them. | `pi-extension/subagents/index.ts` |
| Children find pstack-pi's `agents/` and `additions/agents/` with no config, after the bundled agents and before user and project agents. `{{PSTACK_ROOT}}` resolves to the package root. | Children can run `poteto-agent`, `general-purpose`, `comment-sicko`, `pr-reviewer`, and `sub-lead`. | `pi-extension/subagents/index.ts`, `extensions/subagent/agents.ts` |
| `subagent` takes `wait: true` and `timeoutMs`. A wait call holds a spawn slot, runs the child to the end, and returns its result in the tool call after `resolved-model:`, `session-id:`, and `session-path:` lines; a timeout kills the child and returns an error. With no multiplexer, or when its pane will not open or take the launch command, `subagent` runs the child as `pi -p` in a detached process group, for wait and non-wait calls, under the same slots; abort, timeout, and session shutdown kill the group, and the SIGKILL stays scheduled after the direct child exits. `subagent_interrupt` refuses a headless child. | One tool covers both waiting and fire-and-forget delegation, and works outside cmux and tmux. It replaced pstack-pi's separate blocking tool. | `pi-extension/subagents/index.ts`, `pi-extension/subagents/headless.ts`, `pi-extension/subagents/cmux.ts`, `test/pstack.test.ts`, `test/fake-pi.mjs` |
| `subagent` takes `thinking`, passed to the child as `--thinking`. A child on the parent's model with no call or agent level runs at the parent's thinking level; a pinned role or model keeps its own. An explicit agent tool list also gets `pstack_todo`. | Skills set the reasoning level per spawn, and every child keeps its own checklist, as the old blocking tool's children did. | `pi-extension/subagents/index.ts`, `test/pstack.test.ts`, `test/test.ts` |
| A named agent with no `auto-exit` line auto-exits, so it is also non-interactive. The bundled `planner` says `auto-exit: false`. A spawn with `interactive: true`, which a person's `/subagent` command now sends, stays interactive. | A `pr-reviewer` child ended its turn with text, never called `subagent_done`, and its parent waited 21 hours with no stall ping. A missing line now fails toward returning. | `pi-extension/subagents/index.ts`, `agents/planner.md`, `README.md`, `test/test.ts` |
| A spawn with no agent file, such as a call with only `role` and `task`, auto-exits and is non-interactive. It stays open and interactive when it sets `interactive: true` or `fork: true`, as `/iterate` does. One rule now sets auto-exit, and `interactive` defaults to its inverse. | Five role-only workers finished in 2 to 7 minutes on 2026-11-18. Four sat open for about 4.5 hours with no stall ping, and their results reached the parent only after it killed them by hand ([ALE-239](https://linear.app/aaalexliu/issue/ALE-239)). | `pi-extension/subagents/index.ts`, `README.md`, `test/test.ts` |
| An autonomous child whose session log goes `status.quietMinutes` (default 10) without a write wakes the parent once per quiet stretch. The ping names the child, the minutes, and what the log's last line shows (mid tool call and which tool, waiting on the model, or turn ended). It says a long tool may still be running, so waiting can be right, and lists the other moves: read its pane or session, steer it, `subagent_interrupt`, or close it. Interactive children and Claude Code children, which write no Pi session log while they run, stay quiet. The `timeoutMs` description says a blocked `wait: true` parent gets no ping. | The stall ping fires only when the activity file is missing or broken, so a live child with a hung tool, a loop, or an idle prompt never woke its parent. A lead waited 21 hours on such children ([ALE-89](https://linear.app/aaalexliu/issue/ALE-89)). | `pi-extension/subagents/index.ts`, `pi-extension/subagents/status.ts`, `README.md`, `test/test.ts`, `tests/pi/delegate.test.mjs` (repo root) |
| A test loads pstack-pi's bundled `sub-lead` agent and checks it gets auto-exit and is denied every spawning tool. | The job runner's two-level limit rests on that agent file. | `test/test.ts` |
| The `subagent` tool accepts `role`, and agent files may say `role:`. A Pi child's model comes from pstack-pi's `ModelRouter`: explicit `model`, call role, agent role, agent `model`, then the parent's model. A role choice's thinking suffix wins over the agent's `thinking`. `subagents_list` shows the role. The bundled `reviewer`, `planner`, and `scout` pin roles `review`, `judgment`, and `scout`; `worker` and `visual-tester` pin nothing. `claude-code` keeps `sonnet`, a Claude Code alias. | One model lookup for both tools, configured in one file. The old pins named retired models. | `pi-extension/subagents/index.ts`, `agents/*.md`, `README.md`, `test/pstack.test.ts` |
| The child tools widget toggles with `ctrl+shift+j`, not `ctrl+j`. | Pi 1.5 binds `ctrl+j` to a new line, so every child pane opened with a shortcut-conflict warning. | `pi-extension/subagents/subagent-done.ts`, `README.md` |
| `session_shutdown` swaps in a fresh poll controller right after it aborts the old one. | Only module load made one, so after `/new`, resume, fork, or reload every watcher saw an aborted signal, closed the pane, and lost the child. | `pi-extension/subagents/index.ts` |
| `subagent_done` is refused while this session has children from the `subagent` or `subagent_resume` tool that run, are still launching, or wait in the queue. The error lists each child and how long, says `subagent_interrupt` only stops a turn, and names the force path `subagent_done({ abandon_children: true })`. The state is per process, cleared on `session_shutdown`. A `subagent` and a `subagent_done` call in one message both pass, because the guard runs before the spawn takes its slot. Auto-exit does not change. | A lead that left early orphaned its running children and lost their results. | `pi-extension/subagents/index.ts`, `pi-extension/subagents/subagent-done.ts`, `test/test.ts` |

`package.json` registers `pi-extension/subagents/index.ts` and ships the extension modules, plan skill, Claude Code plugin, bundled agents, README, config example, package file, and license. The plugin's `on-stop.sh` keeps its executable mode. `tsconfig.json` leaves the subtree out of `tsc`; its unit tests cover it.

## Why the earlier replacements lost behavior

Commit `0a6f170` activated Interrogate as an 18-line replacement of the 111-line source workflow. Its reason cited Cursor tools and model routing, but the rewrite also dropped scope selection, configured panel membership, attribution, and the verdict structure. Hash checks accepted the reviewed bytes; they did not prove a faithful adaptation.

Commit `033024e` restored the missing contracts and converted Interrogate to two exact transforms. This pass removes the remaining full replacements. Future edits should change the narrow host-specific region, not summarize the skill. Do not use a giant transform to disguise a full rewrite.

The upstream pin is `2f87c854fe3e2fcda44ca86b46ede35aad3c46b7` (tree `71d8e1d1d718e2149dc43b2535618064f29cba6b`).
