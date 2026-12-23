import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { registerCodemodeImages } from '../../extensions/pstack/codemode-images.ts';

function extension() {
  /** @type {Map<string, (event: any) => any>} */
  const handlers = new Map();
  registerCodemodeImages(
    /** @type {any} */ ({
      on(/** @type {string} */ name, /** @type {any} */ fn) {
        handlers.set(name, fn);
      },
    }),
  );
  const onResult = handlers.get('tool_result');
  assert.ok(onResult);
  return {
    /** @param {string} path @param {{ type: 'image', data: string, mimeType: string }} image */
    read: (path, image) =>
      onResult({
        toolName: 'read',
        toolCallId: 'script/1',
        parentToolCallId: 'script',
        input: { path },
        content: [{ type: 'text', text: 'Read image file [image/png]' }, image],
        isError: false,
      }),
    /** @param {any[]} content @param {Record<string, unknown>} [details] */
    script: (content, details = {}) =>
      onResult({
        toolName: 'codemode',
        toolCallId: 'script',
        input: { code: '' },
        content: [{ type: 'text', text: 'Script completed\nWall time 0.1 seconds\nOutput:\n' }, ...content],
        details,
        isError: false,
      }),
  };
}

const image = () => ({
  type: /** @type {const} */ ('image'),
  data: randomBytes(600).toString('base64'),
  mimeType: 'image/png',
});
/** @param {{ data: string }} block */
const printed = (block) => JSON.stringify({ ...block, note: 'Read image file [image/png]' });

test('an image printed as text becomes a marker, and the image follows the output', async () => {
  const shot = image();
  const run = extension();
  await run.read('shot.png', shot);
  const result = await run.script([{ type: 'text', text: `${printed(shot)}\ndone` }]);
  const text = result.content
    .filter((/** @type {any} */ item) => item.type === 'text')
    .map((/** @type {any} */ item) => item.text)
    .join('\n');
  assert.ok(!text.includes(shot.data.slice(0, 64)), 'no base64 is left');
  assert.match(text, /\[image data of shot\.png: the image follows the output\]/u);
  assert.match(text, /\ndone/u);
  assert.deepEqual(
    result.content.filter((/** @type {any} */ item) => item.type === 'image'),
    [shot],
  );
});

test('an image the script also showed with image() is not shown twice', async () => {
  const shot = image();
  const run = extension();
  await run.read('shot.png', shot);
  const result = await run.script([{ type: 'text', text: `${printed(shot)}\n[Image saved to /tmp/x.png]` }, shot]);
  assert.deepEqual(
    result.content.filter((/** @type {any} */ item) => item.type === 'image'),
    [shot],
  );
  assert.ok(
    !JSON.stringify(result.content.filter((/** @type {any} */ item) => item.type === 'text')).includes(
      shot.data.slice(0, 64),
    ),
  );
});

test('a script that shows its read images only with image() is left alone', async () => {
  const shot = image();
  const run = extension();
  await run.read('shot.png', shot);
  assert.equal(await run.script([{ type: 'text', text: '[Image saved to /tmp/x.png]' }, shot]), undefined);
});

test('an image printed only in the cut middle is found in the full-output file, which comes back whole once it fits', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codemode-images-'));
  try {
    const shot = image();
    const run = extension();
    await run.read('shot.png', shot);
    const path = join(root, 'full.txt');
    await writeFile(path, `head\n${printed(shot)}\ntail`);
    const notice = `[Full output: ${path} (read with offset/limit)]`;
    const cut = `Warning: truncated output\n\nhead${' '.repeat(300)}…truncated…${' '.repeat(300)}tail\n\n${notice}`;
    const result = await run.script([{ type: 'text', text: cut }], { fullOutputPath: path });
    assert.equal(
      result.content[1].text,
      `head\n${printed({ ...shot, data: '[image data of shot.png: the image follows the output]' })}\ntail`,
    );
    assert.deepEqual(
      result.content.filter((/** @type {any} */ item) => item.type === 'image'),
      [shot],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('output still over the cap without image data stays cut, and its full-output file loses the base64', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codemode-images-'));
  try {
    const shot = image();
    const run = extension();
    await run.read('shot.png', shot);
    const long = 'x'.repeat(5000);
    const path = join(root, 'full.txt');
    await writeFile(path, `${printed(shot)}\n${long}`);
    const notice = `[Full output: ${path} (read with offset/limit)]`;
    const cut = `Warning: truncated output\n\n${printed(shot).slice(0, 200)}…truncated…${long.slice(0, 100)}\n\n${notice}`;
    const result = await run.script([{ type: 'text', text: cut }], { fullOutputPath: path });
    const text = result.content
      .filter((/** @type {any} */ item) => item.type === 'text')
      .map((/** @type {any} */ item) => item.text)
      .join('\n');
    assert.match(text, /…truncated…/u, 'the output stays cut');
    assert.ok(!text.includes(shot.data.slice(0, 64)));
    const full = await readFile(path, 'utf8');
    assert.ok(!full.includes(shot.data.slice(0, 64)), 'the full-output file holds no base64');
    assert.ok(full.endsWith(long), 'the full-output file keeps the rest of the output');
    assert.deepEqual(
      result.content.filter((/** @type {any} */ item) => item.type === 'image'),
      [shot],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
