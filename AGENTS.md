# Agent guidance

This repository packages Lauren Tan's Cursor pstack for Pi. Read this file before editing anything. Each rule below names the doc that explains it.

## Layout

| Path | Role | Edit it? |
| --- | --- | --- |
| `vendor/cursor-pstack/` | Pinned upstream snapshot | Never. Move the pin with `SYNCING.md`. |
| `sync/manifest.json` | Classifies every upstream file as `copy`, `transform`, or `omit` | Yes. This is where skill edits live. |
| `sync/upstream.lock.json` | Source blobs and generated hashes | Only through `npm run sync:relock`. |
| `skills/`, `agents/` | Generated from the snapshot, manifest, and lock | Never by hand. Run `npm run sync`. |
| `additions/` | Pi-owned agents and skills with no upstream counterpart. They ship as written. | Yes. Sync never reads or writes it. |
| `extensions/interactive-subagents/` | Squashed `git subtree` of HazAT/pi-interactive-subagents plus reviewed pstack-pi commits | Yes, as commits on top. Update upstream with `git subtree pull` from `SYNCING.md`, and list each change in `ADAPTATIONS.md`. |
| `extensions/pstack/`, `extensions/subagent/`, `extensions/profiles/`, `extensions/title/`, `extensions/recap/`, `extensions/media/`, `extensions/shared/` | Pi extensions: todo, config, sessions, papercuts, delegation, auth profiles, session titles, recaps, cited media, and their shared model helpers | Yes. |
| `scripts/` | Sync, content checks, demo | Yes. |
| `tests/` | Content, sync, extension, and packed real-Pi tests | Yes. |

## Rules

1. To change a skill, edit its transform in `sync/manifest.json`, update its row in `ADAPTATIONS.md`, then run `npm run sync:relock && npm run sync`. Never edit `skills/` or `agents/` directly. `SYNCING.md` has the full procedure.
2. To add or change a Pi-owned skill or agent, edit it under `additions/` and list each file in `package.json`. It needs no manifest entry, lock hash, or sync run.
3. Keep transforms narrow. Change the clause that differs, not the file. A full rewrite disguised as one large transform fails review. `ADAPTATIONS.md` explains why.
4. A skill's transform changes only that skill's own work: a Pi host difference, or the user's decision about how that skill runs. When upstream text conflicts with a user rule, such as an effort level, change that text and state the rule once, not again in each clause it touches. Do not add the user's general working style, such as how to reply, explain, or when to ask. In a skill it reaches only sessions that load that skill, and it ships to everyone who installs this public package. It belongs in the user's own `AGENTS.md` or memory, and `reflect` routes such findings there.
5. When you add or remove a shipped file, update `files` in `package.json`, `expectedPackFiles` in `scripts/check-content.mjs`, and the pack count in `tests/pi/smoke.test.mjs`. `npm run check:content` and `npm run test:pi` fail if they disagree.
6. Match local checks to the change using `TESTING.md`. Docs-only prose needs `sync:check`, `check:content`, and `git diff --check`, not `npm test`. Run `test:fast` for skill text, sync, and other non-runtime changes. Runtime, packaging, and test-runner changes need `npm run check`. Mixed changes use the strongest gate. A change under `runner/` also needs `node --test runner/*.test.ts`, which `npm run check` does not run. CI still runs the full suite.
7. `runner/budget.test.ts` holds the runner to `runner/budget.json`: one in, one out for ledger writes, facts, timers and config fields, and ceilings on `runner/runner.ts` lines and `runner/prompts/lead.md` words. `.agents/verify` runs it first, so a broken budget fails in seconds. Raising a count or ceiling needs a decision-log row first: Alex records the new number in `~/dev/agent-memory/orchestration/README.md`. "Budgets" in `runner/README.md` has the details.
8. The release is a pushed commit on `main`. No npm publish, no tags, no GitHub releases without an explicit request. `RELEASING.md` has the gate.
9. Docs use plain dashes, straight quotes, and sentence-case headings. No em dashes.

## Docs

| File | Answers |
| --- | --- |
| `README.md` | What the package does and how to install and use it |
| `SYNCING.md` | How to regenerate, change a transform, or move the upstream pin |
| `ADAPTATIONS.md` | Which upstream files change, and why |
| `TESTING.md` | Which test script to run, and what each suite proves |
| `RELEASING.md` | The release gate and install-by-commit procedure |
| `tests/pi/README.md` | The packed real-Pi harness and its bounds |
| `docs/media.md` | Why the media extension groups, copies, serves, and opens cited media the way it does |
