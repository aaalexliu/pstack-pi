import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { getCapabilities, setCapabilities } from '@earendil-works/pi-tui';
import media from '../../extensions/media/index.ts';
import { mediaEntryType } from '../../extensions/media/media.ts';

const plain = { fg: (/** @type {string} */ _color, /** @type {string} */ text) => text };
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/vYQAAAAASUVORK5CYII=',
  'base64',
);
/** @typedef {import('../../extensions/media/media.ts').MediaItem} MediaItem */
/** @typedef {{ replyId: string, at: string, items: MediaItem[], skipped?: string[] }} Turn */
/** @typedef {ReturnType<typeof reply>} ReplyEntry */
/** @typedef {{ type: 'custom', customType: string, data: Turn }} MediaEntry */
/** @typedef {(event: object, ctx: object) => unknown} Hook */
/** @typedef {(entry: object | undefined, options: object, theme: typeof plain) => import('@earendil-works/pi-tui').Container} Render */
/** @typedef {{ handler: (args: string, ctx: object) => Promise<void> }} Command */
/** @typedef {{ code: number, stdout: string, stderr: string }} ExecResult */

const notInCmux = () => Promise.reject(Error('not in cmux'));
/** @param {Response} response */
const publishedTurns = async (response) =>
  /** @type {{ turns: { reply: string, items: MediaItem[] }[] }} */ (await response.json()).turns;
const reply = (/** @type {string} */ id, /** @type {string} */ text) => ({
  type: /** @type {const} */ ('message'),
  id,
  message: { role: 'assistant', content: [{ type: 'text', text }] },
});

/** @param {import('node:test').TestContext} t @param {string | undefined} socket @param {(command: string, args: string[]) => Promise<ExecResult>} exec */
async function setup(t, socket, exec) {
  const original = {
    socket: process.env.CMUX_SOCKET_PATH,
    workspace: process.env.CMUX_WORKSPACE_ID,
    capabilities: getCapabilities(),
  };
  if (socket === undefined) delete process.env.CMUX_SOCKET_PATH;
  else process.env.CMUX_SOCKET_PATH = socket;
  process.env.CMUX_WORKSPACE_ID = 'workspace:1';
  setCapabilities({ images: null, trueColor: false, hyperlinks: false });
  const cwd = await mkdtemp(join(tmpdir(), 'pstack-media-pane-'));
  const store = join(cwd, 'store');
  await writeFile(join(cwd, 'a.png'), png);
  /** @type {(ReplyEntry | MediaEntry)[]} */
  let branch = [];
  /** @type {Map<string, Hook>} */
  const hooks = new Map();
  /** @type {Map<string, Render>} */
  const renders = new Map();
  /** @type {Map<string, Command>} */
  const commands = new Map();
  /** @type {string[]} */
  const notices = [];
  const pi = {
    on: (/** @type {string} */ name, /** @type {Hook} */ handler) => hooks.set(name, handler),
    registerEntryRenderer: (/** @type {string} */ name, /** @type {Render} */ render) => renders.set(name, render),
    registerCommand: (/** @type {string} */ name, /** @type {Command} */ command) => commands.set(name, command),
    appendEntry: (/** @type {string} */ customType, /** @type {Turn} */ data) =>
      branch.push({ type: 'custom', customType, data }),
  };
  media(/** @type {any} */ (pi), store, 1024 ** 3, /** @type {any} */ (exec));
  const ctx = {
    mode: 'tui',
    cwd,
    sessionManager: { getBranch: () => branch },
    ui: { notify: (/** @type {string} */ value) => notices.push(value) },
  };
  t.after(async () => {
    await hooks.get('session_shutdown')?.({}, ctx);
    await rm(cwd, { recursive: true, force: true });
    if (original.socket === undefined) delete process.env.CMUX_SOCKET_PATH;
    else process.env.CMUX_SOCKET_PATH = original.socket;
    if (original.workspace === undefined) delete process.env.CMUX_WORKSPACE_ID;
    else process.env.CMUX_WORKSPACE_ID = original.workspace;
    setCapabilities(original.capabilities);
  });
  return {
    notices,
    cwd,
    async start() {
      await hooks.get('session_start')?.({}, ctx);
    },
    seed(/** @type {(ReplyEntry | MediaEntry)[]} */ entries) {
      branch = entries;
    },
    entries() {
      return branch;
    },
    async tree(/** @type {(ReplyEntry | MediaEntry)[]} */ entries) {
      branch = entries;
      await hooks.get('session_tree')?.({}, ctx);
    },
    async add(/** @type {string} */ id, text = './a.png') {
      branch.push(reply(id, text));
      await hooks.get('agent_settled')?.({}, ctx);
    },
    async command() {
      const command = commands.get('media');
      assert.ok(command);
      await command.handler('', ctx);
    },
    header() {
      const render = renders.get(mediaEntryType);
      assert.ok(render);
      return render(branch.at(-1), {}, plain).render(500).join('\n');
    },
    async feed() {
      const url = /http:\/\/127\.0\.0\.1:\d+\/[\w-]+\//u.exec(this.header())?.[0] || notices.at(-1);
      return { url, response: await fetch(`${url}feed.json`) };
    },
    shutdown: () => hooks.get('session_shutdown')?.({}, ctx),
    /** @param {string} id @param {string} text @param {Turn} data @returns {[ReplyEntry, MediaEntry]} */
    entry: (id, text, data) => [reply(id, text), { type: 'custom', customType: mediaEntryType, data }],
  };
}

