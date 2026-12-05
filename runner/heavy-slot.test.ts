import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const HEAVY_SLOT = path.join(import.meta.dirname, 'heavy-slot');
/** Every process group a test starts, killed at the end so a failed test leaves no orphans. */
const groups = new Set<number>();
after(() => {
  for (const pid of groups) try { process.kill(-pid, 'SIGKILL'); } catch {}
});
const skip = !existsSync('/usr/bin/lockf') && 'heavy-slot needs the macOS lockf';

/** A lock file and a log that each run's command appends to. */
function setup() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'heavy-slot-'));
  const log = path.join(dir, 'log');
  const env: NodeJS.ProcessEnv = { ...process.env, HEAVY_SLOT_LOCK: path.join(dir, 'heavy-slot.lock') };
  delete env.HEAVY_SLOT;
  const lines = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []);
  /** Starts `heavy-slot` in its own process group; `done` resolves with its exit code and stderr, or kills the group and rejects after 15 s. */
  const run = (...args: string[]) => {
    const child = spawn(HEAVY_SLOT, args, { env, cwd: dir, detached: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    groups.add(child.pid!);
    const done = new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
      const timer = setTimeout(() => {
        try { process.kill(-child.pid!, 'SIGKILL'); } catch {}
        reject(new Error(`heavy-slot ${args.join(' ')} did not finish in 15 s`));
      }, 15_000);
      child.on('close', (code) => { clearTimeout(timer); resolve({ code, stderr }); });
    });
    return { child, done, stderr: () => stderr };
  };
  const step = (key: string, body: string) => run('run', key, '--', 'sh', '-c', `echo "${key} start" >> "$0"; ${body}; echo "${key} end" >> "$0"`, log);
  return { lines, run, step };
}

async function until(check: () => boolean, ms = 5000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test('two heavy runs started together take turns: the second waits for the first and says who holds the slot', { skip }, async () => {
  const t = setup();
  const first = t.step('ALE-1', 'sleep 2');
  await until(() => t.lines().includes('ALE-1 start'));
  const second = t.step('ALE-2', 'true');
  await until(() => second.stderr() !== '');
  assert.deepEqual(t.lines(), ['ALE-1 start'], 'the second run started while the first held the slot');
  const [a, b] = await Promise.all([first.done, second.done]);
  assert.deepEqual([a.code, b.code], [0, 0]);
  assert.deepEqual(t.lines(), ['ALE-1 start', 'ALE-1 end', 'ALE-2 start', 'ALE-2 end']);
  assert.match(b.stderr, /^heavy-slot: ALE-2 waits for the heavy slot, held by ALE-1 since \d+:\d\d [AP]M \w+; /);
  assert.equal(a.stderr, '', 'a free slot starts at once, with no message');
});

test('a CPU burner the holder left running keeps the slot until it ends', { skip }, async () => {
  const t = setup();
  // The burner closes stderr, so the first run's `done` resolves when its shell ends, not when the burner does.
  const first = t.step('ALE-1', '(sleep 1; echo "ALE-1 burner end" >> "$0") 2>/dev/null & true');
  assert.equal((await first.done).code, 0);
  const second = await t.step('ALE-2', 'true').done;
  assert.equal(second.code, 0);
  assert.match(second.stderr, /^heavy-slot: ALE-2 waits for the heavy slot, held by ALE-1 since /);
  assert.deepEqual(t.lines(), ['ALE-1 start', 'ALE-1 end', 'ALE-1 burner end', 'ALE-2 start', 'ALE-2 end']);
});

test('a killed heavy run does not block the next', { skip }, async () => {
  const t = setup();
  // exec, so no fork races the group kill and leaves a sleep holding the slot.
  const first = t.step('ALE-1', 'exec sleep 30');
  await until(() => t.lines().includes('ALE-1 start'));
  process.kill(-first.child.pid!, 'SIGKILL');
  await first.done;
  const started = Date.now();
  assert.equal((await t.step('ALE-2', 'true').done).code, 0);
  assert.ok(Date.now() - started < 2000, 'the next run did not wait for the killed holder');
  assert.deepEqual(t.lines().slice(-2), ['ALE-2 start', 'ALE-2 end']);
});

test('the command sees HEAVY_SLOT set to its key', { skip }, async () => {
  const t = setup();
  const run = await t.step('ALE-1', 'echo "slot $HEAVY_SLOT" >> "$0"').done;
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(t.lines(), ['ALE-1 start', 'slot ALE-1', 'ALE-1 end']);
});

test('the command exit code comes back, and a malformed call prints usage', { skip }, async () => {
  const t = setup();
  assert.equal((await t.run('run', 'ALE-1', '--', 'sh', '-c', 'exit 3').done).code, 3);
  const bad = await t.run('ALE-1', 'true').done;
  assert.equal(bad.code, 64);
  assert.match(bad.stderr, /^usage: heavy-slot run KEY -- <command>/);
});
