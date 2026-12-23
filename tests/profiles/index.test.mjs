import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { profileVariable } from '../../extensions/profiles/config.ts';
import profiles, { baseStore, profileFile, routeCredentials } from '../../extensions/profiles/index.ts';

/** @typedef {import('../../extensions/profiles/index.ts').CredentialStore} CredentialStore */
/** @typedef {(event?: object, ctx?: object) => unknown} Hook */
/** @typedef {Parameters<CredentialStore['modify']>[1]} Modify */
/** @typedef {NonNullable<Awaited<ReturnType<Modify>>>} Credential */

class MemoryStore {
  /** @type {string[]} */
  static created = [];
  /** @param {string} path */
  static create(path) {
    MemoryStore.created.push(path);
    return (MemoryStore.byPath[path] ??= new MemoryStore());
  }
  /** @type {Record<string, MemoryStore>} */
  static byPath = {};
  /** @param {Record<string, Credential>} data */
  constructor(data = {}) {
    this.data = { ...data };
  }
  /** @param {string} id */
  read(id) {
    return Promise.resolve(this.data[id]);
  }
  list() {
    return Promise.resolve(
      Object.entries(this.data).map(([providerId, credential]) => ({ providerId, type: credential.type })),
    );
  }
  /** @param {string} id @param {Modify} fn */
  async modify(id, fn) {
    const next = await fn(this.data[id]);
    if (next === undefined) return this.data[id];
    this.data[id] = next;
    return next;
  }
  /** @param {string} id */
  delete(id) {
    delete this.data[id];
    return Promise.resolve();
  }
}

const personal = { type: 'oauth', access: 'personal', refresh: 'r1', expires: 1 };
const clientA = { type: 'oauth', access: 'client-a', refresh: 'r2', expires: 1 };
const owned = new Set(['anthropic']);

/** @param {MemoryStore | undefined} existing */
function file(existing) {
  let store = existing;
  return { existing: () => store, open: () => (store ??= new MemoryStore()), get: () => store };
}

/**
 * Pi's OAuth refresh: only an existing OAuth entry is refreshed; anything else declines.
 * @type {Modify}
 */
const refresh = (current) =>
  Promise.resolve(current?.type === 'oauth' ? { ...current, access: `${String(current.access)}+` } : undefined);

test('owned providers read the profile file, others and missing logins read the default file', async () => {
  const base = new MemoryStore({ anthropic: personal, xai: { type: 'oauth', access: 'grok' } });
  const routed = routeCredentials(
    base,
    file(new MemoryStore({ anthropic: clientA, xai: { type: 'oauth', access: 'ignored' } })),
    owned,
  );
  assert.equal((await routed.read('anthropic'))?.access, 'client-a');
  assert.equal((await routed.read('xai'))?.access, 'grok');
  const borrowed = routeCredentials(base, file(undefined), owned);
  assert.equal((await borrowed.read('anthropic'))?.access, 'personal');
  assert.deepEqual((await routed.list()).map((entry) => entry.providerId).sort(), ['anthropic', 'xai']);
});

test('a login inside the profile lands in the profile file and leaves the default login alone', async () => {
  const base = new MemoryStore({ anthropic: personal });
  const profile = file(undefined);
  const routed = routeCredentials(base, profile, owned);
  await routed.modify('anthropic', () => Promise.resolve(clientA));
  assert.equal(profile.get()?.data.anthropic, clientA);
  assert.equal(base.data.anthropic, personal);
});

test('refreshes go back to the file the credential came from', async () => {
  const base = new MemoryStore({ anthropic: personal });
  const empty = file(undefined);
  await routeCredentials(base, empty, owned).modify('anthropic', refresh);
  assert.equal(/** @type {Credential} */ (base.data.anthropic).access, 'personal+');
  assert.equal(empty.get()?.data.anthropic, undefined);

  const own = new MemoryStore({ anthropic: clientA });
  await routeCredentials(base, file(own), owned).modify('anthropic', refresh);
  assert.equal(/** @type {Credential} */ (own.data.anthropic).access, 'client-a+');
  assert.equal(/** @type {Credential} */ (base.data.anthropic).access, 'personal+');
});

test('logout inside the profile removes only the profile login', async () => {
  const base = new MemoryStore({ anthropic: personal });
  const own = new MemoryStore({ anthropic: clientA });
  await routeCredentials(base, file(own), owned).delete('anthropic');
  assert.equal(own.data.anthropic, undefined);
  assert.equal(base.data.anthropic, personal);
});

