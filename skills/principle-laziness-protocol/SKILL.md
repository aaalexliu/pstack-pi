---
name: principle-laziness-protocol
description: "Apply when refactoring, evaluating diff size, or tempted to add abstractions, layers, or signal threading. Bias toward deletion and the smallest change that solves the problem."
---

# Laziness Protocol

- **Consolidate decisions.** Do not repeat the same choice in several places. Put it behind one source of truth and pass the result as a simple flag.
- **Minimize the diff.** Choose the smallest change that leaves the system correct and maintainable. When a tool owns state, change its source and use its update path so later updates preserve the result. Count drift and recovery work as complexity, not just lines of code.
