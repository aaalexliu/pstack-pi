import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { loadConfig } from './runner.ts';
import { step } from './slowdown.ts';

const T0 = Date.parse('2026-12-17T21:40:00Z');
const PATH = process.env.PATH;

type GraphQL = {
  query: string;
  variables: {
    title: string;
    user: string;
    input: { title: string; description: string; issueId: string; body: string };
  };
};

/**
 * A Mac on fake tools. `vm_stat`, `sysctl`, `top`, `ps`, `lsof`, `launchctl`, `tmux` and `memory_pressure` print
 * what the files in `dir` say, and each run of slowdown.ts gets its own clock. The processes:
 * - 101 node, in the checkout of ALE-7, and 102 Chrome for Testing, its child, running in /
 * - 201 cass, run by the launchd agent local.cass-index
 * - 301 next-server in the scratch folder /private/tmp/ale-1244-rr2
 * - 401 vim, in a tmux pane whose shell is 400, in the home folder
 * - 581 fseventsd, root's, so not in this user's `ps`
 * - 501 OrbStack Helper, in ALE-7's checkout but shared, under 500 OrbStack, the app launchd started
 */
function setup() {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'slowdown-test-')));
  const bin = path.join(dir, 'bin'),
    root = path.join(dir, 'worktrees'),
    checkout = path.join(root, 'job-ale-7-fix-it');
  mkdirSync(bin);
  mkdirSync(checkout, { recursive: true });
  const tool = (name: string, body: string) =>
    writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  const file = (name: string) => path.join(dir, name);
  tool('vm_stat', `echo "Swapins:                                  $(cat ${file('swapins')})."`);
  tool(
    'sysctl',
    `case "$2" in vm.swapusage) echo "total = 14336.00M  used = 13800.00M  free = 536.00M  (encrypted)" ;; kern.memorystatus_vm_pressure_level) cat ${file('level')} ;; *) exit 2 ;; esac`,
  );
  tool(
    'top',
    `printf 'Processes: 700 total\\n\\nPID    COMMAND          MEM\\n581    fseventsd        4951M\\n101    node             3100M+\\n102    Google Chrome Fo 800M\\n201    cass             1200M\\n301    next-server (v1  2G\\n401    vim              512K\\n501    OrbStack Helper  256K\\n'`,
  );
  tool(
    'ps',
    `printf '  101     1 ??       node ./node_modules/.bin/next dev\\n  102   101 ??       /Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing\\n  201     1 ??       /opt/homebrew/bin/cass index\\n  301     1 ??       next-server (v15)\\n  400     1 ttys001  -zsh\\n  401   400 ttys001  vim notes.md\\n  500     1 ??       /Applications/OrbStack.app/Contents/MacOS/OrbStack\\n  501   500 ??       /Applications/OrbStack.app/Contents/MacOS/OrbStack Helper\\n'`,
  );
  tool(
    'lsof',
    `printf 'p101\\nn${checkout}/apps/web\\np102\\nn/\\np201\\nn/\\np301\\nn/private/tmp/ale-1244-rr2\\np400\\nn${os.homedir()}\\np401\\nn${os.homedir()}\\np500\\nn/\\np501\\nn${checkout}\\n'`,
  );
  tool(
    'launchctl',
    `printf 'PID\\tStatus\\tLabel\\n201\\t0\\tlocal.cass-index\\n500\\t0\\tapplication.dev.orbstack.170496.319248406\\n-\\t0\\tlocal.m1-metrics\\n'`,
  );
  tool(
    'tmux',
    `case "$1" in list-panes) printf '400\\tnotes:1 editor\\n' ;; list-windows) printf 'ALE-7:0 lead\\nALE-7:1 ALE-9 sub-lead\\nnotes:1 editor\\n' ;; esac`,
  );
  tool('memory_pressure', `echo "System-wide memory free percentage: 22%"`);
  writeFileSync(file('level'), '1');
  writeFileSync(file('heavy-slot.lock'), 'ALE-1357 since 5:39 PM EST\n');
  mkdirSync(file('heavy-slot.lock.queue'));
  writeFileSync(file('heavy-slot.lock.queue/1'), 'ALE-1349\n');
  writeFileSync(file('heavy-slot.lock.queue/2'), 'ALE-1361\n');
  writeFileSync(
    file('config.json'),
    JSON.stringify({
      linearTokenCommand: 'true',
      team: 'ALE',
      runnerUser: 'runner',
      askAssignee: 'Alex',
      worktreeRoot: root,
      repos: { 'pstack-pi': { path: dir, base: 'main' } },
      models: { lead: 'a', review: 'b' },
      maxSwapInsPerMinute: 150_000,
    }),
  );
  const backpressure = file('runner-backpressure');
  /** A fake Linear: the issues filed, by title, and each comment, by issue id. */
  const linear = {
    down: false,
    issues: [] as { id: string; title: string; description: string; input: Record<string, unknown> }[],
    comments: [] as { issueId: string; body: string }[],
  };
  const fetchFn = (async (_url: string, init: { body: string }) => {
    const { query, variables } = (await new Response(init.body).json()) as GraphQL;
    if (linear.down) return new Response('{"errors":[{"message":"down"}]}', { status: 500 });
    const data = query.startsWith('query Find')
      ? {
          issues: {
            nodes: linear.issues
              .filter((i) => i.title === variables.title)
              .map((i) => ({ id: i.id, identifier: i.id })),
          },
          teams: {
            nodes: [
              {
                id: 'team',
                states: {
                  nodes: [
                    { id: 'backlog', name: 'Backlog' },
                    { id: 'todo', name: 'Todo' },
                  ],
                },
              },
            ],
          },
          users: { nodes: variables.user === 'runner' ? [{ id: 'runner-id' }] : [] },
          issueLabels: { nodes: [{ id: 'pstack-pi-id' }] },
        }
      : query.startsWith('mutation Create')
        ? (linear.issues.push({
            id: `ALE-${900 + linear.issues.length}`,
            title: variables.input.title,
            description: variables.input.description,
            input: variables.input,
          }),
          { issueCreate: { issue: { identifier: linear.issues.at(-1)!.id } } })
        : query.startsWith('mutation Comment')
          ? (linear.comments.push(variables.input), { commentCreate: { success: true } })
          : null;
    return new Response(JSON.stringify(data ? { data } : { errors: [{ message: `unknown query ${query}` }] }));
  }) as unknown as typeof fetch;
  return {
    backpressure,
    logs: file('logs'),
    linear,
    tmux: path.join(bin, 'tmux'),
    /** Runs one step `minutes` after T0 with vm_stat's running swap-in total at `swapins`, and returns its log line. */
    run: async (minutes: number, swapins: number, level = 1) => {
      writeFileSync(file('swapins'), String(swapins));
      writeFileSync(file('level'), String(level));
      Object.assign(process.env, {
        TZ: 'America/New_York',
        PATH: `${bin}:${PATH}`,
        JOB_RUNNER_TMUX: path.join(bin, 'tmux'),
        JOB_RUNNER_BACKPRESSURE: backpressure,
        SLOWDOWN_STATE: file('state.json'),
        SLOWDOWN_LOG_DIR: file('logs'),
        HEAVY_SLOT_LOCK: file('heavy-slot.lock'),
      });
      return step(loadConfig(file('config.json')), T0 + minutes * 60_000, fetchFn);
    },
    slowed: () => (existsSync(backpressure) ? readFileSync(backpressure, 'utf8') : null),
  };
}

