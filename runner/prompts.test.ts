import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { read } from './ledger.ts';

test('the lead prompt gives a wait on a background job that returns within seconds of the job ending (ALE-524)', async () => {
  const wait = read('./prompts/lead.md').match(/`(while kill -0 <pid>[^`]*)`/)?.[1];
  assert.ok(wait, 'runner/prompts/lead.md gives a `while kill -0 <pid> ...` wait');
  const job = spawn('sleep', ['3'], { stdio: 'ignore' });
  let ended = 0;
  job.on('exit', () => {
    ended = Date.now();
  });
  const waiter = spawn('sh', ['-c', wait.replace('<pid>', String(job.pid))], { stdio: 'ignore' });
  const code = await new Promise((resolve) => waiter.on('exit', resolve));
  const returned = Date.now();
  assert.equal(code, 0);
  assert.ok(ended, 'the wait returned before the job ended');
  assert.ok(returned - ended < 7000, `the wait returned ${returned - ended} ms after the job ended`);
});

test("each ticket.ts command the lead prompt's Linear section names takes the arguments it names (ALE-541, ALE-996)", () => {
  const linear = read('./prompts/lead.md').split('\n## Linear\n')[1]!;
  const named = [...linear.matchAll(/`([a-z-]+(?: [^`]*)?)`/g)]
    .map((m) => m[1]!)
    .filter((n) => !n.startsWith('linear-personal') && !n.startsWith('date '));
  assert.deepEqual(
    named.map((n) => n.split(' ')[0]),
    ['show', 'comment', 'edit', 'sub-issue', 'done', 'cancel', 'follow-up'],
  );
  for (const n of named)
    assert.match(
      read('./ticket.ts'),
      new RegExp(`ticket ${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[ \n]`),
      `ticket.ts has no usage line "ticket ${n}"`,
    );
});

test(
  'the lead and review prompts name a heavy-slot command that runs as written (ALE-727)',
  { skip: !existsSync('/usr/bin/lockf') && 'heavy-slot needs the macOS lockf' },
  () => {
    const lock = path.join(mkdtempSync(path.join(os.tmpdir(), 'prompts-heavy-slot-')), 'heavy-slot.lock');
    for (const prompt of ['./prompts/lead.md', './prompts/review.md']) {
      const named = read(prompt).match(/`((?:<runner>\/)?heavy-slot run KEY -- <command>)`/)?.[1];
      assert.ok(named, `runner/${prompt.slice(2)} names \`heavy-slot run KEY -- <command>\``);
      const command = named
        .replace('<runner>', import.meta.dirname)
        .replace('KEY', 'ALE-1')
        .replace('<command>', `sh -c 'echo $HEAVY_SLOT'`);
      const r = spawnSync('sh', ['-c', command], {
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${import.meta.dirname}:${process.env.PATH}`,
          HEAVY_SLOT: '',
          HEAVY_SLOT_LOCK: lock,
          JOB_RUNNER_BACKPRESSURE: `${lock}.backpressure`,
        },
      });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout, 'ALE-1\n');
    }
  },
);
