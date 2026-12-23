import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { proofMedia } from './proof-media.ts';
import type { Config } from './runner.ts';

const config = {
  linearTokenCommand: 'echo token',
  team: 'ALE',
  runnerUser: 'runner',
  askAssignee: 'Alex',
  repos: {},
  models: { lead: 'a', review: 'b' },
  worktreeRoot: '/tmp',
} as unknown as Config;

type GraphQL = {
  query: string;
  variables: { id: string; size: number; input: { issueId: string; title: string; url: string } };
};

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
    const { query, variables } = (await new Response(init.body).json()) as GraphQL;
    calls.push(query.split('(')[0]!);
    if (query.startsWith('query Issue'))
      return Response.json({ data: { issue: { id: { 'ALE-1': 'issue-1' }[variables.id] } } });
    if (query.startsWith('mutation Upload')) {
      const n = calls.filter((c) => c === 'mutation Upload').length;
      return Response.json({
        data: {
          fileUpload: {
            uploadFile: {
              uploadUrl: `https://storage.test/${n}`,
              assetUrl: `https://uploads.linear.app/org/${n}`,
              headers: [{ key: 'x-goog-content-length-range', value: `${variables.size},${variables.size}` }],
            },
          },
        },
      });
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

test('uploads each file to Linear, attaches it to the ticket, and prints a body line for each', async () => {
  const { dir, png, mp4 } = media();
  const linear = fakeLinear();

  const out = await proofMedia(['ALE-1', path.join(dir, 'after.png'), path.join(dir, 'demo.mp4')], {
    config,
    fetchFn: linear.fetchFn,
  });

  assert.deepEqual(linear.stored.get('https://storage.test/1')?.bytes, png);
  assert.equal(linear.stored.get('https://storage.test/1')?.headers['Content-Type'], 'image/png');
  assert.equal(
    linear.stored.get('https://storage.test/1')?.headers['x-goog-content-length-range'],
    `${png.length},${png.length}`,
  );
  assert.deepEqual(linear.stored.get('https://storage.test/2')?.bytes, mp4);
  assert.equal(linear.stored.get('https://storage.test/2')?.headers['Content-Type'], 'video/mp4');
  assert.deepEqual(linear.attached, [
    { issueId: 'issue-1', title: 'after.png', url: 'https://uploads.linear.app/org/1' },
    { issueId: 'issue-1', title: 'demo.mp4', url: 'https://uploads.linear.app/org/2' },
  ]);
  assert.equal(
    out,
    ['![after.png](https://uploads.linear.app/org/1)', '[demo.mp4](https://uploads.linear.app/org/2)'].join('\n'),
  );
});

test('a missing file uploads nothing', async () => {
  const { dir } = media();
  const linear = fakeLinear();

  await assert.rejects(
    proofMedia(['ALE-1', path.join(dir, 'after.png'), path.join(dir, 'gone.mp4')], { config, fetchFn: linear.fetchFn }),
    { code: 'ENOENT' },
  );
  assert.deepEqual(linear.calls, []);
});

test('an upload storage refuses is not attached to the ticket', async () => {
  const { dir } = media();
  const linear = fakeLinear({ putStatus: 403 });

  await assert.rejects(proofMedia(['ALE-1', path.join(dir, 'after.png')], { config, fetchFn: linear.fetchFn }));
  assert.deepEqual(linear.attached, []);
});

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);
const MP4 = Buffer.from('\0\0\0\x18ftypmp42\0\0\0\0mp42isom', 'latin1');

/** Runs `proof-media fetch` on a PR with this body, against a Linear that serves after.png and demo.mp4 to the runner's token alone. */
function fetchFrom(body: string) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'proof-media-fetch-'));
  const file = (name: string, content: string, mode = 0o644) => {
    writeFileSync(path.join(dir, name), content, { mode });
    return path.join(dir, name);
  };
  file('body', body);
  file(
    'gh',
    `#!/bin/sh\n[ "$*" = "pr view https://github.com/acme/widget/pull/7 --json body --jq .body" ] && cat '${dir}/body'\n`,
    0o755,
  );
  const linear = file(
    'linear.mjs',
    `
    const uploads = {
      'https://uploads.linear.app/org/a/1': ['after.png', '${PNG.toString('base64')}'],
      'https://uploads.linear.app/org/b/2': ['demo.mp4', '${MP4.toString('base64')}'],
    };
    globalThis.fetch = async (url, init) => {
      if (init?.headers?.Authorization !== 'Bearer token') return new Response('', { status: 401 });
      if (!uploads[url]) return new Response('', { status: 404 });
      const [name, bytes] = uploads[url];
      return new Response(Buffer.from(bytes, 'base64'), { headers: { 'Content-Disposition': \`inline; filename="\${name}"\` } });
    };`,
  );
  const result = spawnSync(
    path.join(import.meta.dirname, 'proof-media'),
    ['fetch', 'https://github.com/acme/widget/pull/7'],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        NODE_OPTIONS: `--import=${linear}`,
        JOB_RUNNER_CONFIG: file('config.json', JSON.stringify(config)),
      },
    },
  );
  return {
    ...result,
    lines: result.stdout
      .trimEnd()
      .split('\n')
      .map((line) => line.split('  ')),
  };
}

test('fetch downloads each Linear upload a PR body links once, an image and an MP4, whatever the case of the host and the Markdown around it, and prints its status, path and type', () => {
  const { status, stderr, lines } = fetchFrom(
    [
      '![the page after](https://uploads.linear.app/org/a/1)',
      'Video (12 s): [demo.mp4](https://Uploads.Linear.App/org/b/2).',
      '|https://uploads.linear.app/org/a/1|PNG|',
      '_https://uploads.linear.app/org/a/1_, **https://uploads.linear.app/org/a/1?signature=x**',
      '[ticket](https://linear.app/acme/issue/ALE-1)',
    ].join('\n'),
  );

  assert.equal(status, 0, stderr);
  assert.deepEqual(
    lines.map(([code, file]) => [code, path.basename(file!)]),
    [
      ['200', '1-after.png'],
      ['200', '2-demo.mp4'],
    ],
  );
  assert.match(lines[0]![2]!, /^PNG image data/);
  assert.match(lines[1]![2]!, /MP4/);
  assert.deepEqual(readFileSync(lines[0]![1]!), PNG);
  assert.deepEqual(readFileSync(lines[1]![1]!), MP4);
});

test('fetch exits nonzero and names the link that did not download, and still downloads the rest', () => {
  const { status, lines } = fetchFrom(
    '![gone](https://uploads.linear.app/org/gone/9)\n[demo.mp4](https://uploads.linear.app/org/b/2)',
  );

  assert.equal(status, 1);
  assert.deepEqual(lines[0], ['FAILED', 'https://uploads.linear.app/org/gone/9', 'HTTP 404']);
  assert.deepEqual(readFileSync(lines[1]![1]!), MP4);
});

test('fetch says so when a PR body links no Linear upload', () => {
  const { status, stdout } = fetchFrom('No screen changed.');

  assert.equal(status, 0);
  assert.equal(stdout, 'no uploads.linear.app links in the body of https://github.com/acme/widget/pull/7\n');
});
