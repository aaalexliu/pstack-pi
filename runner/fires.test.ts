import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { saveFires } from './fire-log.ts';
import { issueCreate } from './linear-writes.ts';
import { stateFiles, type Fires } from './state-files.ts';
import { heldPi, tmuxSetEnvironment } from './writes.ts';

const newRoot = () => ({ worktreeRoot: mkdtempSync(path.join(os.tmpdir(), 'job-runner-fires-')) });
const logOf = ({ worktreeRoot }: { worktreeRoot: string }) =>
  JSON.parse(readFileSync(path.join(worktreeRoot, 'fires.json'), 'utf8')) as Fires;
const localDay = (daysAgo: number) => {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo).toLocaleDateString('en-CA');
};
const forgetEarlierFires = () => saveFires(newRoot());

test('each call of a write or a state file adds one to its own count for the day, a call that fails too, and the log write adds none', async () => {
  forgetEarlierFires();
  const root = newRoot();
  heldPi([]);
  heldPi([]);
  tmuxSetEnvironment('ALE-1');
  const refused = () => Promise.reject(new Error('Linear is down'));
  await assert.rejects(
    issueCreate(refused, { teamId: '', stateId: '', delegateId: '', labelIds: [], title: '', description: '' }),
    /Linear is down/,
  );
  assert.throws(() => stateFiles.pane.write('%1', { dir: path.join(root.worktreeRoot, 'gone') }));
  saveFires(root);
  assert.deepEqual(logOf(root), {
    [localDay(0)]: { heldPi: 2, tmuxSetEnvironment: 1, issueCreate: 1, pane: 1, 'fires.json': 1 },
  });
  heldPi([]);
  saveFires(root);
  assert.deepEqual(logOf(root), {
    [localDay(0)]: { heldPi: 3, tmuxSetEnvironment: 1, issueCreate: 1, pane: 1, 'fires.json': 2 },
  });
});

test('the log keeps the last 60 days, today included', () => {
  forgetEarlierFires();
  const root = newRoot();
  const day = { heldPi: 1 };
  writeFileSync(
    path.join(root.worktreeRoot, 'fires.json'),
    JSON.stringify({ [localDay(60)]: day, [localDay(59)]: day }),
  );
  saveFires(root);
  assert.deepEqual(Object.keys(logOf(root)), [localDay(59), localDay(0)]);
});

test('a log that cannot be written keeps its counts for the next pass', (t) => {
  forgetEarlierFires();
  const errors = t.mock.method(console, 'error', () => {});
  const root = newRoot();
  heldPi([]);
  writeFileSync(path.join(root.worktreeRoot, 'fires.json'), 'not json');
  saveFires(root);
  assert.equal(errors.mock.callCount(), 1);
  writeFileSync(path.join(root.worktreeRoot, 'fires.json'), '{}');
  saveFires(root);
  assert.equal(logOf(root)[localDay(0)]!.heldPi, 1);
});

test('node runner/fires.ts prints each count over the last 30 days, then the entries with none', () => {
  const root = newRoot();
  writeFileSync(
    path.join(root.worktreeRoot, 'fires.json'),
    JSON.stringify({
      [localDay(30)]: { heldPi: 5 },
      [localDay(29)]: { commentUpdate: 2 },
      [localDay(0)]: { commentUpdate: 3 },
    }),
  );
  const example = JSON.parse(readFileSync(new URL('./config.example.json', import.meta.url), 'utf8')) as object;
  const config = path.join(root.worktreeRoot, 'config.json');
  writeFileSync(config, JSON.stringify({ ...example, ...root }));
  const out = execFileSync(process.execPath, [fileURLToPath(new URL('./fires.ts', import.meta.url))], {
    env: { ...process.env, JOB_RUNNER_CONFIG: config },
    encoding: 'utf8',
  });
  const [counted, none] = out.split(/\n\n\d+ with none:\n/);
  assert.match(
    counted!,
    new RegExp(`^Fires in the last 30 days. The log has 2 of them, from ${localDay(29)}.\n +5  commentUpdate$`),
  );
  const names = none!.trim().split(/\s+/);
  assert.ok(names.includes('heldPi') && names.includes('takeover') && !names.includes('commentUpdate'));
  assert.ok(!names.includes('writeFireLog') && !names.includes('tmuxRead'), 'what counts nothing is not listed');
});
