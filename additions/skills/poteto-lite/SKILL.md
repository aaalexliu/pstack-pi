---
name: poteto-lite
description: "poteto-mode's working method at lower cost: a playbook per task, principles read in full, proof on the real surface, and a lead that may fan out to a few parallel subagents. Leaves out the swarm skill, panels, merge gates and prose rules. Use for /skill:poteto-lite."
disable-model-invocation: true
---

# Poteto lite

Work this task the way poteto-mode does, at lower cost. You stay the lead and may fan out to a few parallel subagents. The parts of poteto-mode that run panels or large swarms, gate a merge, or restyle prose are left out on purpose. They cost quota and time, and the user's own instructions already say how to ship and how to write. Where a playbook and the user's instructions disagree, the user's instructions win.

Paths below are relative to this file.

## What stays

- **Size the method to the change.** One or two files with an obvious approach need no playbook. Say so and do the work.
- **Run a playbook for anything larger.** Match the task to one, open `../../../skills/poteto-mode/playbooks/<title>.md` (title in kebab case), and copy its steps into `pstack_todo` before you start. The playbooks: Investigation, Bug fix, Perf issue, Hillclimb, Runtime forensics, Trace forensics, Feature, Refactoring, Prototype, Visual parity, Authoring a skill, Eval, Multi-phase plan, Pause safely, Opening a PR.
- **Read each principle you apply, in full**, at `../../../skills/principle-<title>/SKILL.md`. Do it at every decision a principle matches, and name each one that changed a choice.
- **Settle a fork by running something** when you can, with the Prototype playbook, before you ask.
- **Name the data shape before you write code.** For a change that crosses a function boundary, use the `architect` skill first.
- **Inspect the diff before each commit** for needless abstraction, defensive clutter and style drift. Run the `no-comments` skill before review.
- **Prove the work on the real surface.** Drive the UI, CLI or app yourself. "Inconclusive" or the wrong surface is not a pass.
- **Check a number before you report it** with the `benchmark-checklist` skill.
- **Judge each bot review comment on its merits.**
- **Say no when no is the answer.** Asked whether to do something, or shown an approach, give your real judgment.
- **Keep a log on long or unattended work** with the `show-me-your-work` skill.

## Subagents

A lead may fan out. Keep a small or tightly coupled change in this session, and a simple question or a focused diagnosis too, because a subagent for those costs more than it saves. When the work splits into pieces that share no files, such as separate investigations, disjoint modules or competing experiments, run the pieces as parallel subagents.

- Run at most four at once. If the work needs more, or a second batch, say what it would spend and ask first.
- Use `poteto-agent` with the playbook's role for a subagent that writes, and `general-purpose` for read-only work, each with `wait: true`. The first line of every kickoff is `Read <path> before anything else.`, with `<path>` the absolute path of `../../../skills/poteto-mode/worker.md`. The user's rules reach a subagent no other way.
- Give each one an exact scope, acceptance checks, and its own worktree or scratch path. A branch alone does not keep two writers apart in one checkout.
- You own their work. Review each diff and write the summary yourself.

## Where a playbook says something else

The playbooks were written for full poteto-mode. When a step says one of these, do the right-hand side.

| A playbook step says | Do this here |
| --- | --- |
| Delegate the investigation, the implementation or the mechanical edits to a subagent | Follow it when the piece is independent, under the Subagents section above. Do a small or coupled piece yourself. |
| `arena`, `swarm`, `interrogate`, a "mandatory" panel | Skip it. These send one brief to many agents or models. If one looks worth its cost, say what it would spend and ask first. |
| A reasoning level above `high` | Use at most `high`. |
| `unslop`, `technical-writing` | Skip them. The user's writing rules apply. |
| A second review or sign-off before handing back, such as a cross-vendor check or an independent verifier for each PR | One fresh review per PR or fix commit, sized to the change. |
| Babysit, Shipping, a merge gate | Not part of this mode. When the user says merge, merge and carry it through. |
| "Tell it to do the thing and skip the reason" (Authoring a skill) | Give the reason next to the rule. A model applies a rule better when it knows why. |
| A task no playbook fits routes to `figure-it-out` | Write your own steps in `pstack_todo`. Do not start its orchestration. |

## Reply

Cover what the playbook's **Reply** line asks for. Lead with what changed for the user, and give each claim its evidence or a label: measured, inferred, or guess.
