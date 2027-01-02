import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fakeGitHub } from '../tests/fake-github.ts';
import { proofMedia } from './proof-media.ts';
import type { Config } from './config.ts';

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

const pictureLink = (out: string) => {
  const link = out.match(
    /^In the PR body:\n!\[after\.png\]\(https:\/\/github\.com\/acme\/widget\/blob\/([0-9a-f]{40})\/(\S+)\?raw=true\)$/m,
  );
  assert.ok(link, `the PR body line shows the picture from GitHub:\n${out}`);
  return { commit: link[1]!, file: link[2]! };
};

test("in a private repo, a picture also goes to GitHub in the folder of the PR's branch, and the PR body line shows it from there", async (t) => {
  const github = fakeGitHub(t);
  const { dir, png } = media();
  const linear = fakeLinear();

  const out = await proofMedia(['ALE-1', path.join(dir, 'after.png'), path.join(dir, 'demo.mp4')], {
    config,
    fetchFn: linear.fetchFn,
    cwd: github.checkout,
  });

  const { commit, file } = pictureLink(out);
  assert.match(file, /^job\/ale-1-fix\/[\w.-]*after\.png$/);
  assert.equal(github.filesAt(commit)[file], png.toString('base64'));
  assert.deepEqual(
    Object.keys(github.pictures()).filter((name) => name.includes('/')),
    [file],
    'the video stays off GitHub',
  );
  assert.equal(
    out.split('\n').slice(2).join('\n'),
    [
      '[demo.mp4](https://uploads.linear.app/org/2)',
      '',
      'In a Linear comment:',
      '![after.png](https://uploads.linear.app/org/1)',
      '[demo.mp4](https://uploads.linear.app/org/2)',
    ].join('\n'),
  );
  assert.deepEqual(
    linear.attached.map((a) => a.title),
    ['after.png', 'demo.mp4'],
  );
});

test('a later run keeps the pictures of an earlier one', async (t) => {
  const github = fakeGitHub(t);
  const o = { config, cwd: github.checkout };
  const { dir } = media();
  writeFileSync(path.join(dir, 'before.png'), 'the page before');

  const first = await proofMedia(['ALE-1', path.join(dir, 'after.png')], { ...o, fetchFn: fakeLinear().fetchFn });
  await proofMedia(['ALE-1', path.join(dir, 'before.png')], { ...o, fetchFn: fakeLinear().fetchFn });

  const names = Object.keys(github.pictures());
  assert.ok(names.includes(pictureLink(first).file));
  assert.ok(names.some((name) => name.endsWith('before.png')));
});

test('two pictures with one name both show, and so do the pictures of a lead that writes at the same moment', async (t) => {
  const github = fakeGitHub(t, { rival: { 'job/ale-2-other/before.png': 'rival' } });
  const [one, two] = [media(), media()];
  writeFileSync(path.join(two.dir, 'after.png'), 'another picture');

  const out = await proofMedia(['ALE-1', path.join(one.dir, 'after.png'), path.join(two.dir, 'after.png')], {
    config,
    fetchFn: fakeLinear().fetchFn,
    cwd: github.checkout,
  });

  const shown = [...out.matchAll(/blob\/([0-9a-f]{40})\/(\S+)\?raw=true/g)].map((m) => github.filesAt(m[1]!)[m[2]!]);
  assert.deepEqual(shown, [one.png.toString('base64'), Buffer.from('another picture').toString('base64')]);
  assert.equal(
    github.pictures()['job/ale-2-other/before.png'],
    Buffer.from('rival').toString('base64'),
    "the other lead's picture is still there",
  );
});

test('in a public repo, no picture goes to GitHub, and the PR body line is a plain link', async (t) => {
  const github = fakeGitHub(t, { isPrivate: false });
  const { dir } = media();

  const out = await proofMedia(['ALE-1', path.join(dir, 'after.png')], {
    config,
    fetchFn: fakeLinear().fetchFn,
    cwd: github.checkout,
  });

  assert.ok(github.untouched());
  assert.equal(
    out,
    [
      'In the PR body:',
      '[after.png](https://uploads.linear.app/org/1)',
      '',
      'In a Linear comment:',
      '![after.png](https://uploads.linear.app/org/1)',
    ].join('\n'),
  );
});

