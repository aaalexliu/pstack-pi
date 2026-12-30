import assert from 'node:assert/strict';
import test from 'node:test';
import title, { spinnerFrames, spinnerIntervalMs } from '../../extensions/title/index.ts';
import { maxTitleLength, parseReply, sanitizeTitle, titleEntryType } from '../../extensions/title/naming.ts';

const opus = { provider: 'anthropic', id: 'claude-opus-5-5' };
const haiku = { provider: 'anthropic', id: 'claude-haiku-5-5' };
const sol = { provider: 'openai', id: 'gpt-6.2-sol' };
const hubOpus = { provider: 'hub', id: 'claude-opus-5-6' };
const hubHaiku = { provider: 'hub', id: 'claude-haiku-5-5' };

const flush = () => new Promise((resolve) => setImmediate(resolve));

/** @param {string} text */
function reply(text, stopReason = 'stop') {
  return { role: 'assistant', content: [{ type: 'text', text }], stopReason };
}

/** @typedef {(event: object, ctx: object) => void} Hook */
/** @typedef {ReturnType<typeof reply>} Reply */
/** @typedef {{ model: typeof opus, context: { messages: { content: string }[] }, options: { signal: AbortSignal } }} Call */

/** @param {{ name?: string, entries?: object[], branch?: object[], model?: typeof opus, mode?: string, hasUI?: boolean, haikuAuth?: boolean, answer?: (call: Call) => Reply | Promise<Reply> }} options */
function harness({
  name,
  entries = [],
  branch = [],
  model = opus,
  mode = 'tui',
  hasUI = true,
  haikuAuth = true,
  answer = () => reply('{"newTask":true,"title":"Fixing login redirect"}'),
} = {}) {
  /** @type {Map<string, Hook[]>} */
  const handlers = new Map();
  /** @type {Call[]} */
  const calls = [];
  /** @type {{ customType: string, data: object }[]} */
  const appended = [];
  /** @type {string[]} */
  const notes = [];
  /** @type {string[]} */
  const titles = [];
  let sessionName = name;
  const emit = (/** @type {string} */ type, /** @type {object} */ event) => {
    for (const handler of handlers.get(type) ?? []) handler({ type, ...event }, ctx);
  };
  const pi = {
    on(/** @type {string} */ type, /** @type {Hook} */ handler) {
      handlers.set(type, [...(handlers.get(type) ?? []), handler]);
    },
    getSessionName: () => sessionName,
    setSessionName(/** @type {string} */ value) {
      sessionName = value;
      emit('session_info_changed', { name: value });
    },
    appendEntry(/** @type {string} */ customType, /** @type {object} */ data) {
      appended.push({ customType, data });
    },
  };
  const registry = {
    find: (/** @type {string} */ provider, /** @type {string} */ id) =>
      [opus, haiku, sol, hubOpus, hubHaiku].find((m) => m.provider === provider && m.id === id),
    hasConfiguredAuth: (/** @type {typeof opus} */ m) => m !== haiku || haikuAuth,
    async complete(
      /** @type {Call['model']} */ m,
      /** @type {Call['context']} */ context,
      /** @type {Call['options']} */ options,
    ) {
      const call = { model: m, context, options };
      calls.push(call);
      return await answer(call);
    },
  };
  const ctx = {
    mode,
    hasUI,
    model,
    modelRegistry: registry,
    sessionManager: { getEntries: () => entries, getBranch: () => branch, getCwd: () => '/Users/alex/dev/client-a' },
    ui: {
      notify: (/** @type {string} */ message) => notes.push(message),
      setTitle: (/** @type {string} */ value) => titles.push(value),
    },
  };
  title(/** @type {any} */ (pi));
  emit('session_start', { reason: 'startup' });
  return {
    calls,
    appended,
    notes,
    titles,
    name: () => sessionName,
    rename(/** @type {string | undefined} */ value) {
      sessionName = value;
      emit('session_info_changed', { name: value });
    },
    async type(/** @type {string} */ text) {
      emit('input', { text, source: 'interactive' });
      await flush();
    },
    emit,
  };
}

