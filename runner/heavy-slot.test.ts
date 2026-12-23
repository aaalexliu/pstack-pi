import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const HEAVY_SLOT = path.join(import.meta.dirname, 'heavy-slot');
/** Every process group a test starts, killed at the end so a failed test leaves no orphans. */
const groups = new Set<number>();
const killGroup = (pid: number) => {
  try {
    return process.kill(-pid, 'SIGKILL');
  } catch {
    return false;
  }
};
after(() => {
  for (const pid of groups) killGroup(pid);
});
const skip = !existsSync('/usr/bin/lockf') && 'heavy-slot needs the macOS lockf';
/** How long an answer "at once" may take: a loaded Mac starts heavy-slot's processes slowly, yet it stays well under the 10 s and 20 s waits it is told apart from. */
const AT_ONCE_MS = 5000;

/** A lock file, a backpressure file and a log that each run's command appends to. */
function setup() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'heavy-slot-'));
  const log = path.join(dir, 'log');
  const backpressure = path.join(dir, 'backpressure');
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HEAVY_SLOT_LOCK: path.join(dir, 'heavy-slot.lock'),
    JOB_RUNNER_BACKPRESSURE: backpressure,
  };
  delete env.HEAVY_SLOT;
  const lines = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []);
  /** Starts `heavy-slot` in its own process group; `done` resolves with its exit code and stderr, or kills the group and rejects after 15 s. */
  const run = (...args: string[]) => {
    const child = spawn(HEAVY_SLOT, args, { env, cwd: dir, detached: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    groups.add(child.pid!);
    const done = new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
      const timer = setTimeout(() => {
        killGroup(child.pid!);
        reject(new Error(`heavy-slot ${args.join(' ')} did not finish in 15 s`));
      }, 15_000);
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ code, stderr });
      });
    });
    return { child, done, stderr: () => stderr };
  };
  /** Runs `body` as KEY's heavy step, logging its start and end; `opts` go between KEY and `--`, such as `--wait 5`. */
  const step = (key: string, body: string, ...opts: string[]) =>
    run('run', key, ...opts, '--', 'sh', '-c', `echo "${key} start" >> "$0"; ${body}; echo "${key} end" >> "$0"`, log);
  /** Writes, or with null removes, the backpressure file `runner/slowdown.ts` keeps while the Mac is slowed down. */
  const slowDown = (why: string | null) =>
    why === null ? rmSync(backpressure, { force: true }) : writeFileSync(backpressure, why);
  return { lines, run, step, slowDown, backpressure };
}

/** Kills a run's process group and waits for it to end. */
async function stop(run: { child: { pid?: number | undefined }; done: Promise<unknown> }) {
  process.kill(-run.child.pid!, 'SIGKILL');
  await run.done;
}

