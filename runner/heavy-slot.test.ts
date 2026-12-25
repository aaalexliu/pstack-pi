import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { until } from '../tests/until.mjs';

const HEAVY_SLOT = path.join(import.meta.dirname, 'heavy-slot');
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
const opts = { skip: !existsSync('/usr/bin/lockf') && 'heavy-slot needs the macOS lockf', timeout: 60_000 };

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
  const run = (...args: string[]) => {
    const child = spawn(HEAVY_SLOT, args, { env, cwd: dir, detached: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    groups.add(child.pid!);
    const done = new Promise<{ code: number | null; stderr: string }>((resolve) => {
      child.on('close', (code) => resolve({ code, stderr }));
    });
    return { child, done, stderr: () => stderr };
  };
  const step = (key: string, body: string, ...opts: string[]) =>
    run('run', key, ...opts, '--', 'sh', '-c', `echo "${key} start" >> "$0"; ${body}; echo "${key} end" >> "$0"`, log);
  const slowDown = (why: string | null) =>
    why === null ? rmSync(backpressure, { force: true }) : writeFileSync(backpressure, why);
  const fakeClock = (ms: number) => {
    const clock = path.join(dir, 'clock');
    const bin = path.join(dir, 'bin');
    const msEachDateCallTakes = 15;
    writeFileSync(clock, String(ms));
    mkdirSync(bin, { recursive: true });
    const tool = (name: string, body: string) =>
      writeFileSync(path.join(bin, name), `#!/bin/sh\nnow=$(cat '${clock}')\n${body}\n`, { mode: 0o755 });
    tool(
      'date',
      `[ "$1" = +%s ] || exec /bin/date "$@"\necho $((now / 1000))\necho $((now + ${msEachDateCallTakes})) > '${clock}'`,
    );
    tool('sleep', `echo $((now + $1 * 1000)) > '${clock}'`);
    env.PATH = `${bin}:${process.env.PATH}`;
    return { now: () => Number(readFileSync(clock, 'utf8')) };
  };
  return { lines, run, step, slowDown, backpressure, fakeClock };
}

async function killAndWait(run: { child: { pid?: number | undefined }; done: Promise<unknown> }) {
  process.kill(-run.child.pid!, 'SIGKILL');
  await run.done;
}

test(
  'a run that finds the slot busy exits 75 at once, naming the holder and how long it has held the slot (ALE-803)',
  opts,
  async () => {
    const t = setup();
    const holder = t.step('ALE-1', 'exec sleep 120');
    await until(() => t.lines().includes('ALE-1 start'));
    const second = await t.step('ALE-2', 'true').done;
    assert.equal(second.code, 75);
    assert.match(second.stderr, /^heavy-slot: ALE-2 did not start.* held by ALE-1 since \d+:\d\d [AP]M \w+ \(0 min\)/);
    assert.deepEqual(t.lines(), ['ALE-1 start'], 'the second run started while the first held the slot');
    await killAndWait(holder);
  },
);

test(
  'a run with --wait SECONDS waits that long for a busy slot, even when it starts late in a second, where a 2 s wait once ended after 1.1 s, then exits 75 (ALE-803, ALE-853)',
  opts,
  async () => {
    const t = setup();
    const holder = t.step('ALE-1', 'exec sleep 120');
    await until(() => t.lines().includes('ALE-1 start'));
    for (const startedAt of [900, 915, 930, 945, 960, 975, 990]) {
      const clock = t.fakeClock(startedAt);
      const run = await t.step(`ALE-${startedAt}`, 'true', '--wait', '2').done;
      const waited = clock.now() - startedAt;
      assert.ok(
        waited >= 2000 && waited < 10_000,
        `a run started ${startedAt} ms into a second waited ${waited} ms for a 2 s limit`,
      );
      assert.equal(run.code, 75);
      assert.match(run.stderr, /did not start.* held by ALE-1 since /);
    }
    assert.deepEqual(t.lines(), ['ALE-1 start']);
    await killAndWait(holder);
  },
);

test(
  'two heavy runs started together take turns: the second, with --wait, waits for the first and says who holds the slot',
  opts,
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
  opts,
  async () => {
    const t = setup();
    const holder = t.step('ALE-1', 'exec sleep 120');
    await until(() => t.lines().includes('ALE-1 start'));
    const a = t.step('ALE-A', 'sleep 1', '--wait', '20');
    await until(() => a.stderr() !== '');
    const b = t.step('ALE-B', 'sleep 1', '--wait', '20');
    await until(() => b.stderr() !== '');
    await killAndWait(holder);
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
  opts,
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
    await killAndWait(a);
    await killAndWait(holder);
    assert.equal((await b.done).code, 0);
    assert.deepEqual(t.lines(), ['ALE-1 start', 'ALE-B start', 'ALE-B end']);
  },
);

test('a CPU burner the holder left running keeps the slot until it ends', opts, async () => {
  const t = setup();
  const burnerThatLetsGoOfStderr = '(sleep 1; echo "ALE-1 burner end" >> "$0") 2>/dev/null & true';
  const first = t.step('ALE-1', burnerThatLetsGoOfStderr);
  assert.equal((await first.done).code, 0);
  const second = await t.step('ALE-2', 'true', '--wait', '10').done;
  assert.equal(second.code, 0);
  assert.match(second.stderr, /^heavy-slot: ALE-2 waits up to 10 s for the heavy slot, held by ALE-1 since /);
  assert.deepEqual(t.lines(), ['ALE-1 start', 'ALE-1 end', 'ALE-1 burner end', 'ALE-2 start', 'ALE-2 end']);
});

test('a killed heavy run does not block the next, which starts without --wait', opts, async () => {
  const t = setup();
  const first = t.step('ALE-1', 'exec sleep 30');
  await until(() => t.lines().includes('ALE-1 start'));
  process.kill(-first.child.pid!, 'SIGKILL');
  await first.done;
  assert.equal((await t.step('ALE-2', 'true').done).code, 0);
  assert.deepEqual(t.lines().slice(-2), ['ALE-2 start', 'ALE-2 end']);
});

test(
  'a heavy-slot run inside the slot runs at once, while the slot stays busy for others (ALE-1177)',
  opts,
  async () => {
    const t = setup();
    const outer = t.step(
      'ALE-1',
      `"${HEAVY_SLOT}" run ALE-1 -- sh -c 'echo "inner $HEAVY_SLOT" >> "$0"' "$0"; exec sleep 120`,
    );
    await until(() => t.lines().includes('inner ALE-1'));
    assert.equal((await t.run('run', 'ALE-2', '--', 'true').done).code, 75);
    await killAndWait(outer);
  },
);

test(
  'while the backpressure file exists, a new run exits 75 at once quoting its first line, and runs once it is gone (ALE-1377)',
  opts,
  async () => {
    const t = setup();
    t.slowDown('swap-ins 900,000 pages a minute\ntop: ALE-9 next-server 2.1 GB\n');
    const clock = t.fakeClock(0);
    const refused = await t.step('ALE-1', 'true', '--wait', '10').done;
    assert.ok(clock.now() < 1000, 'the refused run waited first');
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
  opts,
  async () => {
    const t = setup();
    const innerRunOnceSlowedDown = `until [ -e "$JOB_RUNNER_BACKPRESSURE" ]; do sleep 0.1; done; "${HEAVY_SLOT}" run ALE-1 -- sh -c 'echo "inner $HEAVY_SLOT" >> "$0"' "$0"`;
    const holder = t.step('ALE-1', innerRunOnceSlowedDown);
    await until(() => t.lines().includes('ALE-1 start'));
    const waiter = t.step('ALE-2', 'true', '--wait', '20');
    await until(() => waiter.stderr() !== '');
    t.slowDown('swap in use 9,000 MB');
    const refused = await waiter.done;
    assert.equal(refused.code, 75);
    assert.match(refused.stderr, /\nheavy-slot: ALE-2 did not start: the Mac is slowed down: swap in use 9,000 MB\. /);
    assert.equal((await holder.done).code, 0);
    assert.deepEqual(t.lines(), ['ALE-1 start', 'inner ALE-1', 'ALE-1 end']);
  },
);

test('the command sees HEAVY_SLOT set to its key', opts, async () => {
  const t = setup();
  const run = await t.step('ALE-1', 'echo "slot $HEAVY_SLOT" >> "$0"').done;
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(t.lines(), ['ALE-1 start', 'slot ALE-1', 'ALE-1 end']);
});

test('the command exit code comes back, and a malformed call prints usage', opts, async () => {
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
