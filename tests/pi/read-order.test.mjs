import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { parseJson } from '../../scripts/json.mjs';
import { runPiSmoke } from './harness/runner.mjs';

/** @param {import('./harness/provider.mjs').WireRequest} request @param {string} id */
function toolResult(request, id) {
  assert.ok(Array.isArray(request.messages));
  const result = request.messages.find((message) => message.role === 'tool' && message.tool_call_id === id);
  assert.ok(result, `Missing tool result ${id}`);
  return typeof result.content === 'string' ? result.content : JSON.stringify(result.content);
}

/** @param {string} profile @param {Record<string, unknown>} added */
async function addSettings(profile, added) {
  const path = join(profile, 'settings.json');
  await writeFile(path, JSON.stringify({ ...parseJson(await readFile(path, 'utf8')), ...added }));
}

test('packed real Pi reads a file as the bash call before it in the same message left it', async () => {
  const expected = 'Read order finished.';
  await runPiSmoke({
    expectedText: expected,
    expectedRequests: 3,
    prompt: 'Write the files, then read them.',
    fixture: {
      script: [
        {
          reply: {
            kind: 'tools',
            calls: [{ id: 'seed', name: 'bash', arguments: { command: 'printf old > over.txt' } }],
          },
        },
        {
          reply: {
            kind: 'tools',
            calls: [
              { id: 'before', name: 'read', arguments: { path: 'over.txt' } },
              {
                id: 'write',
                name: 'bash',
                arguments: { command: 'sleep 1; printf new > over.txt; printf new > fresh.txt' },
              },
              { id: 'over', name: 'read', arguments: { path: 'over.txt' } },
              { id: 'fresh', name: 'read', arguments: { path: 'fresh.txt' } },
            ],
          },
        },
        {
          reply: { kind: 'text', text: expected },
          check: (request) => {
            assert.equal(toolResult(request, 'before'), 'old', 'a read before the bash call does not wait for it');
            assert.equal(toolResult(request, 'over'), 'new', 'a read after the bash call sees the overwritten file');
            assert.equal(toolResult(request, 'fresh'), 'new', 'a read after the bash call sees the new file');
          },
        },
      ],
    },
  });
});

test('packed real Pi reads a whole file when offset and limit arrive as the string "null"', async () => {
  const expected = 'Null read finished.';
  await runPiSmoke({
    expectedText: expected,
    expectedRequests: 3,
    prompt: 'Write the file, then read it.',
    fixture: {
      script: [
        {
          reply: {
            kind: 'tools',
            calls: [{ id: 'seed', name: 'bash', arguments: { command: "printf 'one\\ntwo\\nthree' > lines.txt" } }],
          },
        },
        {
          reply: {
            kind: 'tools',
            calls: [
              { id: 'whole', name: 'read', arguments: { path: 'lines.txt', offset: 'null', limit: 'null' } },
              { id: 'one', name: 'read', arguments: { path: 'lines.txt', offset: 2, limit: 1 } },
            ],
          },
        },
        {
          reply: { kind: 'text', text: expected },
          check: (request) => {
            assert.equal(
              toolResult(request, 'whole'),
              'one\ntwo\nthree',
              'a "null" offset and limit read the whole file',
            );
            assert.equal(
              toolResult(request, 'one').split('\n\n')[0],
              'two',
              'a numeric offset and limit read one line',
            );
          },
        },
      ],
    },
  });
});