test('one reading over the limit writes nothing, and a calm one after it resets the count', async () => {
  const t = setup();
  await t.run(0, 0);
  assert.match(await t.run(1, 300_000), /^over: swap-ins ran 300,000 pages a minute/);
  assert.equal(t.slowed(), null);
  await t.run(5, 300_000);
  assert.match(await t.run(6, 600_000), /over:/);
  assert.equal(t.slowed(), null, 'over, calm, over is not two in a row');
});

test('two readings in a row over the limit write the backpressure file with the top 5 owners and a snapshot', async () => {
  const t = setup();
  await t.run(0, 0);
  await t.run(1, 300_000);
  assert.match(
    await t.run(2, 600_000),
    /slowed down: swap-ins ran 300,000 pages a minute over the last 2 minutes, over the 150,000 limit; snapshot /,
  );
  const lines = t.slowed()!.split('\n');
  assert.match(
    lines[0]!,
    /^swap-ins ran 300,000 pages a minute over the last 2 minutes, over the 150,000 limit, since 4:42 PM EST$/,
  );
  assert.deepEqual(
    lines.filter((l) => l.startsWith('- ')),
    [
      '- system: 4,951 MB (fseventsd 4,951 MB)',
      '- ALE-7: 3,900 MB (node 3,100 MB, Google Chrome Fo 800 MB)',
      '- ALE-1244: 2,048 MB (next-server (v1 2,048 MB)',
      '- launchd local.cass-index: 1,200 MB (cass 1,200 MB)',
      '- tmux notes:1 editor: 1 MB (vim 1 MB)',
    ],
  );
  const [snap] = readdirSync(t.logs) as [string];
  const text = readFileSync(path.join(t.logs, snap), 'utf8');
  assert.ok(lines[2]!.includes(path.join(t.logs, snap)), 'the file names its snapshot');
  assert.match(text, /Swap in use 13,800 MB, memory pressure normal, 22% memory free, load/);
  assert.match(text, /\| 102 \| Google Chrome Fo \| 800 \| ALE-7 \|/);
  assert.match(
    text,
    /\| 501 \| OrbStack Helper \| 0 \| launchd application\.dev\.orbstack \|/,
    'a shared program belongs to no ticket',
  );
  assert.match(text, /ALE-7:1 ALE-9 sub-lead/);
  assert.match(text, /Last holder: ALE-1357 since 5:39 PM EST\. In line: ALE-1349, ALE-1361\./);
});