test('names an unnamed session from the first prompt with Haiku', async () => {
  const pi = harness({
    branch: [{ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'Earlier answer' }] } }],
  });
  await pi.type('the login page redirects to /404 after sign in');
  assert.equal(pi.name(), 'Fixing login redirect');
  assert.deepEqual(pi.appended, [{ customType: titleEntryType, data: { title: 'Fixing login redirect' } }]);
  assert.equal(pi.calls.length, 1);
  assert.deepEqual(/** @type {Call} */ (pi.calls[0]).model, haiku);
  const prompt = /** @type {{ content: string; }} */ (/** @type {Call} */ (pi.calls[0]).context.messages[0]).content;
  assert.match(prompt, /Current title: none/);
  assert.match(prompt, /Earlier answer/);
  assert.match(prompt, /redirects to \/404/);
});

test('keeps the title while the task continues and renames on a new task', async () => {
  const answers = [
    '{"newTask":true,"title":"Fixing login redirect"}',
    '{"newTask":false,"title":null}',
    '{"newTask":false,"title":"Fixing the redirect"}',
    '{"newTask":true,"title":"Committing current changes"}',
  ];
  const pi = harness({ answer: () => reply(answers.shift() ?? '') });
  await pi.type('fix the login redirect');
  await pi.type('yes do it');
  assert.equal(pi.name(), 'Fixing login redirect');
  await pi.type('also check the logout link');
  assert.equal(pi.name(), 'Fixing login redirect');
  await pi.type('commit and push');
  assert.equal(pi.name(), 'Committing current changes');
  assert.match(
    /** @type {{ content: string; }} */ (/** @type {Call} */ (pi.calls[3]).context.messages[0]).content,
    /Current title: Fixing login redirect/,
  );
});

test('leaves a hand-set name alone until it is cleared', async () => {
  const pi = harness({ name: 'Release prep' });
  await pi.type('bump the version');
  assert.equal(pi.calls.length, 0);
  assert.equal(pi.name(), 'Release prep');
  pi.rename(undefined);
  await pi.type('bump the version');
  assert.equal(pi.name(), 'Fixing login redirect');
});

test('a resumed session keeps renaming the name it set before', async () => {
  const pi = harness({
    name: 'Fixing login redirect',
    entries: [{ type: 'custom', customType: titleEntryType, data: { title: 'Fixing login redirect' } }],
    answer: () => reply('{"newTask":true,"title":"Writing release notes"}'),
  });
  await pi.type('now write the release notes');
  assert.equal(pi.name(), 'Writing release notes');
});

test('a newer prompt replaces a request still in flight', async () => {
  /** @type {Array<(value: Reply) => void>} */
  const pending = [];
  const pi = harness({
    answer: (call) =>
      new Promise((resolve) => {
        pending.push(resolve);
        call.options.signal.addEventListener('abort', () => resolve(reply('', 'aborted')));
      }),
  });
  await pi.type('first task');
  await pi.type('second task');
  assert.equal(/** @type {Call} */ (pi.calls[0]).options.signal.aborted, true);
  /** @type {(value: Reply) => void} */ (pending[1])(reply('{"newTask":true,"title":"Doing the second task"}'));
  await flush();
  assert.equal(pi.name(), 'Doing the second task');
  assert.deepEqual(pi.notes, []);
});

test('a /name during a request wins', async () => {
  /** @type {(value: Reply) => void} */
  let resolve = () => {};
  const pi = harness({
    answer: () =>
      new Promise((r) => {
        resolve = r;
      }),
  });
  await pi.type('fix the login redirect');
  pi.rename('My name');
  resolve(reply('{"newTask":true,"title":"Fixing login redirect"}'));
  await flush();
  assert.equal(pi.name(), 'My name');
  assert.deepEqual(pi.appended, []);
});

test('does not name sessions without a UI or typed input', async () => {
  const headless = harness({ hasUI: false });
  await headless.type('fix it');
  assert.equal(headless.calls.length, 0);

  const extension = harness();
  extension.emit('input', { text: 'from an extension', source: 'extension' });
  await flush();
  assert.equal(extension.calls.length, 0);
});

test('uses the session model when the provider has no small model or Haiku has no login', async () => {
  const openai = harness({ model: sol });
  await openai.type('fix it');
  assert.deepEqual(/** @type {Call} */ (openai.calls[0]).model, sol);
  const noHaiku = harness({ haikuAuth: false });
  await noHaiku.type('fix it');
  assert.deepEqual(/** @type {Call} */ (noHaiku.calls[0]).model, opus);
});

test('uses the Haiku of any provider that lists one, such as a hub that serves Claude models under its own name', async () => {
  const hub = harness({ model: hubOpus });
  await hub.type('fix it');
  assert.deepEqual(/** @type {Call} */ (hub.calls[0]).model, hubHaiku);
});

