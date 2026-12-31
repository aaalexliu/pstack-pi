import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { freePort, stopLeftRunning } from '../../evals/agent/processes.ts';
import { until } from '../until.mjs';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'eval-processes-')));
after(() => rmSync(root, { recursive: true, force: true }));

const serve = "require('node:http').createServer((q, r) => r.end('ok')).listen(process.env.PORT, '127.0.0.1')";

/** @param {string} cwd @param {number} port */
function server(cwd, port) {
  mkdirSync(cwd, { recursive: true });
  const child = spawn(process.execPath, ['-e', serve], {
    cwd,
    env: { PORT: String(port) },
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
  return child;
}

/** @param {number} port */
const answers = (port) =>
  fetch(`http://127.0.0.1:${port}/`).then(
    () => true,
    () => false,
  );

/** @param {import('node:child_process').ChildProcess} child */
const exited = (child) => new Promise((done) => child.once('exit', done));

test('a trial gets a port nothing listens on, even while an earlier server still runs', async () => {
  const taken = await freePort();
  const earlier = server(join(root, 'earlier'), taken);
  after(() => earlier.kill('SIGKILL'));
  await until(() => answers(taken));
  for (let trial = 0; trial < 5; trial++) {
    const port = await freePort();
    assert.notEqual(port, taken);
    assert.equal(await answers(port), false);
  }
});

test(
  'after a trial, a server it left running in its folder or on its port is gone, and one outside both still runs',
  { skip: process.platform !== 'darwin' },
  async () => {
    const [inFolder, onPort, outside] = await Promise.all([freePort(), freePort(), freePort()]);
    const trial = join(root, 'w001');
    const left = server(join(trial, 'parcel-rates'), inFolder);
    const moved = server(join(root, 'elsewhere'), onPort);
    const other = server(join(root, 'w002', 'parcel-rates'), outside);
    after(() => other.kill('SIGKILL'));
    await until(async () => (await answers(inFolder)) && (await answers(onPort)) && (await answers(outside)));
    const gone = Promise.all([exited(left), exited(moved)]);
    stopLeftRunning(trial, onPort);
    await gone;
    assert.equal(await answers(inFolder), false);
    assert.equal(await answers(onPort), false);
    assert.equal(await answers(outside), true);
  },
);