async function until(check: () => boolean, ms = 5000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test(
  'a run that finds the slot busy exits 75 at once, naming the holder and how long it has held the slot (ALE-803)',
  { skip },
  async () => {
    const t = setup();
    const holder = t.step('ALE-1', 'exec sleep 120');
    await until(() => t.lines().includes('ALE-1 start'));
    const started = Date.now();
    const second = await t.step('ALE-2', 'true').done;
    assert.ok(Date.now() - started < AT_ONCE_MS, 'the busy answer was not at once');
    assert.equal(second.code, 75);
    assert.match(second.stderr, /ALE-2 did not start.* held by ALE-1 since \d+:\d\d [AP]M \w+ \(0 min\)/);
    assert.deepEqual(t.lines(), ['ALE-1 start'], 'the second run started while the first held the slot');
    await stop(holder);
  },
);

test(
  'a run with --wait SECONDS waits that long for a busy slot, even when it starts late in a second, then exits 75 (ALE-803, ALE-853)',
  { skip },
  async () => {
    const t = setup();
    const holder = t.step('ALE-1', 'exec sleep 120');
    await until(() => t.lines().includes('ALE-1 start'));
    // A run started just before a second ticked over once gave up after 1.1 s on a 2 s wait (ALE-853),
    // so start waiters across the end of one second.
    await until(() => Date.now() % 1000 < 500, 2000);
    const waiters = [];
    for (const at of [900, 915, 930, 945, 960, 975, 990]) {
      while (Date.now() % 1000 < at) await new Promise((resolve) => setTimeout(resolve, 1));
      const started = Date.now();
      waiters.push(
        t
          .step(`ALE-${at}`, 'true', '--wait', '2')
          .done.then((r) => ({ ...r, at: started % 1000, waited: Date.now() - started })),
      );
    }
    for (const w of await Promise.all(waiters)) {
      // It polls once a second, so it may go up to 2 s past its limit, and a loaded Mac stretches each poll: under swap
      // one gave up after 5.1 s (ALE-1386). The upper bound only catches a run that ignores its limit.
      assert.ok(
        w.waited >= 2000 && w.waited < 10_000,
        `a run started ${w.at} ms into a second waited ${w.waited} ms for a 2 s limit`,
      );
      assert.equal(w.code, 75);
      assert.match(w.stderr, /did not start.* held by ALE-1 since /);
    }
    assert.deepEqual(t.lines(), ['ALE-1 start']);
    await stop(holder);
  },
);

test(
  'two heavy runs started together take turns: the second, with --wait, waits for the first and says who holds the slot',
  { skip },
  async () => {
    const t = setup();
    const first = t.step('ALE-1', 'sleep 2');
    await until(() => t.lines().includes('ALE-1 start'));
    const second = t.step('ALE-2', 'true', '--wait', '10');
    await until(() => second.stderr() !== '');
    assert.deepEqual(t.lines(), ['ALE-1 start'], 'the second run started while the first held the slot');
    const [a, b] = await Promise.all([first.done, second.done]);
    assert.deepEqual([a.code, b.code], [0, 0]);
    assert.deepEqual(t.lines(), ['ALE-1 start', 'ALE-1 end', 'ALE-2 start', 'ALE-2 end']);
    assert.match(
      b.stderr,
      /^heavy-slot: ALE-2 waits up to 10 s for the heavy slot, held by ALE-1 since \d+:\d\d [AP]M \w+ \(0 min\), and is next in line; /,
    );
    assert.equal(a.stderr, '', 'a free slot starts at once, with no message');
  },
);

test(
  'waiters get the slot in the order they came, ahead of a run that comes as the holder ends, and each names its place in line (ALE-1318)',
  { skip },
  async () => {
    const t = setup();
    const holder = t.step('ALE-1', 'exec sleep 120');
    await until(() => t.lines().includes('ALE-1 start'));
    const a = t.step('ALE-A', 'sleep 1', '--wait', '20');
    await until(() => a.stderr() !== '');
    const b = t.step('ALE-B', 'sleep 1', '--wait', '20');
    await until(() => b.stderr() !== '');
    await stop(holder);
    const c = t.step('ALE-C', 'true', '--wait', '20');
    const runs = await Promise.all([a.done, b.done, c.done]);
    assert.deepEqual(
      runs.map((r) => r.code),
      [0, 0, 0],
    );
    assert.deepEqual(t.lines(), [
      'ALE-1 start',
      'ALE-A start',
      'ALE-A end',
      'ALE-B start',
      'ALE-B end',
      'ALE-C start',
      'ALE-C end',
    ]);
    assert.match(
      runs[0].stderr,
      /^heavy-slot: ALE-A waits up to 20 s for the heavy slot, held by ALE-1 since .*\(0 min\), and is next in line; /,
    );
    assert.match(
      runs[1].stderr,
      /^heavy-slot: ALE-B waits up to 20 s for the heavy slot, held by ALE-1 since .*\(0 min\), and is number 2 in line, after ALE-A; /,
    );
    assert.match(
      runs[2].stderr,
      /^heavy-slot: ALE-C waits up to 20 s .* and is number [23] in line, after (ALE-A, )?ALE-B; /,
    );
  },
);

test(
  'a run that finds others waiting for the slot exits 75 at once, naming them, and a waiter killed in line does not hold up the next (ALE-1318)',
  { skip },
  async () => {
    const t = setup();
    const holder = t.step('ALE-1', 'exec sleep 120');
    await until(() => t.lines().includes('ALE-1 start'));
    const a = t.step('ALE-A', 'true', '--wait', '20');
    await until(() => a.stderr() !== '');
    const b = t.step('ALE-B', 'true', '--wait', '20');
    await until(() => b.stderr() !== '');
    const late = await t.step('ALE-2', 'true').done;
    assert.equal(late.code, 75);
    assert.match(
      late.stderr,
      /^heavy-slot: ALE-2 did not start: the heavy slot is busy, held by ALE-1 since .*\(0 min\), and ALE-2 is number 3 in line, after ALE-A, ALE-B\. /,
    );
    await stop(a);
    await stop(holder);
    assert.equal((await b.done).code, 0);
    assert.deepEqual(t.lines(), ['ALE-1 start', 'ALE-B start', 'ALE-B end']);
  },
);

test('a CPU burner the holder left running keeps the slot until it ends', { skip }, async () => {
  const t = setup();
  // The burner closes stderr, so the first run's `done` resolves when its shell ends, not when the burner does.
  const first = t.step('ALE-1', '(sleep 1; echo "ALE-1 burner end" >> "$0") 2>/dev/null & true');
  assert.equal((await first.done).code, 0);
  const second = await t.step('ALE-2', 'true', '--wait', '10').done;
  assert.equal(second.code, 0);
  assert.match(second.stderr, /^heavy-slot: ALE-2 waits up to 10 s for the heavy slot, held by ALE-1 since /);
  assert.deepEqual(t.lines(), ['ALE-1 start', 'ALE-1 end', 'ALE-1 burner end', 'ALE-2 start', 'ALE-2 end']);
});

test('a killed heavy run does not block the next', { skip }, async () => {
  const t = setup();
  // exec, so no fork races the group kill and leaves a sleep holding the slot.
  const first = t.step('ALE-1', 'exec sleep 30');
  await until(() => t.lines().includes('ALE-1 start'));
  process.kill(-first.child.pid!, 'SIGKILL');
  await first.done;
  // With no --wait, a run that found the slot busy would exit 75 at once, so exit 0 shows the killed holder let it go.
  assert.equal((await t.step('ALE-2', 'true').done).code, 0);
  assert.deepEqual(t.lines().slice(-2), ['ALE-2 start', 'ALE-2 end']);
});

test(
  'a heavy-slot run inside the slot runs at once, while the slot stays busy for others (ALE-1177)',
  { skip },
  async () => {
    const t = setup();
    const outer = t.step(
      'ALE-1',
      `"${HEAVY_SLOT}" run ALE-1 -- sh -c 'echo "inner $HEAVY_SLOT" >> "$0"' "$0"; exec sleep 120`,
    );
    await until(() => t.lines().includes('inner ALE-1'));
    assert.equal((await t.run('run', 'ALE-2', '--', 'true').done).code, 75);
    await stop(outer);
  },
);

test(
  'while the backpressure file exists, a new run exits 75 at once quoting its first line, and runs once it is gone (ALE-1377)',
  { skip },
  async () => {
    const t = setup();
    t.slowDown('swap-ins 900,000 pages a minute\ntop: ALE-9 next-server 2.1 GB\n');
    const started = Date.now();
    const refused = await t.step('ALE-1', 'true', '--wait', '10').done;
    assert.ok(Date.now() - started < AT_ONCE_MS, 'the refusal was not at once');
    assert.equal(refused.code, 75);
    assert.equal(
      refused.stderr,
      `heavy-slot: ALE-1 did not start: the Mac is slowed down: swap-ins 900,000 pages a minute. Retry once ${t.backpressure} is gone, or check the head's CI run instead\n`,
    );
    t.slowDown('');
    const empty = await t.step('ALE-1', 'true').done;
    assert.equal(empty.code, 75);
    assert.match(
      empty.stderr,
      new RegExp(`the Mac is slowed down: ${t.backpressure} exists\\. `),
      'an empty file still means slowed down',
    );
    assert.deepEqual(t.lines(), [], 'a refused run ran its command');
    t.slowDown(null);
    assert.equal((await t.step('ALE-1', 'true').done).code, 0);
    assert.deepEqual(t.lines(), ['ALE-1 start', 'ALE-1 end']);
  },
);

test(
  'a slowdown that starts while a run holds the slot lets it and runs inside it go on, and sends a waiter away at once (ALE-1377)',
  { skip },
  async () => {
    const t = setup();
    // The holder's own heavy-slot step runs only once the Mac is slowed down.
    const holder = t.step(
      'ALE-1',
      `until [ -e "$JOB_RUNNER_BACKPRESSURE" ]; do sleep 0.1; done; "${HEAVY_SLOT}" run ALE-1 -- sh -c 'echo "inner $HEAVY_SLOT" >> "$0"' "$0"`,
    );
    await until(() => t.lines().includes('ALE-1 start'));
    const waiter = t.step('ALE-2', 'true', '--wait', '20');
    await until(() => waiter.stderr() !== '');
    t.slowDown('swap in use 9,000 MB');
    const started = Date.now();
    const refused = await waiter.done;
    assert.ok(Date.now() - started < AT_ONCE_MS, 'the waiter kept waiting while the Mac was slowed down');
    assert.equal(refused.code, 75);
    assert.match(refused.stderr, /\nheavy-slot: ALE-2 did not start: the Mac is slowed down: swap in use 9,000 MB\. /);
    assert.equal((await holder.done).code, 0);
    assert.deepEqual(t.lines(), ['ALE-1 start', 'inner ALE-1', 'ALE-1 end']);
  },
);

test('the command sees HEAVY_SLOT set to its key', { skip }, async () => {
  const t = setup();
  const run = await t.step('ALE-1', 'echo "slot $HEAVY_SLOT" >> "$0"').done;
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(t.lines(), ['ALE-1 start', 'slot ALE-1', 'ALE-1 end']);
});

test('the command exit code comes back, and a malformed call prints usage', { skip }, async () => {
  const t = setup();
  assert.equal((await t.run('run', 'ALE-1', '--', 'sh', '-c', 'exit 3').done).code, 3);
  for (const args of [
    ['ALE-1', 'true'],
    ['run', 'ALE-1', '--wait', 'soon', '--', 'true'],
  ]) {
    const bad = await t.run(...args).done;
    assert.equal(bad.code, 64, args.join(' '));
    assert.match(bad.stderr, /^usage: heavy-slot run KEY \[--wait SECONDS\] -- <command>/);
  }
});
