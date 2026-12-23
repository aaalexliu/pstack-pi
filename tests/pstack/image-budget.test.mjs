import assert from 'node:assert/strict';
import test from 'node:test';
import pstack from '../../extensions/pstack/index.ts';

// Anthropic turns down a request over 32 MB; the hub reported 32,000,000 bytes.
const requestLimit = 32_000_000;
const MB = 1024 * 1024;

/** @typedef {{ type: string, text?: string, data?: string, [field: string]: unknown }} Block */
/** @typedef {{ role: string, content: string | Block[], [field: string]: unknown }} Message */
/** @typedef {(event: object, ctx: object) => Promise<{ messages?: Message[] } | undefined>} Handler */

/** The messages Pi sends after every `context` handler the pstack extension registers. */
function contextHandlers() {
  /** @type {Handler[]} */
  const handlers = [];
  const pi = new Proxy(
    {},
    {
      get: (_target, name) =>
        name === 'on'
          ? (/** @type {string} */ event, /** @type {Handler} */ fn) => {
              if (event === 'context') handlers.push(fn);
            }
          : () => ({}),
    },
  );
  pstack(/** @type {any} */ (pi));
  /** @param {Message[]} messages */
  return async (messages) => {
    let current = structuredClone(messages);
    for (const handler of handlers) {
      const result = await handler({ type: 'context', messages: current }, {});
      if (result?.messages) current = result.messages;
    }
    return current;
  };
}

/** @param {Message} message */
const blocks = ({ content }) => (Array.isArray(content) ? content : []);

/** @param {number} bytes @param {string} fill */
const imageData = (bytes, fill) => fill.repeat(bytes);

/**
 * A lead's session: a prompt, then one `read` of a screenshot per turn.
 * @param {string[]} shots base64 data of each screenshot, oldest first
 */
function session(shots) {
  /** @type {Message[]} */
  const messages = [{ role: 'user', content: 'Prove the card in the VM.', timestamp: 0 }];
  shots.forEach((data, index) => {
    const id = `read-${index}`;
    messages.push({
      role: 'assistant',
      content: [{ type: 'toolCall', id, name: 'read', arguments: { path: `/tmp/shot-${index}.png` } }],
      timestamp: index,
    });
    messages.push({
      role: 'toolResult',
      toolCallId: id,
      toolName: 'read',
      content: [
        { type: 'text', text: 'Read image file [image/png]' },
        { type: 'image', data, mimeType: 'image/png' },
      ],
      isError: false,
      timestamp: index,
    });
  });
  return messages;
}

/** @param {Message[]} messages */
const images = (messages) => messages.flatMap((message) => blocks(message).filter((block) => block.type === 'image'));
/** @param {Message[]} messages */
const requestBytes = (messages) => Buffer.byteLength(JSON.stringify(messages));

test('a session of 40 full-size screenshots sends a request under 32 MB that ends with the newest shot', async () => {
  const send = contextHandlers();
  // Pi resizes each image to at most 4.5 MB of base64; the ALE-243 lead's largest was 3.4 MB.
  const old = imageData(3.4 * MB, 'A');
  const newest = imageData(3.4 * MB, 'B');
  const shots = [...Array.from({ length: 39 }, () => old), newest];
  assert.ok(requestBytes(session(shots)) > requestLimit, 'the session itself is past the limit');

  const sent = await send(session(shots));

  assert.ok(requestBytes(sent) < requestLimit, `request is ${requestBytes(sent)} bytes`);
  assert.equal(sent.length, session(shots).length, 'every message and tool result is still sent');
  assert.equal(images(sent).at(-1)?.data, newest, 'the newest screenshot is sent whole');
  const note = blocks(/** @type {Message} */ (sent[2])).find(
    (block) => block.type === 'text' && block.text !== 'Read image file [image/png]',
  );
  assert.match(note?.text ?? '', /Read the file again/, 'the oldest screenshot is replaced by a note');
});

test('a session under the image budget sends every screenshot', async () => {
  const send = contextHandlers();
  const shots = Array.from({ length: 8 }, (_, index) => imageData(1.6 * MB, String(index)));

  const sent = await send(session(shots));

  assert.deepEqual(
    images(sent).map((image) => image.data),
    shots,
  );
});

test('new screenshots past the budget change the earlier request only once every few shots', async () => {
  const send = contextHandlers();
  // A Retina shot after Pi's resize is about 1.6 MB of base64.
  const shots = Array.from({ length: 40 }, (_, index) => imageData(1.6 * MB, String.fromCharCode(65 + (index % 26))));
  let previous = await send(session(shots.slice(0, 1)));
  let prefixChanges = 0;
  let overBudget = 0;
  for (let count = 2; count <= shots.length; count++) {
    const sent = await send(session(shots.slice(0, count)));
    assert.ok(requestBytes(sent) < requestLimit);
    if (count * 1.6 > 16) overBudget++;
    if (JSON.stringify(sent.slice(0, previous.length)) !== JSON.stringify(previous)) prefixChanges++;
    previous = sent;
  }
  assert.ok(overBudget >= 20, `${overBudget} shots past the budget`);
  assert.ok(
    prefixChanges * 4 <= overBudget,
    `${prefixChanges} prefix changes over ${overBudget} shots past the budget`,
  );
});
