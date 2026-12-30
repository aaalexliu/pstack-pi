# Real Pi test controls

`npm run test:pi` runs the harness tests, then Pi 1.5.2 against a bounded loopback provider. The runner packs the real package once per packed suite, checks its tar inventory and bytes, and extracts it into a fresh isolated profile for each test. Custom fixture packages always pack again.

The harness puts this checkout's `node_modules/.bin` first on the `PATH` of each run, so a test file run by name uses the pinned Pi whatever `pi` your shell finds.

## Files

`harness/` holds the harness and its own tests, which start no Pi. The test files beside this one run the packed package in real Pi.

- `harness/runner.mjs` shares a validated production tarball and Pi executable lookup, writes a fresh isolated profile, starts a fixture provider, spawns one real root Pi in its own process group, parses its JSONL, and verifies exit, request counts, and group cleanup. Smoke tests opt into package listing and SDK resource discovery; custom fixtures scan by default.
- `harness/provider.mjs` is a sequential scripted OpenAI-compatible provider. Each request consumes the next step in order. It rejects overlapping requests after a short grace for a just-closed client socket.
- `harness/concurrent-provider.mjs` routes by the exact final user message, or by one whole line of it, since a subagent child gets its task wrapped in instructions. So several children can talk to it at once. Parallel and simultaneous delegation tests use it.
- `harness/production-observer.mjs` reads `ps` snapshots to count live Pi processes and confirms that every child under the root is gone before the test rescues anything.
- `harness/unit.test.mjs` covers revision, JSONL, provider bounds, missing executables, test-file classification, pack reuse, fresh extracts, and failed-setup cleanup. `harness/provider.test.mjs` and `harness/concurrent-provider.test.mjs` test the loopback providers. `npm run test:pi:unit` runs these three files without launching Pi. `npm run test:fast` includes them.
- `smoke.test.mjs` proves package loading, three sampled skill expansions (`bro`, `poteto-mode`, one principle), and the declared tool surface. `todo.test.mjs` proves persisted todos. `read-order.test.mjs` proves that a `read` after a `bash` call in the same message sees the file that call wrote, new or overwritten, and that a `read` before it does not wait. It also proves that a `bash` call runs after an earlier `write`, `edit`, `git commit` or `git fetch` in its message ends, that it does not run when an earlier `bash` call that changes the checkout failed or was refused, that two `bash` calls that change nothing overlap, and that the replaced `bash` keeps the shell settings and stays off when `defaultTools` leaves it out.
- `delegate.test.mjs` proves a real parent waiting on real headless bundled, user, and poteto children through `subagent` with `wait: true`, with exact child tool lists and the `resolved-model:` and session lines. A child with host default tools gets no `subagent` tools.
- `depth.test.mjs` proves the runner's two-level limit: a lead started like the runner starts it has the `subagent` tools, and a `sub-lead` child, plus a `pi -p` it runs from bash, has none. The test starts Pi with the environment the `subagent` tool gives a `sub-lead`, which that `pi -p` inherits.
- `execution-safety.test.mjs` proves the spawning rule (`PI_DENY_TOOLS` hides `subagent`), `timeoutMs`, simultaneous wait calls, eight wait calls in one message with a four-child ceiling, fake `pi` in `PATH`, and parent `SIGTERM` and `SIGHUP` cleanup. The `timeoutMs` test holds that one timer in the real parent Pi and fires it with `SIGUSR2` once the child has made its request, so a slow child start cannot use up the deadline.

Packed test files run serially in one process via `--experimental-test-isolation=none --test-concurrency=1`. This shares preparation without sharing test profiles. Non-packed files retain process isolation. Individual packed tests still run concurrent children. Explicit child tool lists include the agent's tools plus `pstack_todo` and the two control tools, never `subagent`.

The runner deletes its shared pack at suite teardown and on normal process exit. Retained runs get their own tarball copy alongside `run.json`. A direct `node --test tests/pi/smoke.test.mjs` invocation prepares its own pack and cleans it up. New `tests/pi/*.test.mjs` files default to packed tests; add only non-Pi harness files to `PI_UNIT_TESTS` in `scripts/run-tests.mjs`.

## Bounds

| Evidence or operation | Limit |
| --- | --- |
| Root watchdog | 20 seconds after spawn by default; 60 seconds, a hang guard, in the `timeoutMs` and parent signal tests |
| `npm pack` | 120 seconds, a hang guard; it needs about 1 second of CPU but took up to 22 seconds at load 55 to 180 |
| `tar` and `git rev-parse` steps | 15 seconds each |
| Process polling | 100 ms interval, 1 second per `ps` |
| Process samples | 512 |
| Process table | 16,384 rows, 8 MiB per poll |
| Live Pi processes | 2 by default; 3 for simultaneous calls; 5 for eight calls in one message |
| Provider script | 16 steps maximum |
| Provider request | 256 KiB |
| Retained provider requests | 16 requests, 1 MiB total, memory only |
| Provider reply | 32 KiB |
| Provider request timeout | 5 seconds to receive the request, not the stalled response |
| Root stdout and stderr | 1 MiB each, 65,536-character diagnostic tail |
| JSONL | 256 events per process, 64 KiB per line, 1 MiB per stream |
| Root close wait and group cleanup wait | 2 seconds each |

The observer accepts macOS and Linux `ps` output. These tests were verified on macOS only. Windows has no claimed cleanup coverage.
