import assert from 'node:assert/strict';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { parseJson } from '../../scripts/json.mjs';
import { runPiSmoke } from './runner.mjs';

// Fake values, built in pieces so secret scanners do not flag this file.
const fake = {
  access: 'ya29.Fak3NestedAccessTokenValue',
  aws: ['AK', 'IA', 'Z7FAKEKEYID00042'].join(''),
  pemBody: 'MIIEvQIBADANBgkqhkiG9w0BFAKEPEMBODYfakefakefake',
  password: 'hunter2-fake',
  dollar: '$fake_literal_secret',
  quoteTail: 'fake-secret-tail',
};
const ordinary = {
  sha: '680e276f3a9c1b2d4e5f60718293a4b5c6d7e8f9',
  uuid: '3f2504e0-4f89-11d3-9a0c-0305e82c3301',
  sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
};
const file = [
  JSON.stringify({ accounts: { personal: { oauth: { access_token: fake.access, token_type: 'Bearer' } } } }, null, 2),
  `aws_access_key_id = ${fake.aws}`,
  `-----BEGIN ${'PRIVATE'} KEY-----`,
  fake.pemBody,
  `-----END ${'PRIVATE'} KEY-----`,
  JSON.stringify({ login: { user: 'test', password: fake.password } }),
  `PASSWORD=${fake.dollar}`,
  JSON.stringify({ message: JSON.stringify({ password: `fake-start"${fake.quoteTail}` }) }),
  `commit ${ordinary.sha}`,
  `request ${ordinary.uuid}`,
  `${ordinary.sha256}  empty.txt`,
].join('\n');

/** @param {import('./provider.mjs').WireRequest} request @param {string} id */
function toolText(request, id) {
  assert.ok(Array.isArray(request.messages));
  const result = request.messages.find((message) => message.role === 'tool' && message.tool_call_id === id);
  assert.ok(result, `the model gets the ${id} result`);
  return typeof result.content === 'string' ? result.content : JSON.stringify(result.content);
}

/** @param {string} text @param {string} what */
function assertMasked(text, what) {
  for (const value of Object.values(fake)) assert.ok(!text.includes(value), `${what} holds no ${value}`);
  for (const value of Object.values(ordinary)) assert.ok(text.includes(value), `${what} keeps ${value}`);
  assert.match(text, /pstack-pi masked 6 credential-shaped values/u, `${what} says what it masked`);
}

// The script prints what a nested bash call returned, and whether that call saw masked output.
const code = `const out = await tools.bash({ command: "cat creds.txt" });
text(out);
text("nested call saw raw output: " + !JSON.stringify(out).includes("[masked]"));`;

test('packed real Pi masks credentials in bash and codemode results, for the model and the session log', async () => {
  const expected = 'Masked.';
  await runPiSmoke({
    expectedText: expected,
    expectedRequests: 3,
    prompt: 'Show me creds.txt.',
    setup: async (paths) => {
      await writeFile(join(paths.cwd, 'creds.txt'), file);
      const settingsPath = join(paths.profile, 'settings.json');
      /** @type {object} */
      const settings = parseJson(await readFile(settingsPath, 'utf8'));
      await writeFile(settingsPath, JSON.stringify({ ...settings, defaultTools: ['+codemode'] }));
    },
    fixture: {
      script: [
        { reply: { kind: 'tool', id: 'shell', name: 'bash', arguments: { command: 'cat creds.txt' } } },
        {
          reply: { kind: 'tool', id: 'script', name: 'codemode', arguments: { code } },
          check: (request) => assertMasked(toolText(request, 'shell'), 'the bash result'),
        },
        {
          reply: { kind: 'text', text: expected },
          check: (request) => {
            const text = toolText(request, 'script');
            assertMasked(text, 'the codemode result');
            assert.match(text, /nested call saw raw output: true/u);
          },
        },
      ],
    },
    verify: async (run) => {
      const names = await readdir(run.paths.sessions, { recursive: true });
      const logs = names.filter((name) => name.endsWith('.jsonl'));
      assert.equal(logs.length, 1);
      const log = await readFile(join(run.paths.sessions, /** @type {string} */ (logs[0])), 'utf8');
      for (const value of Object.values(fake)) assert.ok(!log.includes(value), `the session log holds no ${value}`);
      assert.ok(log.includes(ordinary.sha256), 'the session log keeps the tool results');
    },
  });
});