test('packed real Pi runs a bash call after the edit, write or commit before it in the same message ends', async () => {
  const expected = 'Bash order finished.';
  const seed = [
    'git init -q . && git config user.name Test && git config user.email test@example.com',
    'git commit -q --allow-empty -m old',
    "{ echo old; yes 'a line that makes the edit slow' | head -n 400000; } > slow.txt",
    'mkfifo pipe',
    '(sleep 1; touch reader-came; cat pipe) > /dev/null 2>&1 &',
  ].join('\n');
  await runPiSmoke({
    expectedText: expected,
    expectedRequests: 5,
    prompt: 'Change the checkout, then look at it.',
    fixture: {
      script: [
        {
          reply: {
            kind: 'tools',
            calls: [{ id: 'seed', name: 'bash', arguments: { command: seed } }],
          },
        },
        {
          reply: {
            kind: 'tools',
            calls: [
              { id: 'write', name: 'write', arguments: { path: 'pipe', content: 'held until the reader comes' } },
              { id: 'after-write', name: 'bash', arguments: { command: 'ls reader-came' } },
            ],
          },
        },
        {
          reply: {
            kind: 'tools',
            calls: [
              {
                id: 'edit',
                name: 'edit',
                arguments: { path: 'slow.txt', edits: [{ oldText: 'old', newText: 'new' }] },
              },
              { id: 'after-edit', name: 'bash', arguments: { command: 'head -n 1 slow.txt' } },
            ],
          },
        },
        {
          reply: {
            kind: 'tools',
            calls: [
              { id: 'commit', name: 'bash', arguments: { command: 'sleep 1 && git commit -q --allow-empty -m new' } },
              { id: 'after-commit', name: 'bash', arguments: { command: 'git log -1 --format=%s' } },
            ],
          },
        },
        {
          reply: { kind: 'text', text: expected },
          check: (request) => {
            assert.deepEqual(
              ['after-write', 'after-edit', 'after-commit'].map((id) => toolResult(request, id).trim()),
              ['reader-came', 'new', 'new'],
              'bash runs once the write ended, sees the edited file, and sees the new commit',
            );
          },
        },
      ],
    },
  });
});

test('packed real Pi does not run a bash call when the checkout change before it in the same message failed', async () => {
  const expected = 'Failed step finished.';
  await runPiSmoke({
    expectedText: expected,
    expectedRequests: 5,
    prompt: 'Change the checkout, then act on it.',
    fixture: {
      script: [
        {
          reply: { kind: 'tools', calls: [{ id: 'seed', name: 'bash', arguments: { command: 'git init -q .' } }] },
        },
        {
          reply: {
            kind: 'tools',
            calls: [
              { id: 'commit', name: 'bash', arguments: { command: 'sleep 1; git commit -m nothing-staged' } },
              { id: 'after-commit', name: 'bash', arguments: { command: 'touch after-commit' } },
            ],
          },
        },
        {
          reply: {
            kind: 'tools',
            calls: [
              { id: 'refused', name: 'bash', arguments: { command: 'grep -r x .; git push origin refused-branch' } },
              { id: 'after-refused', name: 'bash', arguments: { command: 'touch after-refused' } },
            ],
          },
        },
        {
          reply: {
            kind: 'tools',
            calls: [
              { id: 'false', name: 'bash', arguments: { command: 'false' } },
              { id: 'fetch', name: 'bash', arguments: { command: 'git fetch -q nowhere' } },
              { id: 'after-fetch', name: 'bash', arguments: { command: 'sleep 1; ls after-*; echo listed' } },
            ],
          },
        },
        {
          reply: { kind: 'text', text: expected },
          check: (request) => {
            assert.match(toolResult(request, 'refused'), /Blocked/u, 'the guard refuses the push');
            assert.match(toolResult(request, 'after-commit'), /git commit -m nothing-staged/u);
            assert.match(toolResult(request, 'after-refused'), /git push origin refused-branch/u);
            assert.match(toolResult(request, 'fetch'), /exited with code/u, 'the fetch fails');
            const listed = toolResult(request, 'after-fetch');
            assert.match(listed, /listed/u, 'a failed call that changes no checkout, or only fetches, stops nothing');
            assert.doesNotMatch(listed, /^after-/mu, 'neither held call wrote its file');
          },
        },
      ],
    },
  });
});

