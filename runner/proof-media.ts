#!/usr/bin/env node
// proof-media KEY FILE...
// Uploads proof images and videos to Linear and attaches each to ticket KEY, through the runner's Linear app, so proof
// stays on the ticket and off GitHub. For each file it prints a Markdown line for the PR body and a command that fetches
// the file with the runner's Linear token and prints its HTTP status and type, which a reviewer on this Mac reruns from
// any folder. Uploads need that token: plain curl gets 401 (ALE-1516, tested 2026-12-20).
import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { configFile, linearClient, loadConfig, type Config } from './runner.ts';

const USAGE = 'usage: proof-media KEY FILE...';
class Usage extends Error {}
/** Content types by extension, so Linear serves an image or video as one; anything else goes up as plain bytes. */
const TYPES: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm',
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
  const { issue } = await linear.gql<{ issue: { id: string } }>('query Issue($id: String!) { issue(id: $id) { id } }', { id: key });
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
      headers: { 'Content-Type': contentType, 'Cache-Control': 'public, max-age=31536000', ...Object.fromEntries(headers.map((h) => [h.key, h.value])) },
      body: bytes,
    });
    if (!put.ok) throw new Error(`uploading ${name} got HTTP ${put.status}: ${await put.text()}`);
    await linear.gql('mutation Attach($input: AttachmentCreateInput!) { attachmentCreate(input: $input) { success } }', { input: { issueId: issue.id, title: name, url: assetUrl } });
    lines.push(
      contentType.startsWith('image/') ? `![${name}](${assetUrl})` : `[${name}](${assetUrl})`,
      `f=$(mktemp) && curl -sS -H "Authorization: Bearer $(${config.linearTokenCommand})" -o "$f" -w '%{http_code}\\n' ${assetUrl} && file "$f"`,
    );
  }
  return lines.join('\n');
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    console.log(await proofMedia(process.argv.slice(2)));
  } catch (error) {
    console.error(error instanceof Usage ? error.message : `proof-media: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = error instanceof Usage ? 64 : 1;
  }
}
