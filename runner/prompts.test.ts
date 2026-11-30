import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { read } from './ledger.ts';

test('the lead prompt gives a wait on a background job that returns within seconds of the job ending (ALE-524)', async () => {
  const wait = read('./prompts/lead.md').match(/`(while kill -0 <pid>[^`]*)`/)?.[1];
  assert.ok(wait, 'runner/prompts/lead.md gives a `while kill -0 <pid> ...` wait');
  const job = spawn('sleep', ['3'], { stdio: 'ignore' });
  let ended = 0;
  job.on('exit', () => { ended = Date.now(); });
  const waiter = spawn('sh', ['-c', wait.replace('<pid>', String(job.pid))], { stdio: 'ignore' });
  const code = await new Promise((resolve) => waiter.on('exit', resolve));
  const returned = Date.now();
  assert.equal(code, 0);
  assert.ok(ended, 'the wait returned before the job ended');
  assert.ok(returned - ended < 7000, `the wait returned ${returned - ended} ms after the job ended`);
});
