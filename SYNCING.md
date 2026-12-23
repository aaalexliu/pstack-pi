# Syncing Cursor pstack

The generated skills and agents come from the pinned Cursor source recorded in `sync/upstream.lock.json`. The current pin is commit `2f87c854fe3e2fcda44ca86b46ede35aad3c46b7`, tree `71d8e1d1d718e2149dc43b2535618064f29cba6b` under `pstack/`.

Sync works on three layers:

- `vendor/cursor-pstack/` is the exact offline source snapshot.
- `sync/manifest.json` classifies every upstream file as `copy`, `transform`, or `omit`. The importer still supports `replace`, but production uses none. `ADAPTATIONS.md` lists every upstream transform and its reason.
- `skills/` and `agents/` are generated outputs. Do not edit them directly.

Pi-owned agents and skills live in `additions/` and ship as written. Sync never reads or writes that folder, and the manifest and lock do not list it. Edit those files in place and list each one in `package.json`.

The manifest and lock use strict version 3. Version 2 also copied Pi-owned files from `sync/additions/` into the generated folders, which kept two copies of each file and a lock hash that had to be relocked after every edit.

`npm run check:content` scans `additions/` with the generated folders. It fails on any of these:

- A path other than `additions/agents/<name>.md`, `additions/skills/<name>/SKILL.md`, `additions/skills/<name>/references/<file>.md`, or `additions/skills/<name>/scripts/<file>`.
- An executable, symlinked, or special file.
- A skill or agent name that another shipped skill or agent already uses.
- A support file with no `SKILL.md` beside it.
- A file missing from `package.json`, or a skill missing from its `pi.skills` list.

It treats a skill's `scripts/` as code, not instructions: it does not scan them for skill and tool names, and a generated one may be executable.

## Check or regenerate the current pin

These commands use the offline snapshot and need no upstream checkout:

```sh
npm run sync:check
npm run sync
npm run sync:check
npm run check:content
```

`sync:check` is read-only. `sync` writes only managed generated content. Neither command changes package metadata or docs.

## Prefer deterministic edits over rewrites

Routine sync never calls an LLM. The importer applies reviewed bytes and exact literal transforms. Choose the smallest rule that changes only host mechanics:

1. Copy compatible content, including references and principle skills.
2. Use ordered `find` / `replace` / `count` transforms for commands, paths, unsupported frontmatter, or a bounded runtime block. Each rule requires the exact upstream blob and occurrence count. Unmatched or repeated anchors fail closed; there is no fuzzy matching.
3. Change execution ownership in the affected runtime clauses, not the whole file. Parent-only external searches and local coordination now use this same transform path. Keep surrounding scope, reasoning, checkpoints, and output text upstream. If a feature cannot work without an absent service, state that limit instead of inventing a replacement workflow.

Interrogate is the worked example in `sync/manifest.json`: only its panel line and its adversary agent change. Its other sections stay verbatim upstream. Do not turn a full rewrite into one giant transform; that hides the same loss under another name.

Do not globally delete lines containing `Cursor`, `Task`, or `readonly`. Those words may name real services, protocol fields, review authors, or ordinary code. Renaming `Task` alone cannot make nested delegation or secret-request cards work in Pi. Review those runtime boundaries once, encode the narrow change, then let the deterministic importer repeat it.

Before accepting an adaptation, compare it directly:

```sh
git diff --no-index -- vendor/cursor-pstack/skills/interrogate/SKILL.md skills/interrogate/SKILL.md
node --test tests/content/fidelity.test.mjs
```

`git diff --no-index` returns 1 when differences exist. Inspect each changed block for lost triggers, scope, evidence, approval gates, outputs, and failure handling. The fidelity tests cover reviewed critical clauses, not arbitrary semantic equivalence. New upstream behavior still needs review when its pinned blob changes; routine regeneration does not.

## Change a Pi adaptation without moving the pin