test('uploads each file to Linear with its type and attaches it to the ticket', async (t) => {
  const { checkout: cwd } = fakeGitHub(t);
  const { dir, png, mp4 } = media();
  const linear = fakeLinear();

  await proofMedia(['ALE-1', path.join(dir, 'after.png'), path.join(dir, 'demo.mp4')], {
    config,
    fetchFn: linear.fetchFn,
    cwd,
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
});

test('a missing file uploads nothing', async (t) => {
  const github = fakeGitHub(t);
  const { dir } = media();
  const linear = fakeLinear();

  await assert.rejects(
    proofMedia(['ALE-1', path.join(dir, 'after.png'), path.join(dir, 'gone.mp4')], {
      config,
      fetchFn: linear.fetchFn,
      cwd: github.checkout,
    }),
    { code: 'ENOENT' },
  );
  assert.deepEqual(linear.calls, []);
  assert.ok(github.untouched());
});

test('an upload storage refuses is not attached to the ticket', async (t) => {
  const { checkout: cwd } = fakeGitHub(t);
  const { dir } = media();
  const linear = fakeLinear({ putStatus: 403 });

  await assert.rejects(
    proofMedia(['ALE-1', path.join(dir, 'after.png')], { config, fetchFn: linear.fetchFn, cwd }),
    /HTTP 403/,
  );
  assert.deepEqual(linear.attached, []);
});

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);
const MP4 = Buffer.from('\0\0\0\x18ftypmp42\0\0\0\0mp42isom', 'latin1');

const COMMIT = 'c'.repeat(40);

function fetchFrom(body: string) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'proof-media-fetch-'));
  const file = (name: string, content: string, mode = 0o644) => {
    writeFileSync(path.join(dir, name), content, { mode });
    return path.join(dir, name);
  };
  file('body', body);
  file(
    'gh',
    `#!/bin/sh
case "$*" in
  "pr view https://github.com/acme/widget/pull/7 --json body --jq .body") cat '${dir}/body' ;;
  "api repos/acme/widget/contents/job/ale-1-fix/1a2b-after.png?ref=${COMMIT} --jq .download_url") echo 'https://raw.test/after.png?token=x' ;;
  *) echo 'gh: Not Found (HTTP 404)' >&2; exit 1 ;;
esac
`,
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
      if (url === 'https://raw.test/after.png?token=x') return new Response(Buffer.from('${PNG.toString('base64')}', 'base64'));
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

test('fetch downloads a picture the PR body shows from GitHub', () => {
  const { status, stderr, lines } = fetchFrom(
    `| ![after](https://github.com/acme/widget/blob/${COMMIT}/job/ale-1-fix/1a2b-after.png?raw=true) |`,
  );

  assert.equal(status, 0, stderr);
  assert.deepEqual([lines.length, lines[0]![0], path.basename(lines[0]![1]!)], [1, '200', '1-1a2b-after.png']);
  assert.deepEqual(readFileSync(lines[0]![1]!), PNG);
});

test('fetch exits nonzero and names each link that did not download, and still downloads the rest', () => {
  const gone = `https://github.com/acme/widget/blob/${COMMIT}/job/gone.png?raw=true`;
  const { status, lines } = fetchFrom(
    `![gone](https://uploads.linear.app/org/gone/9)\n![gone](${gone})\n[demo.mp4](https://uploads.linear.app/org/b/2)`,
  );

  assert.equal(status, 1);
  assert.deepEqual(lines[0], ['FAILED', 'https://uploads.linear.app/org/gone/9', 'HTTP 404']);
  assert.deepEqual(lines[1]!.slice(0, 2), ['FAILED', gone]);
  assert.deepEqual(readFileSync(lines[2]![1]!), MP4);
});

test('fetch says so when a PR body links no proof', () => {
  const { status, stdout } = fetchFrom('No screen changed.');

  assert.equal(status, 0);
  assert.equal(stdout, 'no proof links in the body of https://github.com/acme/widget/pull/7\n');
});