test('resume rebuilds the feed, tree navigation replaces it, and shutdown closes the server', async (t) => {
  const session = await setup(t, undefined, notInCmux);
  const turn = { replyId: 'old', at: '2026-01-01T00:00:00Z', items: [], skipped: ['oversize.pdf'] };
  const entries = session.entry(
    'old',
    '\nOld\u0007 reply\u001b[31m ![before](/tmp/before.png) and [clip](./c.mp4) per [the docs](https://example.com/a.png?x)\nsecond line\n![after](/tmp/after.png) [report](./r.pdf)',
    turn,
  );
  entries[0].message.content.push({ type: 'text', text: 'Third line\n\n\nFourth line\tend' });
  session.seed(entries);
  await session.start();
  const { url, response } = await session.feed();
  assert.equal(response.status, 200);
  const [published] = /** @type {[{ reply: string; items: MediaItem[]; }]} */ (await publishedTurns(response));
  assert.equal(published.reply, 'Old reply and per the docs\nsecond line\n\nThird line\n\nFourth line\tend');
  assert.equal('excerpt' in published, false);
  assert.match(session.header(), /#turn-old/u);
  setCapabilities({ images: null, trueColor: false, hyperlinks: true });
  // eslint-disable-next-line no-control-regex
  assert.match(session.header(), /\u001b\]8;;http:\/\/127\.0\.0\.1:/u);
  setCapabilities({ images: null, trueColor: false, hyperlinks: false });
  await session.tree([]);
  assert.deepEqual(await publishedTurns(await fetch(`${url}feed.json`)), []);
  await Promise.all([session.shutdown(), session.shutdown()]);
  await session.shutdown();
  assert.ok(url);
  await assert.rejects(fetch(url));
});

test('old session entries recover the cited path for copying after resume', async (t) => {
  const session = await setup(t, undefined, notInCmux);
  await session.add('old', '![a](./a.png)');
  const entries = session.entries();
  const saved =
    /** @type {{ type: 'message'; id: string; message: { role: string; content: { type: string; text: string; }[]; }; } | MediaEntry} */ (
      entries[1]
    );
  assert.ok('data' in saved);
  delete (/** @type {import('../../extensions/media/media.ts').MediaItem} */ (saved.data.items[0]).path);
  await session.tree(entries);
  const [published] = /** @type {[{ reply: string; items: MediaItem[]; }]} */ (
    await publishedTurns((await session.feed()).response)
  );
  assert.equal(
    /** @type {import('../../extensions/media/media.ts').MediaItem} */ (published.items[0]).path,
    join(session.cwd, 'a.png'),
  );
});

test('old citations with the same caption and filename do not guess a source path', async (t) => {
  const session = await setup(t, undefined, notInCmux);
  for (const dir of ['one', 'two']) {
    await mkdir(join(session.cwd, dir));
    await writeFile(join(session.cwd, dir, 'a.png'), png);
  }
  await session.add('old', '![same](./one/a.png) ![same](./two/a.png)');
  const entries = session.entries();
  const saved =
    /** @type {{ type: 'message'; id: string; message: { role: string; content: { type: string; text: string; }[]; }; } | MediaEntry} */ (
      entries[1]
    );
  assert.ok('data' in saved);
  for (const item of saved.data.items) delete item.path;
  await session.tree(entries);
  const [published] = /** @type {[{ reply: string; items: MediaItem[]; }]} */ (
    await publishedTurns((await session.feed()).response)
  );
  assert.deepEqual(
    published.items.map((item) => item.path),
    [undefined, undefined],
  );
});