test('packed real Pi merges the commit that the git fetch before it in the same message brought', async () => {
  const expected = 'Fetch finished.';
  const seed = [
    'export GIT_AUTHOR_NAME=T GIT_AUTHOR_EMAIL=t@example.com GIT_COMMITTER_NAME=T GIT_COMMITTER_EMAIL=t@example.com',
    'git init -q -b main origin && git -C origin commit -q --allow-empty -m old',
    'git clone -q origin clone',
    'git -C origin commit -q --allow-empty -m new',
  ].join('\n');
  await runPiSmoke({
    expectedText: expected,
    expectedRequests: 3,
    prompt: 'Fetch, then merge.',
    fixture: {
      script: [
        { reply: { kind: 'tools', calls: [{ id: 'seed', name: 'bash', arguments: { command: seed } }] } },
        {
          reply: {
            kind: 'tools',
            calls: [
              { id: 'fetch', name: 'bash', arguments: { command: 'cd clone && sleep 1 && git fetch -q' } },
              {
                id: 'merge',
                name: 'bash',
                arguments: { command: 'cd clone && git merge -q origin/main && git log -1 --format=%s' },
              },
            ],
          },
        },
        {
          reply: { kind: 'text', text: expected },
          check: (request) => assert.equal(toolResult(request, 'merge').trim().split('\n').at(-1), 'new'),
        },
      ],
    },
  });
});

test('packed real Pi still runs bash calls that change nothing side by side', async () => {
  const expected = 'Side by side finished.';
  /** @param {string} own @param {string} other */
  const meet = (own, other) =>
    `touch ${own}; for i in $(seq 50); do [ -e ${other} ] && echo met && exit; sleep 0.1; done; echo alone`;
  await runPiSmoke({
    expectedText: expected,
    expectedRequests: 2,
    prompt: 'Run both.',
    fixture: {
      script: [
        {
          reply: {
            kind: 'tools',
            calls: [
              { id: 'one', name: 'bash', arguments: { command: meet('one', 'two') } },
              { id: 'two', name: 'bash', arguments: { command: meet('two', 'one') } },
            ],
          },
        },
        {
          reply: { kind: 'text', text: expected },
          check: (request) => {
            assert.equal(toolResult(request, 'one').trim(), 'met', 'the first call sees the second one running');
            assert.equal(toolResult(request, 'two').trim(), 'met');
          },
        },
      ],
    },
  });
});

test('packed real Pi runs bash with the shell and command prefix from settings', async () => {
  const expected = 'Settings finished.';
  await runPiSmoke({
    expectedText: expected,
    expectedRequests: 2,
    prompt: 'Print both.',
    setup: async ({ home, profile }) => {
      await writeFile(join(home, 'shell'), '#!/bin/sh\nFROM_SHELL=shell exec bash "$@"\n', { mode: 0o755 });
      await addSettings(profile, { shellPath: '~/shell', shellCommandPrefix: 'FROM_PREFIX=prefix' });
    },
    fixture: {
      script: [
        {
          reply: {
            kind: 'tool',
            id: 'both',
            name: 'bash',
            arguments: { command: 'echo "$FROM_SHELL $FROM_PREFIX"' },
          },
        },
        {
          reply: { kind: 'text', text: expected },
          check: (request) => assert.equal(toolResult(request, 'both').trim(), 'shell prefix'),
        },
      ],
    },
  });
});

test('packed real Pi offers no bash when the defaultTools setting leaves it out', async () => {
  const expected = 'No bash.';
  await runPiSmoke({
    expectedText: expected,
    setup: ({ profile }) => addSettings(profile, { defaultTools: ['read'] }),
    fixture: {
      script: [
        {
          reply: { kind: 'text', text: expected },
          check: (request) => {
            const tools = JSON.stringify(request.tools);
            assert.match(tools, /"name":"read"/u);
            assert.doesNotMatch(tools, /"name":"bash"/u);
          },
        },
      ],
    },
  });
});
