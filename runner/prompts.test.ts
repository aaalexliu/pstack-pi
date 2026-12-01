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

test('the lead prompt files work outside the ticket with a ticket.ts command that takes the arguments it names (ALE-541)', () => {
  const named = read('./prompts/lead.md').match(/`(follow-up [^`]*)`/)?.[1];
  assert.ok(named, 'runner/prompts/lead.md names `follow-up <arguments>`');
  assert.ok(read('./ticket.ts').includes(`ticket ${named}\n`), `ticket.ts has no usage line "ticket ${named}"`);
});
