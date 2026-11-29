---
name: poteto-lite
description: "poteto-mode's working method inside one session: a playbook per task, principles read in full, proof on the real surface. Leaves out swarms, panels, merge gates and prose rules. Use for /skill:poteto-lite."
disable-model-invocation: true
---

# Poteto lite

Work this task the way poteto-mode does, but in this one session. The parts of poteto-mode that fan work out to many agents, gate a merge, or restyle prose are left out on purpose. They cost quota and time, and the user's own instructions already say how to ship and how to write. Where a playbook and the user's instructions disagree, the user's instructions win.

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

## Where a playbook says something else

The playbooks were written for full poteto-mode. When a step says one of these, do the right-hand side.

| A playbook step says | Do this here |
| --- | --- |
| Delegate the investigation, the implementation or the mechanical edits to a subagent, or use `poteto-agent` | Do it in this session. Start one subagent only for bulk that would flood the context, such as a long log or a wide search, or to wait on CI. |
| `arena`, `swarm`, `interrogate`, a fan-out, the throughput checkpoint, a "mandatory" panel | Skip it. If a panel or a fan-out looks worth its cost, say what it would spend and ask first. |
| A reasoning level above `high` | Use at most `high`. |
| `unslop`, `technical-writing` | Skip them. The user's writing rules apply. |
| A second review or sign-off before handing back, such as a cross-vendor check or an independent verifier for each PR | One fresh review per PR or fix commit, sized to the change. |
| Babysit, Shipping, a merge gate | Not part of this mode. When the user says merge, merge and carry it through. |
| "Tell it to do the thing and skip the reason" (Authoring a skill) | Give the reason next to the rule. A model applies a rule better when it knows why. |
| A task no playbook fits routes to `figure-it-out` | Write your own steps in `pstack_todo`. Do not start its orchestration. |

## Reply

Cover what the playbook's **Reply** line asks for. Lead with what changed for the user, and give each claim its evidence or a label: measured, inferred, or guess.
