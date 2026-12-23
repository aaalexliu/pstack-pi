import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../../scripts/poteto-fanout.mjs', import.meta.url));

/** @param {string} clock */
const at = (clock) => `2026-11-28T${clock}Z`;
/** @param {string} clock @param {string} name @param {object} args @param {string} id */
const call = (clock, name, args, id) => ({
  type: 'message',
  timestamp: at(clock),
  message: { role: 'assistant', content: [{ type: 'toolCall', id, name, arguments: args }] },
});
/** @param {string} clock @param {string} id @param {object} details @param {boolean} [isError] */
const result = (clock, id, details, isError = false) => ({
  type: 'message',
  timestamp: at(clock),
  message: { role: 'toolResult', toolCallId: id, isError, content: [], details },
});
/** @param {string} clock @param {string} customType @param {string} sessionFile */
const steer = (clock, customType, sessionFile) => ({
  type: 'custom_message',
  timestamp: at(clock),
  customType,
  content: '',
  details: { sessionFile },
});
/** @param {string} clock */
const header = (clock) => ({ type: 'session', version: 3, timestamp: at(clock) });

/** @param {string} path @param {object[]} entries */
function writeSession(path, entries) {
  writeFileSync(path, entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n');
}

/** @param {string} home @param {string[]} args */
function run(home, args = []) {
  return execFileSync(process.execPath, [script, ...args], {
    encoding: 'utf8',
    env: { ...process.env, HOME: home, TZ: 'UTC' },
  });
}

test('poteto-fanout reports children, failed ones too, peak concurrency and nested spawns for each poteto session, timing a background child from its launch to its result or ping, a wait child by its `elapsed`, and a resume as another run', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'poteto-fanout-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const sessions = join(home, '.pi', 'agent', 'sessions');
  const project = join(sessions, '--work--');
  mkdirSync(project, { recursive: true });
  const child = (/** @type {string} */ name) => join(project, `child-${name}.jsonl`);

  writeSession(child('fix'), [
    header('10:02:00'),
    call('10:03:00', 'bash', { command: 'cd /tmp && pi -p "review this"' }, 'b1'),
    call('10:04:00', 'bash', { command: 'ls pi' }, 'b2'),
  ]);
  writeSession(child('review'), [
    header('10:03:00'),
    call('10:04:00', 'subagent', { agent: 'scout', task: 'look' }, 's1'),
  ]);
  writeSession(child('comments'), [header('10:03:30'), call('10:04:00', 'bash', { command: 'git diff' }, 'b3')]);

  writeSession(join(project, 'poteto.jsonl'), [
    header('10:00:00'),
    call('10:00:05', 'subagent', { agent: 'scout', task: 'before poteto-mode' }, 'early'),
    result('10:00:06', 'early', { sessionFile: child('early') }),
    {
      type: 'custom',
      customType: 'pstack-poteto-mode',
      data: { version: 1, enabled: true },
      timestamp: at('10:01:00'),
    },
    {
      type: 'message',
      timestamp: at('10:01:00'),
      message: { role: 'user', content: [{ type: 'text', text: '<skill name="poteto-mode" location="/x">' }] },
    },
    call('10:02:00', 'subagent', { name: 'fix', agent: 'poteto-agent', role: 'bug-fix', task: 'fix it' }, 'a'),
    result('10:02:01', 'a', { sessionFile: child('fix') }),
    call('10:03:00', 'subagent', { name: 'review', role: 'review', task: 'review it' }, 'b'),
    result('10:03:00', 'b', { sessionFile: child('review') }),
    call(
      '10:03:30',
      'subagent',
      { name: 'comments', agent: 'comment-sicko', role: 'no-comments', wait: true, task: 'comments' },
      'c',
    ),
    result('10:04:30', 'c', { status: 'failed', exitCode: 1, elapsed: 60, sessionFile: child('comments') }, true),
    call('10:04:40', 'subagent', { name: 'refused', agent: 'poteto-agent', role: 'bug-fix', task: 'too many' }, 'd'),
    result('10:04:40', 'd', {}, true),
    steer('10:05:00', 'subagent_ping', child('review')),
    call('10:06:00', 'subagent_resume', { sessionPath: child('review') }, 'e'),
    result('10:06:00', 'e', { sessionPath: child('review'), status: 'started' }),
    steer('10:10:00', 'subagent_result', child('fix')),
    steer('10:20:00', 'subagent_result', child('review')),
  ]);
  writeSession(child('quiet'), [header('09:00:06')]);
  writeSession(join(project, 'plain.jsonl'), [
    header('09:00:00'),
    call('09:00:05', 'subagent', { agent: 'scout', task: 'not poteto' }, 'p'),
    result('09:00:06', 'p', { sessionFile: child('quiet') }),
    call('09:40:00', 'subagent', { agent: 'scout', task: 'late' }, 'q'),
    result('09:40:00', 'q', { sessionFile: child('lost') }),
  ]);

  const poteto = `~/.pi/agent/sessions/--work--/poteto.jsonl
  poteto-mode: on at 11/28/2026, 10:01 AM UTC; counting from then
  subagents: 4 (3 started, 1 refused or aborted with no child session)
    count  agent          role
        2  poteto-agent   bug-fix
        1  -              review
        1  comment-sicko  no-comments
  most running at once: 3, first at 11/28/2026, 10:03 AM UTC
  children that tried a subagent or bash pi -p: 2 of 3 child sessions
    fix: 0 subagent call(s), 1 bash pi -p
      ~/.pi/agent/sessions/--work--/child-fix.jsonl
    review: 1 subagent call(s), 0 bash pi -p
      ~/.pi/agent/sessions/--work--/child-review.jsonl

`;
  assert.equal(run(home), poteto);

  assert.equal(
    run(home, [join(project, 'plain.jsonl')]),
    `~/.pi/agent/sessions/--work--/plain.jsonl
  poteto-mode: not seen; counting the whole session
  subagents: 2 (2 started, 0 refused or aborted with no child session)
    count  agent  role
        2  scout  -
  most running at once: 2, first at 11/28/2026, 9:40 AM UTC (2 run(s) had no recorded end)
  children that tried a subagent or bash pi -p: none of 1 child sessions (1 child session file(s) missing)

`,
    "a file named on the command line is reported even without poteto-mode, and a child that never reported back runs until the parent's last entry",
  );

  writeSession(join(project, 'serial.jsonl'), [
    header('09:59:00'),
    call('10:00:00', 'subagent', { agent: 'scout', wait: true, task: 'one' }, 's1'),
    result('10:01:00', 's1', { elapsed: 60, sessionFile: child('one') }),
    call('10:01:00', 'subagent', { agent: 'scout', wait: true, task: 'two' }, 's2'),
    result('10:02:00', 's2', { elapsed: 60, sessionFile: child('two') }),
  ]);
  assert.match(
    run(home, [join(project, 'serial.jsonl')]),
    /\n {2}most running at once: 1, first at 11\/28\/2026, 10:00 AM UTC\n/u,
    'a child that starts the second another ends does not overlap it',
  );

  writeSession(join(project, 'quick.jsonl'), [
    header('09:59:00'),
    call('10:00:00', 'subagent', { agent: 'scout', wait: true, task: 'quick' }, 'k'),
    result('10:00:00', 'k', { elapsed: 0, sessionFile: child('quick') }),
  ]);
  assert.match(
    run(home, [join(project, 'quick.jsonl')]),
    /\n {2}most running at once: 1, first at 11\/28\/2026, 10:00 AM UTC\n/u,
    'a wait child that ends within a second, so with elapsed 0, still counts',
  );

  const old = new Date('2026-11-01T00:00:00Z');
  utimesSync(join(project, 'poteto.jsonl'), old, old);
  assert.equal(run(home, ['--since', '2026-11-02']), 'No poteto-mode sessions found.\n');
  assert.equal(run(home, ['--since', '2026-10-31']), poteto);
});
