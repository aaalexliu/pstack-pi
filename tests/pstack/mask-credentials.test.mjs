import assert from 'node:assert/strict';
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

const listKeys = {
  first: '9f3a7c21bbbb4e5d9f3a7c21bbbb4e5d9f3a7c21bbbb4e5d9f3a7c21bbbb4e5d',
  second: '51d0e8a4cccc7b6f51d0e8a4cccc7b6f51d0e8a4cccc7b6f51d0e8a4cccc7b6f',
};
const { first, second } = listKeys;
const yamlList = `api-keys:\n  - "${first}"\n  - "${second}"\ndebug: false`;
/** @type {Record<string, { text: string, masks: number }>} */
const lists = {
  'an inline YAML list': { text: `api-keys: ["${first}", "${second}"]`, masks: 2 },
  'a JSON list': { text: JSON.stringify({ api_keys: [first, second] }), masks: 2 },
  'a JSON list with one item per line': { text: JSON.stringify({ api_keys: [first, second] }, null, 2), masks: 2 },
  'a TOML list': { text: `tokens = ["${first}"]`, masks: 1 },
  'a list under a singular name': { text: `password: ['${first}']`, masks: 1 },
  'a YAML list with one item per line': { text: yamlList, masks: 2 },
  'a YAML list with comments and a short item': {
    text: `api-keys: # hub\n  # Alex's: laptop\n  - '${first}' # old: one\n\n  - "short"\n  - "${second}"`,
    masks: 2,
  },
  'a YAML list with file names and line numbers from rg': {
    text: `c.yaml:4:api-keys:\nc.yaml-5-  - "${first}"\nc.yaml-6-  - "${second}"`,
    masks: 2,
  },
  'a YAML list with line numbers from cat -n': {
    text: `     4\tapi-keys:\n     5\t  - "${first}"\n     6\t  - "${second}"`,
    masks: 2,
  },
  'a JSON list inside a JSON string': {
    text: JSON.stringify({ message: JSON.stringify({ api_keys: [first, second] }) }),
    masks: 2,
  },
  'a YAML list inside a JSON string': { text: JSON.stringify({ output: yamlList }), masks: 2 },
  'a YAML value inside a JSON string': { text: JSON.stringify({ output: `api-key: "${first}"\nport: 1` }), masks: 1 },
  'several keys in one quoted value': { text: `API_KEYS="${first},${second}"`, masks: 1 },
  'a secret-key field': { text: `secret-key: "${first}"`, masks: 1 },
  'a SECRET_KEY variable': { text: `SECRET_KEY=${first}`, masks: 1 },
  'an unquoted value that starts with a bracket': { text: `PASSWORD=[${first}`, masks: 1 },
};

for (const [shape, { text, masks }] of Object.entries(lists))
  test(`${shape} is masked`, async () => {
    const result = textOf(await extension()('bash', text));
    for (const key of Object.values(listKeys)) assert.ok(!result.includes(key), `${key} is masked`);
    assert.equal(result.split('\n[pstack-pi masked')[0]?.split('[masked]').length, masks + 1);
  });

const readableLists = {
  'an inline YAML list': `api-keys: [\n  "${first}", # used by "staging relay workers"\n  # rotation [staging] {old}, Alex's\n  "${second}"\n]`,
  'an inline JavaScript list': `const tokens = [\n  '${first}', // used by "staging relay workers" [old]\n  '${second}',\n];`,
  'a YAML list with one item per line': `api-keys: # see "the relay worker notes"\n  - "${first}" # used by "staging relay workers" [old]\n  - "${second}"`,
  'an inline list with an unquoted # value, before another setting': `api-keys: ["${first}", FakeKey#Rotation2, "${second}", FakeKey#Rotation3]\nauth-dir: "~/.cli-proxy-api/auth"`,
  'an inline list with an unquoted URL, before another list': `tokens: [https://example.com/a, "${first}"]\n- "https://example.com/an-ordinary-link"`,
  'an inline list whose end was cut off, before another setting': `api-keys: ["${first}", "${second}",\nauth-dir: "~/.cli-proxy-api/auth"`,
  'an inline TOML list whose end was cut off, before another setting': `tokens = ["${first}",\nauth_dir = "~/.cli-proxy-api/auth"`,
  'an inline list with line numbers from grep -n': `4:api-keys: [\n5:  "${first}",\n6:  "${second}"\n7:]\n8:auth-dir: "~/.cli-proxy-api/auth"`,
  'a YAML list before a key that ends in a digit': `api-keys:\n  - "${first}"\nmodels-v2:\n  - "an ordinary long string"`,
  'a YAML list with an unquoted item': `api-keys:\n  - "${first}"\n  - FakeKey#Rotation2\n  - "${second}"\nauth-dir: "~/.cli-proxy-api/auth"`,
};
for (const [shape, list] of Object.entries(readableLists))
  test(`${shape} loses only its quoted keys, raw and inside JSON strings`, async () => {
    const readable = list.replace(first, '[masked]').replace(second, '[masked]');
    const asJson = (/** @type {string} */ output) => JSON.stringify({ output });
    for (const print of [String, asJson, (/** @type {string} */ output) => asJson(asJson(output))]) {
      const result = textOf(await extension()('bash', print(list)));
      assert.equal(result.split('\n[pstack-pi masked')[0], print(readable));
    }
  });

test('what follows a masked list prints unchanged', async () => {
  const nextKey = `debug: false\nnames:\n  - "an ordinary long string"`;
  const nextDocument = `---\n- "https://example.com/an-ordinary-link"`;
  for (const after of [nextKey, nextDocument])
    for (const list of [`api-keys:\n  - "${first}"`, `api-keys: ["${first}"]`]) {
      const result = textOf(await extension()('bash', `${list}\n${after}`));
      assert.ok(!result.includes(first));
      assert.ok(result.includes(after));
    }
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
    'tokens: ["a", "b"]',
    'export MAX_TOKENS=4096 && curl -d \'{"max_tokens": "4096"}\'',
    'src/lexer.ts:3:  tokens: string[] = [];',
    'const SECRET_KEYS = ["ANTHROPIC_API_KEY", "FILES_R2_SECRET_ACCESS_KEY"];',
    'const tokens = []; const label = "an ordinary long string";',
    'api-keys:\n  - "short"\nnames:\n  - "an ordinary long string"',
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
