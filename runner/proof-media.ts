#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { configFile, loadConfig, type Config } from './config.ts';
import { linearClient } from './linear.ts';

const USAGE = 'usage: proof-media KEY FILE...\n       proof-media fetch PR_URL';
class Usage extends Error {}
const CONTENT_TYPE_BY_EXTENSION: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
};

const PICTURES = 'refs/proof/pictures';
const PICTURES_README = {
  path: 'README.md',
  mode: '100644',
  type: 'blob',
  content:
    "Pictures that this repo's open pull requests show. Each folder is named for a pull request's branch. pstack-pi's runner/proof-media writes them.\n",
};
type Media = { name: string; bytes: Buffer; contentType: string };
type TreeEntry = { path: string; mode: string; type: string; sha: string | null };
type PictureRepo = { node_id: string; private: boolean; full_name: string };

function ghApi<T>(cwd: string, args: string[], input?: object): T {
  const out = execFileSync('gh', ['api', ...args, ...(input ? ['--input', '-'] : [])], {
    cwd,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    input: input ? JSON.stringify(input) : '',
  });
  return JSON.parse(out) as T;
}

const pictureRepo = (cwd: string) => ghApi<PictureRepo>(cwd, ['repos/{owner}/{repo}']);

const lastPictureCommit = (cwd: string) =>
  ghApi<{ ref: string; object: { sha: string } }[]>(cwd, [
    PICTURES.replace('refs/', 'repos/{owner}/{repo}/git/matching-refs/'),
  ]).find(({ ref }) => ref === PICTURES)?.object.sha;

const createObject = (cwd: string, kind: 'blobs' | 'trees' | 'commits', input: object) =>
  ghApi<{ sha: string }>(cwd, [`repos/{owner}/{repo}/git/${kind}`], input).sha;

function commitPictures(cwd: string, message: string, entriesOn: (parent?: string) => TreeEntry[]): string {
  const { node_id: id } = pictureRepo(cwd);
  for (let tries = 1; ; tries += 1) {
    const parent = lastPictureCommit(cwd);
    const entries = entriesOn(parent);
    if (!entries.length && parent) return parent;
    const tree = createObject(cwd, 'trees', {
      ...(parent ? { base_tree: parent } : {}),
      tree: [PICTURES_README, ...entries],
    });
    const commit = createObject(cwd, 'commits', { message, tree, parents: parent ? [parent] : [] });
    const update = { name: PICTURES, beforeOid: parent ?? '0'.repeat(40), afterOid: commit };
    try {
      ghApi(cwd, ['graphql'], {
        query:
          'mutation($id: ID!, $update: RefUpdate!) { updateRefs(input: { repositoryId: $id, refUpdates: [$update] }) { clientMutationId } }',
        variables: { id, update },
      });
      return commit;
    } catch (error) {
      if (tries === 5) throw error;
    }
  }
}

function putPicturesOnGitHub(cwd: string, media: Media[]): Map<Media, string> {
  const pictures = media.filter((m) => m.contentType.startsWith('image/'));
  if (!pictures.length) return new Map();
  const repo = pictureRepo(cwd);
  if (!repo.private) return new Map();
  const branch = execFileSync('git', ['branch', '--show-current'], { cwd, encoding: 'utf8' }).trim();
  if (!branch) throw new Error(`${cwd} has no branch checked out; run this where the PR's branch is checked out`);
  const placed = pictures.map((picture) => {
    const unique = createHash('sha256').update(picture.bytes).digest('hex').slice(0, 8);
    const sha = createObject(cwd, 'blobs', { content: picture.bytes.toString('base64'), encoding: 'base64' });
    return { picture, sha, path: `${branch}/${unique}-${picture.name.replace(/[^\w.-]/g, '_')}` };
  });
  const commit = commitPictures(cwd, `Pictures for ${branch}`, () =>
    placed.map(({ sha, path }) => ({ path, mode: '100644', type: 'blob', sha })),
  );
  return new Map(
    placed.map(({ picture, path }) => [
      picture,
      `https://github.com/${repo.full_name}/blob/${commit}/${path.split('/').map(encodeURIComponent).join('/')}?raw=true`,
    ]),
  );
}

export function deleteClosedPictures(cwd: string): string[] {
  const origin = execFileSync('git', ['remote', 'get-url', 'origin'], { cwd, encoding: 'utf8' });
  if (!origin.includes('github.com') || !lastPictureCommit(cwd)) return [];
  const closed = new Map<string, boolean>();
  const isClosed = (branch: string) => {
    const known = closed.get(branch);
    if (known !== undefined) return known;
    const list = ['pr', 'list', '--head', branch, '--state', 'all', '--json', 'state'];
    const prs = JSON.parse(execFileSync('gh', list, { cwd, encoding: 'utf8' })) as { state: string }[];
    const allClosed = prs.length > 0 && prs.every((pr) => pr.state !== 'OPEN');
    closed.set(branch, allClosed);
    return allClosed;
  };
  commitPictures(cwd, 'Delete the pictures of closed PRs', (parent) =>
    ghApi<{ tree: TreeEntry[] }>(cwd, [`repos/{owner}/{repo}/git/trees/${parent}?recursive=1`])
      .tree.filter(({ type, path: file }) => type === 'blob' && file.includes('/') && isClosed(path.dirname(file)))
      .map(({ path, mode, type }) => ({ path, mode, type, sha: null })),
  );
  return [...closed].flatMap(([branch, allClosed]) => (allClosed ? [branch] : []));
}