1. Edit the ordered literal transforms in `sync/manifest.json`. Start from the vendor source, not from a rewritten copy. A compatible file needs only `copy`.
2. Update `ADAPTATIONS.md` when the edit scope changes. Keep reviewed upstream passages in `tests/content/workflow-contracts.json` and check them through `tests/content/fidelity.test.mjs`. Do not remove a failing expectation merely to accept a rewrite.
3. Review the generated diff before relocking. If active output membership changes, update the explicit `pi.skills` and `files` arrays in `package.json`.
4. Relock and regenerate:

   ```sh
   npm run sync:relock
   npm run sync
   npm run sync:check
   npm run check:content
   ```

`sync:relock` can accept reviewed adaptation bytes. It cannot accept drift in the pinned source snapshot.

## Move to a new upstream commit

1. Fetch the Cursor repository in a separate checkout. Do not replace `vendor/cursor-pstack/` by hand.
2. Compare the old and candidate commits under `pstack/`:

   ```sh
   git -C ../pstack-cursor-source diff --name-status \
     2f87c854fe3e2fcda44ca86b46ede35aad3c46b7..<candidate-commit> -- pstack
   ```

3. Review every changed source file against its manifest disposition:
   - `copy`: confirm the new bytes work in Pi unchanged.
   - `transform`: update `expectedBlob` and transform preimages only after reviewing the changed source.
   - `replace`: none are allowed by the current production fidelity gate. A future exception needs an explicit policy review, not just a new hash.
   - `omit`: confirm the reason still applies.
4. Add a disposition for every new upstream file and remove entries only for files deleted upstream. The importer rejects incomplete or hidden coverage.
5. Import atomically, passing the repository checkout, full commit, project root, manifest, and adaptation root:

   ```sh
   node scripts/sync-upstream.mjs import \
     ../pstack-cursor-source \
     <full-candidate-commit> \
     . \
     sync/manifest.json \
     .
   ```

6. Inspect changes to `vendor/cursor-pstack/`, `sync/upstream.lock.json`, generated files, and every transform affected by the upstream diff. If active output membership changed, update the explicit `pi.skills` and `files` arrays in `package.json`.
7. Run the cheap checks:

   ```sh
   npm run sync:check
   npm run check:content
   npm run typecheck
   ```

8. Run focused workflow tests, then follow `RELEASING.md`. CI runs the full suite on the pull request.

## Update interactive subagents

`extensions/interactive-subagents/` is a squashed `git subtree` of [HazAT/pi-interactive-subagents](https://github.com/HazAT/pi-interactive-subagents), not part of the sync manifest. The pin and pstack-pi's changes on top are in the "Interactive subagents" section of `ADAPTATIONS.md`. To move to a new upstream tag:

```sh
git subtree pull --prefix=extensions/interactive-subagents \
  https://github.com/HazAT/pi-interactive-subagents <tag> --squash
```

1. Resolve conflicts against the change list in `ADAPTATIONS.md`. Keep upstream's tool names.
2. Update the pin in `ADAPTATIONS.md`.
3. If upstream added or removed runtime files, update `files` in `package.json`, `extensionFiles` in `scripts/check-content.mjs`, and the pack count in `tests/pi/smoke.test.mjs`.
4. If upstream's unit tests moved, update `SUBTREE_TESTS` in `scripts/run-tests.mjs`.
5. Run `.agents/verify` and `node --test extensions/interactive-subagents/test/test.ts extensions/interactive-subagents/test/pstack.test.ts`. CI runs the rest on the pull request.
6. Merge the PR with a merge commit, never a squash. A squash puts the subtree trailers on a commit that also holds pstack-pi's changes, and the next `git subtree pull` then drops those changes.

## Failure and recovery

Sync operations use a project lock and stage writes before promotion. A failed operation rolls back managed roots. If rollback or cleanup itself fails, the tool preserves the lock and prints the manual recovery path. Do not delete an unfamiliar lock or relock around source drift. Inspect the reported state first.
