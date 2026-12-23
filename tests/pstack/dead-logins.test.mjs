import assert from 'node:assert/strict';
import test from 'node:test';
import pstack from '../../extensions/pstack/index.ts';

const xaiRefreshError = new Error('OAuth refresh failed for xai', {
  cause: new Error('xAI OAuth token refresh failed (HTTP 400): invalid_grant: Invalid or unknown refresh token'),
});

/**
 * Pi's model registry with logins: `stored` logins sit in auth.json, `dead` ones throw on resolve, `unresolved` ones resolve
 * to nothing, as a stored `!command` key that fails does, and `slowMs` delays a provider's answer. The rest come from the environment.
 * @param {{ stored: string[], dead?: Record<string, Error>, unresolved?: string[], slowMs?: Record<string, number> }} logins
 */
function registry({ stored, dead = {}, unresolved = [], slowMs = {} }) {
  return {
    getAll: () =>
      ['anthropic', 'openai', 'xai', 'google'].flatMap((provider) => [
        { provider, id: `${provider}-a` },
        { provider, id: `${provider}-b` },
      ]),
    getProviderAuthStatus: (/** @type {string} */ provider) =>
      stored.includes(provider) ? { configured: true, source: 'stored' } : { configured: false },
    getProviderAuth: async (/** @type {string} */ provider) => {
      if (slowMs[provider]) await new Promise((done) => setTimeout(done, slowMs[provider]));
      if (dead[provider]) throw dead[provider];
      if (unresolved.includes(provider)) return undefined;
      return { auth: { apiKey: 'key' } };
    },
  };
}

/** Starts a session with the pstack extension and sends `prompts` prompts; returns what the user saw and each prompt's sections. */
async function startAndPrompt(/** @type {object} */ modelRegistry, hasUI = true, prompts = 1) {
  /** @type {Record<string, ((event: object, ctx: object) => unknown)[]>} */
  const handlers = {};
  const pi = new Proxy(
    {},
    {
      get: (_target, name) =>
        name === 'on'
          ? (/** @type {string} */ event, /** @type {(event: object, ctx: object) => unknown} */ fn) => {
              (handlers[event] ??= []).push(fn);
            }
          : () => ({}),
    },
  );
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
  /** @type {Record<string, string>[]} */
  const promptSections = [];
  for (let prompt = 0; prompt < prompts; prompt++) {
    /** @type {Record<string, string>} */
    const sections = {};
    const event = { type: 'before_agent_start', systemPromptOptions: { sections, toolGuidelines: {} } };
    for (const handler of handlers.before_agent_start ?? []) await handler(event, ctx);
    promptSections.push(sections);
  }
  return { notes, sections: /** @type {Record<string, string>} */ (promptSections[0]), promptSections };
}

const deadSection = (/** @type {Record<string, string>} */ sections) =>
  Object.values(sections).filter((text) => text.includes('login is dead'));

test('a dead stored login warns the user and the agent, naming the provider, its error and the login command', async () => {
  const { notes, sections } = await startAndPrompt(
    registry({ stored: ['anthropic', 'xai'], dead: { xai: xaiRefreshError } }),
  );

  assert.equal(notes.length, 1);
  assert.equal(/** @type {{ text: string; level: string; }} */ (notes[0]).level, 'warning');
  assert.match(
    /** @type {{ text: string; level: string; }} */ (notes[0]).text,
    /xai login is dead: OAuth refresh failed for xai: .*invalid_grant/,
  );
  assert.match(/** @type {{ text: string; level: string; }} */ (notes[0]).text, /`pi auth login xai`/);
  assert.doesNotMatch(/** @type {{ text: string; level: string; }} */ (notes[0]).text, /anthropic/);

  const [line, ...rest] = /** @type {[string, ...string[]]} */ (deadSection(sections));
  assert.deepEqual(rest, []);
  assert.match(line, /xai login is dead \(OAuth refresh failed for xai: .*invalid_grant/);
  assert.match(line, /`pi auth login xai`/);
});

test('good logins, and a failing login that is not stored, say nothing', async () => {
  const { notes, sections } = await startAndPrompt(
    registry({ stored: ['anthropic', 'xai'], dead: { google: new Error('No API key') } }),
  );
  assert.deepEqual(notes, []);
  assert.deepEqual(deadSection(sections), []);
});

test('without a UI, as in `pi -p` and subagents, only the agent hears of a dead login', async () => {
  const { notes, sections } = await startAndPrompt(
    registry({ stored: ['xai'], dead: { xai: xaiRefreshError } }),
    false,
  );
  assert.deepEqual(notes, []);
  assert.equal(deadSection(sections).length, 1);
});

test('a stored credential that resolves to nothing counts as dead, as `pi auth check` says not_ready', async () => {
  const { notes, sections } = await startAndPrompt(registry({ stored: ['xai'], unresolved: ['xai'] }));
  assert.equal(notes.length, 1);
  assert.match(
    /** @type {{ text: string; level: string; }} */ (notes[0]).text,
    /xai login is dead: Pi could not resolve the stored credential/,
  );
  assert.match(/** @type {string} */ (deadSection(sections)[0]), /xai login is dead .*`pi auth login xai`/);
});

test('a slow check holds back no other result, and a dead login found after the 3 second wait reaches the next prompt', async () => {
  const { notes, promptSections } = await startAndPrompt(
    registry({
      stored: ['anthropic', 'xai'],
      dead: { xai: xaiRefreshError, anthropic: new Error('OAuth refresh failed for anthropic') },
      slowMs: { anthropic: 3_100 },
    }),
    true,
    2,
  );

  const [first, second] = /** @type {[string, string]} */ (
    promptSections.map((sections) => deadSection(sections).join('\n'))
  );
  assert.match(first, /xai login is dead/);
  assert.doesNotMatch(first, /anthropic/);
  assert.match(second, /xai login is dead/);
  assert.match(second, /anthropic login is dead/);
  assert.deepEqual(
    notes.map((note) => note.text.split(':')[0]),
    ["Pi's xai login is dead", "Pi's anthropic login is dead"],
  );
});
