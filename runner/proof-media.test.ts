import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { proofMedia } from './proof-media.ts';
import type { Config } from './runner.ts';

const config = { linearTokenCommand: 'echo token', team: 'ALE', runnerUser: 'runner', askAssignee: 'Alex', repos: {}, models: { lead: 'a', review: 'b' }, worktreeRoot: '/tmp' } as unknown as Config;

/** A fake Linear: ALE-1 is issue-1, each upload gets its own storage and asset URL, and storage keeps what it is sent. */
function fakeLinear(o: { putStatus?: number } = {}) {
  const stored = new Map<string, { bytes: Buffer; headers: Record<string, string> }>();
  const attached: { issueId: string; title: string; url: string }[] = [];
  const calls: string[] = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    if (url !== 'https://api.linear.app/graphql') {
      calls.push(`PUT ${url}`);
      if (o.putStatus) return new Response('denied', { status: o.putStatus });
      stored.set(url, { bytes: Buffer.from(init.body as Uint8Array), headers: init.headers as Record<string, string> });
      return new Response('');
    }
    const { query, variables } = JSON.parse(init.body as string);
    calls.push(query.split('(')[0]);
    if (query.startsWith('query Issue')) return Response.json({ data: { issue: { id: { 'ALE-1': 'issue-1' }[variables.id as string] } } });
    if (query.startsWith('mutation Upload')) {
      const n = calls.filter((c) => c === 'mutation Upload').length;
      return Response.json({ data: { fileUpload: { uploadFile: { uploadUrl: `https://storage.test/${n}`, assetUrl: `https://uploads.linear.app/org/${n}`, headers: [{ key: 'x-goog-content-length-range', value: `${variables.size},${variables.size}` }] } } } });
    }
    if (query.startsWith('mutation Attach')) {
      attached.push(variables.input);
      return Response.json({ data: { attachmentCreate: { success: true } } });
    }
    throw new Error(`unexpected query ${query}`);
  }) as typeof fetch;
  return { fetchFn, stored, attached, calls };
}

function media() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'proof-media-'));
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  const mp4 = Buffer.from('\0\0\0\x18ftypmp42 clip bytes', 'latin1');
  writeFileSync(path.join(dir, 'after.png'), png);
  writeFileSync(path.join(dir, 'demo.mp4'), mp4);
  return { dir, png, mp4 };
}

test('uploads each file to Linear, attaches it to the ticket, and prints a body line and a fetch command that sends the runner token', async () => {
  const { dir, png, mp4 } = media();
  const linear = fakeLinear();

  const out = await proofMedia(['ALE-1', path.join(dir, 'after.png'), path.join(dir, 'demo.mp4')], { config, fetchFn: linear.fetchFn });

  assert.deepEqual(linear.stored.get('https://storage.test/1')?.bytes, png);
  assert.equal(linear.stored.get('https://storage.test/1')?.headers['Content-Type'], 'image/png');
  assert.equal(linear.stored.get('https://storage.test/1')?.headers['x-goog-content-length-range'], `${png.length},${png.length}`);
  assert.deepEqual(linear.stored.get('https://storage.test/2')?.bytes, mp4);
  assert.equal(linear.stored.get('https://storage.test/2')?.headers['Content-Type'], 'video/mp4');
  assert.deepEqual(linear.attached, [
    { issueId: 'issue-1', title: 'after.png', url: 'https://uploads.linear.app/org/1' },
    { issueId: 'issue-1', title: 'demo.mp4', url: 'https://uploads.linear.app/org/2' },
  ]);
  assert.equal(out, [
    '![after.png](https://uploads.linear.app/org/1)',
    `f=$(mktemp) && curl -sS -H "Authorization: Bearer $(echo token)" -o "$f" -w '%{http_code}\\n' https://uploads.linear.app/org/1 && file "$f"`,
    '[demo.mp4](https://uploads.linear.app/org/2)',
    `f=$(mktemp) && curl -sS -H "Authorization: Bearer $(echo token)" -o "$f" -w '%{http_code}\\n' https://uploads.linear.app/org/2 && file "$f"`,
  ].join('\n'));
});

test('a missing file uploads nothing', async () => {
  const { dir } = media();
  const linear = fakeLinear();

  await assert.rejects(proofMedia(['ALE-1', path.join(dir, 'after.png'), path.join(dir, 'gone.mp4')], { config, fetchFn: linear.fetchFn }), { code: 'ENOENT' });
  assert.deepEqual(linear.calls, []);
});

test('an upload storage refuses is not attached to the ticket', async () => {
  const { dir } = media();
  const linear = fakeLinear({ putStatus: 403 });

  await assert.rejects(proofMedia(['ALE-1', path.join(dir, 'after.png')], { config, fetchFn: linear.fetchFn }));
  assert.deepEqual(linear.attached, []);
});
