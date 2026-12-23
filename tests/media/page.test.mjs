import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

class FakeElement {
  /** @param {string} tag */
  constructor(tag) {
    this.tagName = tag;
    /** @type {FakeElement[]} */ this.children = [];
    /** @type {FakeElement | null} */ this.parent = null;
    this.className = '';
    this.text = '';
    this.style = {};
    this.dataset = {};
    this.classList = { toggle: () => false, contains: () => false };
  }
  /** @returns {string} */
  get textContent() {
    return this.text + this.children.map((child) => child.textContent).join('');
  }
  set textContent(value) {
    this.text = String(value);
    this.children = [];
  }
  get firstChild() {
    return this.children[0];
  }
  get isConnected() {
    return Boolean(this.parent);
  }
  /** @param {FakeElement[]} nodes */
  append(...nodes) {
    for (const node of nodes) {
      node.remove();
      node.parent = this;
      this.children.push(node);
    }
  }
  /** @param {FakeElement[]} nodes */
  replaceChildren(...nodes) {
    for (const child of [...this.children]) child.remove();
    this.append(...nodes);
  }
  /** @param {FakeElement} node */
  insertBefore(node) {
    this.append(node);
  }
  /** @param {FakeElement} node */
  after(node) {
    this.parent?.append(node);
  }
  remove() {
    if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1);
    this.parent = null;
  }
  /** @param {string} tag @returns {FakeElement[]} */
  all(tag) {
    return this.children.flatMap((child) => [...(child.tagName === tag ? [child] : []), ...child.all(tag)]);
  }
}

/** Runs the real page script against a fake DOM and a feed with one turn. */
async function render(/** @type {object[]} */ items) {
  const html = await readFile(new URL('../../extensions/media/page.html', import.meta.url), 'utf8');
  const script = html.slice(html.indexOf('<script>') + 8, html.indexOf('</script>'));
  const body = new FakeElement('body');
  const byId = Object.fromEntries(['main', 'empty', 'offline'].map((id) => [id, new FakeElement(id)]));
  const document = {
    body,
    hidden: false,
    getElementById: (/** @type {string} */ id) => byId[id],
    createElement: (/** @type {string} */ tag) => new FakeElement(tag),
    addEventListener() {},
  };
  const feed = {
    revision: '1',
    turns: [{ replyId: 'r1', at: '2026-01-01T00:00:00.000Z', reply: 'Here', skipped: [], items }],
  };
  vm.runInNewContext(script, {
    document,
    location: { hash: '' },
    navigator: {},
    Date,
    addEventListener() {},
    setInterval() {},
    setTimeout() {},
    ResizeObserver: class {
      observe() {}
    },
    fetch: () =>
      Promise.resolve({ ok: true, status: 200, headers: { get: () => '1' }, json: () => Promise.resolve(feed) }),
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  return { main: /** @type {FakeElement} */ (byId.main), body };
}

const item = (/** @type {string} */ caption, /** @type {string} */ name) => ({
  kind: 'image',
  mime: 'image/png',
  caption,
  name,
  path: `/tmp/${name}`,
  bytes: 1,
  url: `file/${name}`,
});

test('a caption shows the file name once when the alt text is the file name', async () => {
  const { main, body } = await render([
    item('demo.png', 'demo.png'),
    item('Home screen', 'home.png'),
    item('', 'blank.png'),
  ]);
  const captions = main.all('figcaption').map((caption) => caption.children.map((child) => child.textContent));
  assert.deepEqual(captions, [
    ['demo.png', 'Copy path'],
    ['Home screen', 'home.png', 'Copy path'],
    ['blank.png', 'Copy path'],
  ]);
  const images = /** @type {(FakeElement & { onclick: () => void })[]} */ (main.all('img'));
  /** @type {FakeElement & { onclick: () => void; }} */ (images[0]).onclick();
  assert.match(body.all('span').at(-1)?.textContent ?? '', /^demo\.png · 1\/3 · /u);
  /** @type {FakeElement & { onclick: () => void; }} */ (images[1]).onclick();
  assert.match(body.all('span').at(-1)?.textContent ?? '', /^Home screen · home\.png · 2\/3 · /u);
});