test('warns once per session when naming fails and keeps the old name', async () => {
  const pi = harness({ answer: () => reply('', 'error') });
  await pi.type('one');
  await pi.type('two');
  assert.equal(pi.notes.length, 1);
  assert.match(/** @type {string} */ (pi.notes[0]), /could not name this session/);
  assert.equal(pi.name(), undefined);
  const garbled = harness({ answer: () => reply('I think the title is X') });
  await garbled.type('one');
  assert.equal(garbled.name(), undefined);
  assert.deepEqual(garbled.notes, []);
});

test("the terminal title drops Pi's π prefix and follows the session name", async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pi = harness();
  t.mock.timers.tick(0);
  assert.deepEqual(pi.titles, ['client-a']);
  await pi.type('the login page redirects to /404');
  assert.equal(pi.titles.at(-1), 'Fixing login redirect - client-a');
  pi.rename('Release prep');
  assert.equal(pi.titles.at(-1), 'Release prep - client-a');
  pi.rename(undefined);
  assert.equal(pi.titles.at(-1), 'client-a');
  assert.equal(pi.titles.length, 4);
});

test('a braille spinner leads the title while the agent works, then the plain title returns', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const pi = harness({ name: 'Release prep' });
  t.mock.timers.tick(5000);
  pi.titles.length = 0;
  pi.emit('agent_start', {});
  t.mock.timers.tick(spinnerIntervalMs * 2);
  assert.deepEqual(pi.titles, [
    `${spinnerFrames[0]} Release prep - client-a`,
    `${spinnerFrames[1]} Release prep - client-a`,
    `${spinnerFrames[2]} Release prep - client-a`,
  ]);
  pi.rename('Shipping');
  assert.equal(pi.titles.at(-1), `${spinnerFrames[2]} Shipping - client-a`);
  pi.emit('agent_settled', {});
  assert.equal(pi.titles.at(-1), 'Shipping - client-a');
  const count = pi.titles.length;
  t.mock.timers.tick(spinnerIntervalMs * 10);
  assert.equal(pi.titles.length, count, 'the spinner stops when the run settles');

  pi.emit('agent_start', {});
  pi.emit('session_shutdown', {});
  const afterShutdown = pi.titles.length;
  t.mock.timers.tick(spinnerIntervalMs * 10);
  assert.equal(pi.titles.length, afterShutdown, 'the spinner stops on shutdown');
});

test("the title is written again after Pi's own startup title, until shutdown", (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pi = harness({ name: 'Release prep' });
  t.mock.timers.tick(2000);
  assert.deepEqual(pi.titles, ['Release prep - client-a', 'Release prep - client-a', 'Release prep - client-a']);
  pi.emit('session_shutdown', {});
  t.mock.timers.tick(10_000);
  assert.equal(pi.titles.length, 3);
});

test('leaves the terminal title alone outside the TUI', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const pi = harness({ mode: 'rpc' });
  t.mock.timers.tick(10_000);
  await pi.type('fix it');
  pi.emit('agent_start', {});
  t.mock.timers.tick(spinnerIntervalMs * 5);
  pi.emit('agent_settled', {});
  assert.equal(pi.name(), 'Fixing login redirect');
  assert.deepEqual(pi.titles, []);
});

test('parseReply reads JSON inside prose or fences and rejects other shapes', () => {
  assert.deepEqual(parseReply('```json\n{"newTask": true, "title": "Fixing tests"}\n```'), {
    newTask: true,
    title: 'Fixing tests',
  });
  assert.deepEqual(parseReply('Sure: {"newTask": false, "title": null}'), { newTask: false, title: undefined });
  assert.equal(parseReply('{"newTask": "yes", "title": "x"}'), undefined);
  assert.equal(parseReply('{"title": "x"}'), undefined);
  assert.equal(parseReply('no json'), undefined);
});

test('sanitizeTitle strips terminal escapes, quotes, and a trailing period, and caps the length', () => {
  assert.equal(sanitizeTitle('"Fixing\u001b[31m login\u001b[0m\nredirect."'), 'Fixing login redirect');
  assert.equal(sanitizeTitle('  \u0007 '), undefined);
  const long = sanitizeTitle('Refactoring '.repeat(10));
  assert.equal(long?.length, maxTitleLength);
  assert.ok(long?.endsWith('…'));
});