test('a new reply caps the published text at 20,000 characters', async (t) => {
  const session = await setup(t, undefined, notInCmux);
  await session.add('long', `${'x'.repeat(20_050)} ![a](./a.png)`);
  const [published] = /** @type {[{ reply: string; items: MediaItem[]; }]} */ (
    await publishedTurns((await session.feed()).response)
  );
  assert.equal(published.reply, `${'x'.repeat(19_999)}…`);
  assert.equal(published.reply.length, 20_000);
});

test('tree navigation to media starts the server from an empty session', async (t) => {
  const session = await setup(t, undefined, notInCmux);
  await session.start();
  const turn = { replyId: 'old', at: '2026-01-01T00:00:00Z', items: [], skipped: ['oversize.pdf'] };
  await session.tree(session.entry('old', 'Old reply', turn));
  assert.equal((await session.feed()).response.status, 200);
});

test('local pane opens once, reuses its URL, and reopens when the surface is gone', async (t) => {
  /** @type {Array<[string, string[]]>} */
  const calls = [];
  let available = true;
  const session = await setup(t, '/tmp/cmux.sock', (command, args) => {
    calls.push([command, args]);
    return Promise.resolve(
      args.includes('get-url')
        ? {
            code: available ? 0 : 1,
            stdout: available ? JSON.stringify({ url: /** @type {[string, string[]]} */ (calls[0])[1][3] }) : '',
            stderr: '',
          }
        : { code: 0, stdout: JSON.stringify({ surface_ref: `surface:${calls.length}` }), stderr: '' },
    );
  });
  await session.start();
  await session.add('one');
  assert.equal(calls.length, 1);
  assert.deepEqual(/** @type {[string, string[]]} */ (calls[0])[1].slice(0, 3), ['--json', 'browser', 'open-split']);
  assert.deepEqual(/** @type {[string, string[]]} */ (calls[0])[1].slice(-4), [
    '--workspace',
    'workspace:1',
    '--focus',
    'false',
  ]);
  await session.add('two');
  assert.equal(calls.length, 2);
  assert.deepEqual(/** @type {[string, string[]]} */ (calls[1])[1].slice(0, 3), ['--json', 'browser', 'surface:1']);
  available = false;
  await session.command();
  assert.equal(calls.length, 4);
  assert.equal(/** @type {[string, string[]]} */ (calls[3])[1][2], 'open-split');
  assert.match(/** @type {string} */ (session.notices[0]), /^http:\/\/127\.0\.0\.1:/u);
});

test('a failed local open keeps the link and retries on the next media turn', async (t) => {
  let calls = 0;
  const session = await setup(t, '/tmp/cmux.sock', () => {
    calls++;
    return Promise.resolve(
      calls === 1
        ? { code: 1, stdout: '', stderr: 'unavailable' }
        : { code: 0, stdout: JSON.stringify({ surface_ref: 'surface:next' }), stderr: '' },
    );
  });
  await session.add('one');
  assert.match(session.header(), /http:\/\/127\.0\.0\.1:/u);
  await session.add('two');
  assert.equal(calls, 2);
});

test('remote relay never executes and denial stops later open attempts', async (t) => {
  const remoteCalls = [];
  const remote = await setup(t, '127.0.0.1:8765', (...args) => {
    remoteCalls.push(args);
    return Promise.reject(Error('remote executed'));
  });
  await remote.add('one');
  await remote.command();
  assert.equal(remoteCalls.length, 0);
});

test('a denied open stays a link and never retries after the relay rejects it', async (t) => {
  let calls = 0;
  const session = await setup(t, '/tmp/cmux.sock', () => {
    calls++;
    return Promise.resolve({ code: 1, stdout: '', stderr: 'remote_relay_denied' });
  });
  await session.add('one');
  await session.add('two');
  await session.command();
  assert.equal(calls, 1);
  assert.match(session.header(), /http:\/\/127\.0\.0\.1:/u);
});
