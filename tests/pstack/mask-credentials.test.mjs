import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { registerMaskCredentials } from '../../extensions/pstack/mask-credentials.ts';

/** @typedef {{ content: { text: string }[] }} Result */
/** @typedef {(event: object) => Promise<Result>} Handler */

function extension() {
  /** @type {Map<string, Handler>} */
  const handlers = new Map();
  registerMaskCredentials(
    /** @type {any} */ ({
      on(/** @type {string} */ name, /** @type {Handler} */ fn) {
        handlers.set(name, fn);
      },
    }),
  );
  const onResult = handlers.get('tool_result');
  assert.ok(onResult);
  /** @param {string} toolName @param {string} text @param {string} [parentToolCallId] */
  return (toolName, text, parentToolCallId) =>
    onResult({
      toolName,
      toolCallId: 'call',
      parentToolCallId,
      input: {},
      content: [{ type: 'text', text }],
      isError: false,
    });
}

/** @param {Result} result */
const textOf = (result) => result.content.map((item) => item.text).join('');

const fake = {
  github: ['gh', 'p_', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join(''),
  aws: ['AK', 'IA', 'Z7FAKEKEYID00042'].join(''),
  openai: ['sk', '-proj-', 'Fak3Op3nAiK3yV4lu3XyZ123'].join(''),
  slack: ['xo', 'xb-', '111-222-Fak3SlackT0k3n'].join(''),
  jwt: ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJmYWtlLXVzZXIifQ', 'Fak3S1gnatur3Valu3'].join('.'),
  pemBody: 'MIIEvQIBADANBgkqhkiG9w0BFAKEPEMBODYfakefakefake',
  nestedAccess: 'ya29.Fak3NestedAccessTokenValue',
  refresh: 'Fak3RefreshTokenValue77',
  password: 'hunter2-fake',
  envToken: 'Fak3EnvTokenValue99',
  escaped: 'Fak3EscapedSecretValue',
  bearer: 'Fak3BearerTokenValue0123456789',
  dollar: '$fake_literal_secret',
  quoteTail: 'fake-secret-tail',
};
const pem = (body = fake.pemBody) =>
  [`-----BEGIN ${'RSA PRIVATE'} KEY-----`, body, `-----END ${'RSA PRIVATE'} KEY-----`].join('\n');

const leaky = [
  JSON.stringify(
    {
      accounts: {
        personal: { oauth: { access_token: fake.nestedAccess, refresh_token: fake.refresh, token_type: 'Bearer' } },
      },
    },
    null,
    2,
  ),
  `aws_access_key_id = ${fake.aws}`,
  pem(),
  JSON.stringify({ login: { user: 'test', password: fake.password } }),
  `config.json:4:    "service_account": ${JSON.stringify(JSON.stringify({ private_key: pem('MIIEFAKEJSONESCAPED'), client_secret: fake.escaped }))}`,
  `export GH_TOKEN=${fake.envToken}`,
  `remote token ${fake.github} and key ${fake.openai}, slack ${fake.slack}`,
  `id_token: ${fake.jwt}`,
  `> Authorization: Bearer ${fake.bearer}`,
  `PASSWORD=${fake.dollar}`,
  JSON.stringify({ message: JSON.stringify({ password: `fake-start"${fake.quoteTail}`, user: 'test2' }) }),
].join('\n');

test('a bash result loses every credential-shaped value and says how many it masked', async () => {
  const result = await extension()('bash', leaky);
  const text = textOf(result);
  const values = [...Object.values(fake), 'MIIEFAKEJSONESCAPED'];
  for (const value of values) assert.ok(!text.includes(value), `${value} is masked`);
  assert.match(text, /"token_type": "Bearer"/u, 'a field that only names a token type stays');
  assert.match(text, /"user":"test"/u, 'fields not named like a secret stay');
  assert.match(text, /\\"user\\":\\"test2\\"/u, 'the field after a masked value inside a JSON string stays');
  assert.match(text, /BEGIN RSA PRIVATE KEY-----\[masked\]/u, 'the key block says what it was');
  assert.match(text, /\[pstack-pi masked 15 credential-shaped values in this output as \[masked\]\.\]$/u);
});

test('hashes, IDs and code that names secrets print unchanged', async () => {
  const ordinary = [
    'commit 680e276f3a9c1b2d4e5f60718293a4b5c6d7e8f9',
    'request 3f2504e0-4f89-11d3-9a0c-0305e82c3301',
    'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855  empty.txt',
    'sha512-z4PhNX7vuL3xVChQ1m2AB9Yg5AULVxXcg/SpIdNs6c5H0NE8XYXysP+DGNKHfuwvY7kxvUdBeoGlODJ6+SfaPg==',
    'src/auth.ts:12:  token: string;',
    'src/auth.ts:13:  const password = await prompt();',
    'usage: {"max_tokens": 4096, "input_tokens": 12}',
    'Set GH_TOKEN=$(gh auth token) first.',
    'Bearer tokens expire after an hour.',
    'docs: the password field is empty: "password": ""',
  ].join('\n');
  assert.equal(await extension()('bash', ordinary), undefined);
});

test('a codemode result is masked, but a call nested in the script gets raw output', async () => {
  const run = extension();
  const top = await run('codemode', `Output:\n{"access_token": "${fake.nestedAccess}"}`);
  assert.ok(!textOf(top).includes(fake.nestedAccess));
  assert.equal(await run('bash', `GH_TOKEN=${fake.envToken}`, 'script'), undefined);
});

test('other tools are left alone', async () => {
  assert.equal(await extension()('read', `GH_TOKEN=${fake.envToken}`), undefined);
});

const megabyte = 1024 * 1024;
const maskStandardInput = `
import { text } from 'node:stream/consumers';
import { registerMaskCredentials } from ${JSON.stringify(new URL('../../extensions/pstack/mask-credentials.ts', import.meta.url).href)};
let onResult;
registerMaskCredentials({ on: (_name, fn) => { onResult = fn; } });
const content = [{ type: 'text', text: await text(process.stdin) }];
const result = onResult({ toolName: 'bash', content }) ?? { content };
process.stdout.write(result.content.map((item) => item.text).join(''));
`;
const unbrokenRuns = { hex: '0123456789abcdef', backslashes: '\\', 'secret names': 'token', dashes: '-' };

for (const [kind, piece] of Object.entries(unbrokenRuns))
  test(`a 1 MB run of ${kind} with no break is masked in seconds, where a match that restarts at each character took minutes`, () => {
    const run = piece.repeat(megabyte / piece.length);
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', maskStandardInput], {
      input: `${run}\n{"password": "${fake.refresh}"}`,
      encoding: 'utf8',
      timeout: 30_000,
      maxBuffer: 4 * megabyte,
    });
    assert.equal(child.error, undefined);
    assert.equal(child.status, 0, child.stderr);
    assert.ok(
      child.stdout.startsWith(`${run}\n{"password": "[masked]"}`),
      'the run stays and the secret after it is masked',
    );
  });