type Upload = { uploadFile: { uploadUrl: string; assetUrl: string; headers: { key: string; value: string }[] } };

export async function proofMedia(
  argv: string[],
  o: { config?: Config; fetchFn?: typeof fetch; cwd?: string } = {},
): Promise<string> {
  const [key, ...files] = argv;
  if (!key || !/^[A-Za-z0-9-]+$/.test(key) || !files.length) throw new Usage(USAGE);
  const media = files.map((file): Media => ({
    name: path.basename(file),
    bytes: readFileSync(file),
    contentType: CONTENT_TYPE_BY_EXTENSION[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
  }));
  const config = o.config ?? loadConfig(configFile());
  const fetchFn = o.fetchFn ?? fetch;
  const linear = linearClient(config, fetchFn);
  const { issue } = await linear.gql<{ issue: { id: string } }>('query Issue($id: String!) { issue(id: $id) { id } }', {
    id: key,
  });
  const onGitHub = putPicturesOnGitHub(o.cwd ?? process.cwd(), media);
  const prBody: string[] = [];
  const linearComment: string[] = [];
  for (const file of media) {
    const { name, bytes, contentType } = file;
    const { fileUpload } = await linear.gql<{ fileUpload: Upload }>(
      'mutation Upload($contentType: String!, $filename: String!, $size: Int!) { fileUpload(contentType: $contentType, filename: $filename, size: $size) { uploadFile { uploadUrl assetUrl headers { key value } } } }',
      { contentType, filename: name, size: bytes.length },
    );
    const { uploadUrl, assetUrl, headers } = fileUpload.uploadFile;
    const put = await fetchFn(uploadUrl, {
      method: 'PUT',
      headers: {
        'Content-Type': contentType,
        'Cache-Control': 'public, max-age=31536000',
        ...Object.fromEntries(headers.map((h) => [h.key, h.value])),
      },
      body: bytes,
    });
    if (!put.ok) throw new Error(`uploading ${name} got HTTP ${put.status}: ${await put.text()}`);
    await linear.gql(
      'mutation Attach($input: AttachmentCreateInput!) { attachmentCreate(input: $input) { success } }',
      { input: { issueId: issue.id, title: name, url: assetUrl } },
    );
    const link = `[${name}](${assetUrl})`;
    const picture = onGitHub.get(file);
    prBody.push(picture ? `![${name}](${picture})` : link);
    linearComment.push(contentType.startsWith('image/') ? `!${link}` : link);
  }
  return ['In the PR body:', ...prBody, '', 'In a Linear comment:', ...linearComment].join('\n');
}

const PROOF_LINK =
  /https:\/\/(?:uploads\.linear\.app\/[\w./%-]*[a-z0-9]|github\.com\/[\w.-]+\/[\w.-]+\/blob\/[0-9a-f]{40}\/[\w./%-]+\?raw=true)/gi;

async function download(link: string, token: string): Promise<{ uploadedAs: string; bytes: Buffer; status: number }> {
  const picture = link.match(/^https:\/\/github\.com\/([^/]+\/[^/]+)\/blob\/([0-9a-f]{40})\/(.+)\?raw=true$/);
  const res = picture
    ? await fetch(
        execFileSync(
          'gh',
          ['api', `repos/${picture[1]}/contents/${picture[3]}?ref=${picture[2]}`, '--jq', '.download_url'],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
        ).trim(),
      )
    : await fetch(link, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const uploadedAs = picture
    ? path.basename(picture[3]!)
    : (res.headers.get('Content-Disposition')?.match(/filename="([^"]+)"/)?.[1] ?? 'proof');
  return { uploadedAs, bytes: Buffer.from(await res.arrayBuffer()), status: res.status };
}

async function fetchProof(argv: string[]): Promise<void> {
  const [prUrl = ''] = argv;
  if (argv.length !== 1 || !/^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+$/.test(prUrl)) throw new Usage(USAGE);
  const body = execFileSync('gh', ['pr', 'view', prUrl, '--json', 'body', '--jq', '.body'], { encoding: 'utf8' });
  const links = [...new Set((body.match(PROOF_LINK) ?? []).map((link) => new URL(link).href))];
  if (!links.length) {
    console.log(`no proof links in the body of ${prUrl}`);
    return;
  }
  const token = execFileSync('/bin/sh', ['-c', loadConfig(configFile()).linearTokenCommand], {
    encoding: 'utf8',
  }).trim();
  const dir = mkdtempSync(path.join(os.tmpdir(), 'proof-media-'));
  let failed = 0;
  for (const [i, link] of links.entries()) {
    try {
      const { uploadedAs, bytes, status } = await download(link, token);
      const file = path.join(dir, `${i + 1}-${uploadedAs.replace(/[^\w.-]/g, '_')}`);
      writeFileSync(file, bytes);
      console.log(`${status}  ${file}  ${execFileSync('file', ['-b', file], { encoding: 'utf8' }).trim()}`);
    } catch (error) {
      failed += 1;
      const why = error instanceof Error ? error.message : String(error);
      console.log(`FAILED  ${link}  ${why.trim().split('\n').at(-1)}`);
    }
  }
  if (failed) throw new Error(`${failed} of ${links.length} links did not download`);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const argv = process.argv.slice(2);
    if (argv[0] === 'fetch') await fetchProof(argv.slice(1));
    else console.log(await proofMedia(argv));
  } catch (error) {
    console.error(
      error instanceof Usage ? error.message : `proof-media: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = error instanceof Usage ? 64 : 1;
  }
}
