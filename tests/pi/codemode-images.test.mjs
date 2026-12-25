import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import { parseJson } from '../../scripts/json.mjs';
import { runPiSmoke } from './harness/runner.mjs';
import { FIXTURE_KEY, FIXTURE_MODEL } from './harness/provider.mjs';

function incompressiblePng() {
  const side = 16;
  /** @param {string} type @param {Buffer} data */
  const chunk = (type, data) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(side, 0);
  header.writeUInt32BE(side, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const rows = Buffer.concat(
    Array.from({ length: side }, () => Buffer.concat([Buffer.from([0]), randomBytes(side * 3)])),
  );
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const names = ['a.png', 'b.png', 'c.png'];
const printImagesPastTokenCap = `// @options: {"max_output_tokens": 500}
for (const name of ${JSON.stringify(names)}) {
  text(await tools.read({ path: name }));
  text("after " + name);
}`;

test('packed real Pi shows the read images a codemode script prints as text, with no base64 and no cut output, though the blocks pass the token cap past which Pi cuts the middle', async () => {
  const expected = 'Codemode images finished.';
  const pngs = names.map(() => incompressiblePng());
  await runPiSmoke({
    expectedText: expected,
    expectedRequests: 2,
    prompt: 'Look at the three PNG files.',
    setup: async (paths) => {
      for (const [index, name] of names.entries())
        await writeFile(join(paths.cwd, name), /** @type {Buffer<ArrayBuffer>} */ (pngs[index]));
      const settingsPath = join(paths.profile, 'settings.json');
      /** @type {object} */
      const settings = parseJson(await readFile(settingsPath, 'utf8'));
      await writeFile(settingsPath, JSON.stringify({ ...settings, defaultTools: ['+codemode'] }));
    },
    configureModels: async (paths, baseUrl) => {
      await writeFile(
        join(paths.profile, 'models.json'),
        JSON.stringify({
          providers: {
            'pi-fixture': {
              baseUrl,
              api: 'openai-completions',
              apiKey: FIXTURE_KEY,
              models: [
                {
                  id: FIXTURE_MODEL,
                  reasoning: false,
                  input: ['text', 'image'],
                  contextWindow: 128000,
                  maxTokens: 128,
                },
              ],
            },
          },
        }),
      );
    },
    fixture: {
      script: [
        { reply: { kind: 'tool', id: 'script', name: 'codemode', arguments: { code: printImagesPastTokenCap } } },
        {
          reply: { kind: 'text', text: expected },
          check: (request) => {
            assert.ok(Array.isArray(request.messages));
            const after = request.messages.slice(request.messages.findIndex((message) => message.role === 'tool'));
            const result =
              /** @type {{ role: string; tool_call_id?: string; content: string | { type: string; text?: string; }[]; }} */ (
                after[0]
              );
            assert.equal(result.tool_call_id, 'script');
            const text = typeof result.content === 'string' ? result.content : JSON.stringify(result.content);
            assert.doesNotMatch(text, /[A-Za-z0-9+/]{100}/u, 'the script output holds no base64');
            for (const name of names) assert.ok(text.includes(`after ${name}`), `the output keeps "after ${name}"`);
            const shown = JSON.stringify(after).match(/data:image\/png;base64,[A-Za-z0-9+/=]+/gu) ?? [];
            assert.deepEqual(
              shown,
              pngs.map((png) => `data:image/png;base64,${png.toString('base64')}`),
              'the model sees the three images, in order',
            );
          },
        },
      ],
    },
  });
});