test('a snapshot says when tmux fails, rather than showing no windows', async () => {
  const t = setup();
  rmSync(t.tmux);
  await t.run(0, 0);
  await t.run(1, 300_000);
  await t.run(2, 600_000);
  const text = readFileSync(path.join(t.logs, readdirSync(t.logs)[0]!), 'utf8');
  assert.match(text, /## tmux windows\n\n```\ntmux failed, so no process has a tmux owner: \S/);
  assert.match(t.slowed() ?? '', /- other: 1 MB \(vim 1 MB\)/, 'the vim in a tmux pane falls back to other');
});

test('two calm readings delete the backpressure file, and one does not', async () => {
  const t = setup();
  await t.run(0, 0);
  await t.run(1, 300_000);
  await t.run(2, 600_000);
  assert.ok(t.slowed());
  // Swap-ins stop. At minute 3 the window still reaches back to minute 0: 600,000 pages over 3 minutes.
  assert.match(await t.run(3, 600_000), /over: swap-ins ran 200,000 pages a minute over the last 3 minutes/);
  assert.match(await t.run(5, 600_000), /under the limits/);
  assert.ok(t.slowed(), 'one calm reading keeps it');
  assert.match(await t.run(6, 600_000), /^cleared after 4 minutes$/);
  assert.equal(t.slowed(), null);
});

test('critical memory pressure twice in a row counts as slowed down, and warn does not', async () => {
  const t = setup();
  await t.run(0, 0, 2);
  await t.run(1, 0, 2);
  assert.equal(t.slowed(), null, 'warn is common and does not hold work back');
  await t.run(2, 0, 4);
  await t.run(3, 0, 4);
  assert.match(t.slowed() ?? '', /^the kernel reports critical memory pressure, since 4:43 PM EST\n/);
});

const host = os.hostname().replace(/\..*$/, '');
/** Runs one step a minute from `from` to `to`, with swap-ins growing by `perMinute` from `start`. */
async function swap(t: ReturnType<typeof setup>, from: number, to: number, start: number, perMinute: number) {
  const said: string[] = [];
  for (let m = from; m <= to; m++) said.push(await t.run(m, start + (m - from) * perMinute));
  return said;
}

test('a slowdown files one fix ticket once it lasts 15 minutes, and none before', async () => {
  const t = setup();
  await swap(t, 0, 12, 0, 300_000);
  assert.ok(t.slowed());
  assert.equal(t.linear.issues.length, 0, '10 minutes in, nothing is filed');
  const said = await swap(t, 13, 19, 13 * 300_000, 300_000);
  assert.equal(t.linear.issues.length, 1);
  assert.match(said[4]!, /; filed ALE-900$/, 'at minute 17, 15 minutes after the slowdown began at minute 2');
  const [issue] = t.linear.issues as [
    { id: string; title: string; description: string; input: Record<string, unknown> },
  ];
  assert.equal(issue.title, `${host} slowdown: 2026-12-17`);
  assert.deepEqual(
    { ...issue.input, description: undefined, title: undefined },
    {
      teamId: 'team',
      stateId: 'todo',
      delegateId: 'runner-id',
      labelIds: ['pstack-pi-id'],
      description: undefined,
      title: undefined,
    },
    'Todo, delegated, labelled pstack-pi, assigned to no one',
  );
  assert.match(
    issue.description,
    /^swap-ins ran 300,000 pages a minute over the last 3 minutes, over the 150,000 limit, since 4:42 PM EST\. It has lasted 15 minutes, and it is slowdown 1 of 2026-12-17\./,
  );
  assert.match(
    issue.description,
    /- ALE-7: 3,900 MB \(node 3,100 MB, Google Chrome Fo 800 MB\)/,
    'it carries the snapshot',
  );
  assert.match(issue.description, /## Heavy slot/);
  assert.equal(t.linear.comments.length, 0);
});

test('a second slowdown the same day files the ticket, a third comments on it, and a new day files a new one', async () => {
  const t = setup();
  const episode = async (m: number, total: number) => {
    await swap(t, m, m + 2, total, 900_000);
    assert.ok(t.slowed());
    await t.run(m + 5, total + 1_800_000);
    await t.run(m + 6, total + 1_800_000);
    assert.equal(t.slowed(), null);
    return total + 1_800_000;
  };
  let total = await episode(0, 0);
  assert.equal(t.linear.issues.length, 0, 'one short slowdown files nothing');
  total = await episode(10, total);
  assert.deepEqual(
    t.linear.issues.map((i) => i.title),
    [`${host} slowdown: 2026-12-17`],
  );
  assert.match(t.linear.issues[0]!.description, /it is slowdown 2 of 2026-12-17/);
  total = await episode(20, total);
  assert.equal(t.linear.issues.length, 1);
  assert.deepEqual(
    t.linear.comments.map((c) => c.issueId),
    ['ALE-900'],
  );
  assert.match(t.linear.comments[0]!.body, /it is slowdown 3 of 2026-12-17\.\n\n# Slowdown at/);
  // 10 hours on, past midnight: the day's count starts again, so the first short slowdown files nothing.
  total = await episode(600, total);
  assert.equal(t.linear.issues.length, 1);
  await swap(t, 610, 627, total, 900_000);
  assert.deepEqual(
    t.linear.issues.map((i) => i.title),
    [`${host} slowdown: 2026-12-17`, `${host} slowdown: 2026-12-18`],
  );
});

test('a fix ticket Linear refuses is filed by the next run', async () => {
  const t = setup();
  t.linear.down = true;
  const said = await swap(t, 0, 17, 0, 300_000);
  assert.match(said.at(-1)!, /; could not file the fix ticket: Linear 500/);
  t.linear.down = false;
  assert.match(await t.run(18, 18 * 300_000), /; filed ALE-900$/);
  assert.match(await t.run(19, 19 * 300_000), /^over: /, 'and only once');
});
