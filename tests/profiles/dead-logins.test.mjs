import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { profileVariable } from '../../extensions/profiles/config.ts';
import profiles from '../../extensions/profiles/index.ts';
import pstack from '../../extensions/pstack/index.ts';

/** @typedef {{ type: string, key?: string }} Credential */
/** @typedef {(event: object, ctx: object) => unknown} Hook */

/** @type {Record<string, typeof pstack>} */
const extensions = { 'extensions/pstack/index.ts': pstack, 'extensions/profiles/index.ts': profiles };

const expiredLogin = { type: 'oauth' };
const profileKey = { type: 'api_key', key: 'hub' };

class Store {
  static create() {
    return new Store(profileKey);
  }
  /** @param {Credential} credential */
  constructor(credential) {
    this.credential = credential;
  }
  /** @type {(id: string) => Promise<Credential>} */
  read = () => Promise.resolve(this.credential);
  list() {
    return Promise.resolve([{ providerId: 'anthropic', type: this.credential.type }]);
  }
  /** @param {string} _id @param {(current: Credential) => Promise<Credential | undefined>} fn */
  async modify(_id, fn) {
    return (await fn(this.credential)) ?? this.credential;
  }
  delete() {
    return Promise.resolve();
  }
}

/** @param {{ store: Store }} credentials */
async function resolveAsPiDoes(credentials) {
  const stored = await credentials.store.read('anthropic');
  if (stored.type === 'api_key') return { auth: { apiKey: stored.key } };
  const refreshed = await credentials.store.modify('anthropic', (current) =>
    current.type === 'oauth'
      ? Promise.reject(new Error('OAuth refresh failed for anthropic'))
      : Promise.resolve(undefined),
  );
  return refreshed.type === 'oauth' ? { auth: {} } : undefined;
}

/** @param {string} cwd */
async function warningsAtStart(cwd) {
  /** @type {Hook[]} */
  const starts = [];
  const pi = new Proxy(
    {},
    {
      get: (_target, name) =>
        name === 'on'
          ? (/** @type {string} */ event, /** @type {Hook} */ fn) => {
              if (event === 'session_start') starts.push(fn);
            }
          : () => ({}),
    },
  );
  /** @type {unknown} */
  const manifest = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'));
  const shipped = /** @type {{ pi: { extensions: string[] } }} */ (manifest).pi.extensions.flatMap(
    (path) => extensions[path] ?? [],
  );
  assert.equal(shipped.length, 2);
  for (const extension of shipped) extension(/** @type {any} */ (pi));
  const credentials = { store: new Store(expiredLogin) };
  /** @type {string[]} */
  const warnings = [];
  const ctx = {
    cwd,
    hasUI: true,
    ui: { notify: (/** @type {string} */ text) => warnings.push(text), setStatus: () => {} },
    sessionManager: { getBranch: () => [] },
    modelRegistry: {
      runtime: { credentials },
      refresh: () => Promise.resolve(),
      getAll: () => [{ provider: 'anthropic', id: 'claude' }],
      getProviderAuthStatus: () => ({ configured: true, source: 'stored' }),
      getProviderAuth: () => resolveAsPiDoes(credentials),
    },
  };
  for (const start of starts) await start({ type: 'session_start' }, ctx);
  await nextTurn();
  return warnings;
}

test('a profile with its own login gets no dead-login warning about the expired default login it replaces, because profiles load before the login check', async (t) => {
  const agentDir = await mkdtemp(join(tmpdir(), 'pstack-profiles-dead-login-'));
  t.after(() => rm(agentDir, { recursive: true, force: true }));
  const inside = join(agentDir, 'inside');
  const outside = join(agentDir, 'outside');
  const profileDir = join(agentDir, 'pstack-pi/profiles/hub');
  for (const dir of [inside, outside, profileDir]) await mkdir(dir, { recursive: true });
  await writeFile(join(profileDir, 'auth.json'), '{}');
  await writeFile(
    join(agentDir, 'pstack-pi/profiles.json'),
    JSON.stringify({ profiles: { hub: { dirs: [inside], providers: ['anthropic'] } } }),
  );
  process.env.PI_CODING_AGENT_DIR = agentDir;
  delete process.env[profileVariable];

  assert.deepEqual(await warningsAtStart(inside), []);
  assert.match((await warningsAtStart(outside)).join('\n'), /anthropic login is dead: OAuth refresh failed/u);
});
