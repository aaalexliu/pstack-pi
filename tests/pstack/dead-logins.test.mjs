import assert from 'node:assert/strict';
import test from 'node:test';
import pstack from '../../extensions/pstack/index.ts';

const xaiRefreshError = new Error('OAuth refresh failed for xai', {
  cause: new Error('xAI OAuth token refresh failed (HTTP 400): invalid_grant: Invalid or unknown refresh token'),
});

/**
 * Pi's model registry with logins: `stored` logins sit in auth.json, `dead` ones throw on resolve, the rest come from the environment.
 * @param {{ stored: string[], dead?: Record<string, Error> }} logins
 */
function registry({ stored, dead = {} }) {
  return {
    getAll: () => ['anthropic', 'openai', 'xai', 'google'].flatMap((provider) => [{ provider, id: `${provider}-a` }, { provider, id: `${provider}-b` }]),
    getProviderAuthStatus: (/** @type {string} */ provider) => stored.includes(provider) ? { configured: true, source: 'stored' } : { configured: false },
    getProviderAuth: async (/** @type {string} */ provider) => {
      if (dead[provider]) throw dead[provider];
      return { auth: { apiKey: 'key' } };
    },
  };
}

/** Starts a session with the pstack extension and sends one prompt; returns what the user saw and the prompt sections. */
async function startAndPrompt(/** @type {any} */ modelRegistry, hasUI = true) {
  /** @type {Record<string, ((event: any, ctx: any) => any)[]>} */
  const handlers = {};
  const pi = new Proxy({}, {
    get: (_target, name) => name === 'on'
      ? (/** @type {string} */ event, /** @type {any} */ fn) => { (handlers[event] ??= []).push(fn); }
      : () => ({}),
  });
  pstack(/** @type {any} */ (pi));
  /** @type {{ text: string, level: string }[]} */
  const notes = [];
  const ctx = {
    hasUI,
    modelRegistry,
    ui: { notify: (/** @type {string} */ text, /** @type {string} */ level) => notes.push({ text, level }) },
    sessionManager: { getBranch: () => [] },
  };
  for (const handler of handlers.session_start ?? []) await handler({ type: 'session_start' }, ctx);
  /** @type {Record<string, string>} */
  const sections = {};
  const event = { type: 'before_agent_start', systemPromptOptions: { sections, toolGuidelines: {} } };
  for (const handler of handlers.before_agent_start ?? []) await handler(event, ctx);
  return { notes, sections };
}

const deadSection = (/** @type {Record<string, string>} */ sections) => Object.values(sections).filter((text) => text.includes('login is dead'));

test('a dead stored login warns the user and the agent, naming the provider, its error and the login command', async () => {
  const { notes, sections } = await startAndPrompt(registry({ stored: ['anthropic', 'xai'], dead: { xai: xaiRefreshError } }));

  assert.equal(notes.length, 1);
  assert.equal(notes[0].level, 'warning');
  assert.match(notes[0].text, /xai login is dead: OAuth refresh failed for xai: .*invalid_grant/);
  assert.match(notes[0].text, /`pi auth login xai`/);
  assert.doesNotMatch(notes[0].text, /anthropic/);

  const [line, ...rest] = deadSection(sections);
  assert.deepEqual(rest, []);
  assert.match(line, /xai login is dead \(OAuth refresh failed for xai: .*invalid_grant/);
  assert.match(line, /`pi auth login xai`/);
});

test('good logins, and a failing login that is not stored, say nothing', async () => {
  const { notes, sections } = await startAndPrompt(registry({ stored: ['anthropic', 'xai'], dead: { google: new Error('No API key') } }));
  assert.deepEqual(notes, []);
  assert.deepEqual(deadSection(sections), []);
});

test('without a UI, as in `pi -p` and subagents, only the agent hears of a dead login', async () => {
  const { notes, sections } = await startAndPrompt(registry({ stored: ['xai'], dead: { xai: xaiRefreshError } }), false);
  assert.deepEqual(notes, []);
  assert.equal(deadSection(sections).length, 1);
});
