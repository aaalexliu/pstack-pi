import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import pstack from '../../extensions/pstack/index.ts';

const xaiRefreshError = new Error('OAuth refresh failed for xai', {
  cause: new Error('xAI OAuth token refresh failed (HTTP 400): invalid_grant: Invalid or unknown refresh token'),
});

/** @param {{ stored: string[], dead?: Record<string, Error>, unresolved?: string[], held?: Record<string, Promise<void>> }} logins */
function registry({ stored, dead = {}, unresolved = [], held = {} }) {
  return {
    getAll: () =>
      ['anthropic', 'openai', 'xai', 'google'].flatMap((provider) => [
        { provider, id: `${provider}-a` },
        { provider, id: `${provider}-b` },
      ]),
    getProviderAuthStatus: (/** @type {string} */ provider) =>
      stored.includes(provider) ? { configured: true, source: 'stored' } : { configured: false },
    getProviderAuth: async (/** @type {string} */ provider) => {
      await held[provider];
      if (dead[provider]) throw dead[provider];
      if (unresolved.includes(provider)) return undefined;
      return { auth: { apiKey: 'key' } };
    },
  };
}

async function startAndPrompt(
  /** @type {object} */ modelRegistry,
  hasUI = true,
  /** @type {((prompted: Promise<void>) => Promise<void>)[]} */ prompts = [(prompted) => prompted],
) {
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
  for (const during of prompts) {
    /** @type {Record<string, string>} */
    const sections = {};
    const event = { type: 'before_agent_start', systemPromptOptions: { sections, toolGuidelines: {} } };
    const prompt = async () => {
      for (const handler of handlers.before_agent_start ?? []) await handler(event, ctx);
    };
    await during(prompt());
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

test('a stored credential that resolves to nothing, as a `!command` key that fails does, counts as dead, as `pi auth check` says not_ready', async () => {
  const { notes, sections } = await startAndPrompt(registry({ stored: ['xai'], unresolved: ['xai'] }));
  assert.equal(notes.length, 1);
  assert.match(
    /** @type {{ text: string; level: string; }} */ (notes[0]).text,
    /xai login is dead: Pi could not resolve the stored credential/,
  );
  assert.match(/** @type {string} */ (deadSection(sections)[0]), /xai login is dead .*`pi auth login xai`/);
});

test(
  'a slow check holds back no other result, and a dead login found after the 3 second wait reaches the next prompt',
  { timeout: 30_000 },
  async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let endSlowCheck = () => {};
    /** @type {Promise<void>} */
    const slowCheck = new Promise((resolve) => {
      endSlowCheck = resolve;
    });
    const { notes, promptSections } = await startAndPrompt(
      registry({
        stored: ['anthropic', 'xai'],
        dead: { xai: xaiRefreshError, anthropic: new Error('OAuth refresh failed for anthropic') },
        held: { anthropic: slowCheck },
      }),
      true,
      [
        async (prompted) => {
          let waits = true;
          void prompted.then(() => {
            waits = false;
          });
          await nextTurn();
          t.mock.timers.tick(2_999);
          await nextTurn();
          assert.ok(waits, 'the prompt waits 3 seconds for a slow check');
          t.mock.timers.tick(1);
          await prompted;
        },
        async (prompted) => {
          endSlowCheck();
          await prompted;
        },
      ],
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
  },
);
