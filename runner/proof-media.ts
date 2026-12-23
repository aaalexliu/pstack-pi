#!/usr/bin/env node
// proof-media KEY FILE...
// Uploads proof images and videos to Linear and attaches each to ticket KEY, through the runner's Linear app, so proof
// stays on the ticket and off GitHub. For each file it prints a Markdown line for the PR body.
// proof-media fetch PR_URL
// Downloads every Linear upload the PR body links to a new temp folder, with the runner's Linear token: plain curl gets
// 401 (ALE-1516, tested 2026-12-20). For each link, in body order, it prints the HTTP status, the file's path and its
// type, and exits 1 when any link did not download.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { configFile, linearClient, loadConfig, type Config } from './runner.ts';

const USAGE = 'usage: proof-media KEY FILE...\n       proof-media fetch PR_URL';
class Usage extends Error {}
/** Content types by extension, so Linear serves an image or video as one; anything else goes up as plain bytes. */
const TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
};

type Upload = { uploadFile: { uploadUrl: string; assetUrl: string; headers: { key: string; value: string }[] } };

export async function proofMedia(argv: string[], o: { config?: Config; fetchFn?: typeof fetch } = {}): Promise<string> {
  const [key, ...files] = argv;
  if (!key || !/^[A-Za-z0-9-]+$/.test(key) || !files.length) throw new Usage(USAGE);
  // Read every file before the first upload, so a wrong path uploads nothing.
  const media = files.map((file) => ({ name: path.basename(file), bytes: readFileSync(file) }));
  const config = o.config ?? loadConfig(configFile());
  const fetchFn = o.fetchFn ?? fetch;
  const linear = linearClient(config, fetchFn);
  const { issue } = await linear.gql<{ issue: { id: string } }>('query Issue($id: String!) { issue(id: $id) { id } }', {
    id: key,
  });
  const lines: string[] = [];
  for (const { name, bytes } of media) {
    const contentType = TYPES[path.extname(name).toLowerCase()] ?? 'application/octet-stream';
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
    lines.push(contentType.startsWith('image/') ? `![${name}](${assetUrl})` : `[${name}](${assetUrl})`);
  }
  return lines.join('\n');
}

async function fetchProof(argv: string[]): Promise<void> {
  const [prUrl = ''] = argv;
  if (argv.length !== 1 || !/^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+$/.test(prUrl)) throw new Usage(USAGE);
  const body = execFileSync('gh', ['pr', 'view', prUrl, '--json', 'body', '--jq', '.body'], { encoding: 'utf8' });
  const links = [
    ...new Set(
      (body.match(/https:\/\/uploads\.linear\.app\/[\w./%-]*[a-z0-9]/gi) ?? []).map((link) => new URL(link).href),
    ),
  ];
  if (!links.length) {
    console.log(`no uploads.linear.app links in the body of ${prUrl}`);
    return;
  }
  const token = execFileSync('/bin/sh', ['-c', loadConfig(configFile()).linearTokenCommand], {
    encoding: 'utf8',
  }).trim();
  const dir = mkdtempSync(path.join(os.tmpdir(), 'proof-media-'));
  let failed = 0;
  for (const [i, link] of links.entries()) {
    try {
      const res = await fetch(link, { headers: { Authorization: `Bearer ${token}` } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const uploadedAs = res.headers.get('Content-Disposition')?.match(/filename="([^"]+)"/)?.[1] ?? 'proof';
      const file = path.join(dir, `${i + 1}-${uploadedAs.replace(/[^\w.-]/g, '_')}`);
      writeFileSync(file, Buffer.from(await res.arrayBuffer()));
      console.log(`${res.status}  ${file}  ${execFileSync('file', ['-b', file], { encoding: 'utf8' }).trim()}`);
    } catch (error) {
      failed += 1;
      console.log(`FAILED  ${link}  ${error instanceof Error ? error.message : String(error)}`);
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