test('reading never creates the profile file; logging in does', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pstack-profiles-file-'));
  MemoryStore.created = [];
  const missing = profileFile(join(dir, 'auth.json'), MemoryStore);
  assert.equal(missing.existing(), undefined);
  assert.deepEqual(MemoryStore.created, []);
  missing.open();
  assert.deepEqual(MemoryStore.created, [join(dir, 'auth.json')]);
  await writeFile(join(dir, 'present.json'), '{}');
  assert.ok(profileFile(join(dir, 'present.json'), MemoryStore).existing());
});

test('session_start swaps the store and base URLs inside the profile, exports it, and shutdown restores the originals', async () => {
  const agentDir = await mkdtemp(join(tmpdir(), 'pstack-profiles-agent-'));
  const work = join(agentDir, 'work');
  const repo = join(work, 'client-a/repo');
  await mkdir(repo, { recursive: true });
  await mkdir(join(agentDir, 'pstack-pi'));
  await writeFile(
    join(agentDir, 'pstack-pi/profiles.json'),
    JSON.stringify({
      profiles: {
        'client-a': {
          dirs: [join(work, 'client-a')],
          providers: ['anthropic'],
          baseUrls: { anthropic: 'https://hub.example:8317' },
        },
      },
    }),
  );
  process.env.PI_CODING_AGENT_DIR = agentDir;
  delete process.env[profileVariable];

  /** @type {Map<string, Hook>} */
  const handlers = new Map();
  /** @param {string} name @param {Parameters<Hook>} args */
  const emit = (name, ...args) => {
    const handler = handlers.get(name);
    assert.ok(handler, name);
    return handler(...args);
  };
  /** @type {string[]} */
  const providerCalls = [];
  profiles(
    /** @type {any} */ ({
      on: (/** @type {string} */ name, /** @type {Hook} */ handler) => handlers.set(name, handler),
      registerProvider: (/** @type {string} */ name, /** @type {{ baseUrl: string }} */ config) =>
        providerCalls.push(`register ${name} ${config.baseUrl}`),
      unregisterProvider: (/** @type {string} */ name) => providerCalls.push(`unregister ${name}`),
    }),
  );
  const original = new MemoryStore({ anthropic: personal });
  /** @type {{ store: CredentialStore }} */
  const credentials = { store: original };
  /** @type {object[]} */
  const refreshed = [];
  /** @type {Array<string | undefined>} */
  const statuses = [];
  /** @type {string[]} */
  const warnings = [];
  const ctx = (
    /** @type {string} */ cwd,
    model = { provider: 'anthropic', id: 'claude-opus-5-5', baseUrl: 'https://hub.example:8317' },
  ) => ({
    cwd,
    model,
    hasUI: true,
    ui: {
      notify: (/** @type {string} */ text) => warnings.push(text),
      setStatus: (/** @type {string} */ _key, /** @type {string | undefined} */ text) => statuses.push(text),
    },
    modelRegistry: {
      runtime: { credentials },
      refresh: (/** @type {object} */ options) => {
        refreshed.push(options);
        return Promise.resolve();
      },
    },
  });
  const start = (/** @type {string} */ cwd) => emit('session_start', {}, ctx(cwd));

  // No profile login yet: the base URL stays off and anthropic goes direct with the default login.
  await start(repo);
  assert.notEqual(credentials.store, original);
  assert.equal(baseStore(credentials.store), original);
  assert.equal(process.env[profileVariable], 'client-a');
  assert.deepEqual(refreshed, [{ allowNetwork: false, providers: ['anthropic'] }]);
  assert.deepEqual(providerCalls, []);
  assert.match(warnings.at(-1) ?? '', /no anthropic login/u);
  assert.equal(statuses.at(-1), 'anthropic default');
  assert.equal((await credentials.store.read('anthropic'))?.access, 'personal');
  assert.equal(existsSync(join(agentDir, 'pstack-pi/profiles/client-a/auth.json')), false);

  await credentials.store.modify('anthropic', () => Promise.resolve(clientA));
  assert.equal(original.data.anthropic, personal);
  // Pi's store writes the file on login; the in-memory stand-in does not.
  await mkdir(join(agentDir, 'pstack-pi/profiles/client-a'), { recursive: true });
  await writeFile(join(agentDir, 'pstack-pi/profiles/client-a/auth.json'), '{}');
  assert.deepEqual(
    providerCalls,
    ['register anthropic https://hub.example:8317'],
    'logging in turns the base URL on without a restart',
  );
  await emit('turn_start', {}, ctx(repo));
  assert.equal(statuses.at(-1), 'anthropic client-a');
  await emit('model_select', { model: { provider: 'openai', id: 'gpt-6-astra' } }, ctx(repo));
  assert.equal(statuses.at(-1), 'openai default');

  emit('session_shutdown');
  assert.equal(credentials.store, original);
  await start(work);
  assert.equal(credentials.store, original);
  assert.equal(process.env[profileVariable], 'default');
  assert.deepEqual(
    providerCalls,
    ['register anthropic https://hub.example:8317', 'unregister anthropic'],
    'shutdown drops the base URL and a session outside the profile registers none',
  );

  // With its own login at start, the profile sends anthropic to its base URL.
  await start(repo);
  assert.equal(providerCalls.at(-1), 'register anthropic https://hub.example:8317');
  assert.equal(statuses.at(-1), 'anthropic client-a');
  // Ctrl+P and /model can leave Pi on a model it built before session_start set the base URL.
  const calls = providerCalls.length;
  await emit(
    'turn_start',
    {},
    ctx(repo, { provider: 'anthropic', id: 'claude-fable-5', baseUrl: 'https://api.anthropic.com' }),
  );
  assert.deepEqual(
    providerCalls.slice(calls),
    ['register anthropic https://hub.example:8317'],
    'a model from the startup list gets the profile base URL before the request',
  );
  await emit('turn_start', {}, ctx(repo));
  assert.equal(providerCalls.length, calls + 1, 'a model that already has the base URL is left alone');
  await emit(
    'model_select',
    { model: { provider: 'anthropic', id: 'claude-fable-5', baseUrl: 'https://api.anthropic.com' } },
    ctx(repo),
  );
  assert.equal(providerCalls.length, calls + 2, 'a switch is repaired at once, before /compact can use it');
  assert.equal(providerCalls.at(-1), 'register anthropic https://hub.example:8317');
  await credentials.store.delete('anthropic');
  assert.equal(providerCalls.at(-1), 'unregister anthropic', 'logging out removes the base URL');
  assert.equal((await credentials.store.read('anthropic'))?.access, 'personal');
  assert.equal(original.data.anthropic, personal);

  await credentials.store.modify('anthropic', () => Promise.resolve(clientA));
  assert.equal(
    providerCalls.at(-1),
    'register anthropic https://hub.example:8317',
    'logging in turns the base URL on without a restart',
  );
  await rm(join(agentDir, 'pstack-pi/profiles/client-a/auth.json'));
  /** @type {MemoryStore} */ (MemoryStore.byPath[join(agentDir, 'pstack-pi/profiles/client-a/auth.json')]).data = {}; // Pi's file store rereads the file
  await emit('turn_start', {}, ctx(repo));
  assert.equal(
    providerCalls.at(-1),
    'unregister anthropic',
    'a profile file deleted outside Pi turns the base URL off before the next turn',
  );
  await writeFile(join(agentDir, 'pstack-pi/profiles.json'), '{"profiles": {}}');
  await start(repo);
  assert.equal(providerCalls.at(-1), 'unregister anthropic', 'emptying the config drops the base URL');
  assert.equal(credentials.store, original);
  assert.equal(process.env[profileVariable], 'default');
  assert.equal(statuses.at(-1), undefined);
});

test('every read, login and logout reports whether the profile has its own login', async () => {
  const base = new MemoryStore({ anthropic: personal });
  /** @type {string[]} */
  const pairs = [];
  const routed = routeCredentials(base, file(undefined), owned, (id, ownLogin) => pairs.push(`${id} ${ownLogin}`));
  assert.equal((await routed.read('anthropic'))?.access, 'personal');
  await routed.modify('anthropic', refresh);
  await routed.modify('anthropic', () => Promise.resolve(clientA));
  assert.equal((await routed.read('anthropic'))?.access, 'client-a');
  await routed.delete('anthropic');
  await routed.read('xai');
  assert.deepEqual(pairs, [
    'anthropic false',
    'anthropic false',
    'anthropic true',
    'anthropic true',
    'anthropic false',
  ]);
  assert.equal(
    /** @type {Credential} */ (base.data.anthropic).access,
    'personal+',
    'a declined profile refresh still refreshes the default login',
  );
});
