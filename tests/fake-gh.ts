import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

type Files = Record<string, string>;
type Entry = { path: string; sha?: string | null; content?: string };
export type GitHub = {
  isPrivate: boolean;
  pictures: string | null;
  rival: Files | null;
  prs: Record<string, ('OPEN' | 'CLOSED' | 'MERGED')[]>;
  blobs: Files;
  trees: Record<string, Files>;
  commits: Record<string, { files: Files; parents: string[] }>;
};

const [stateFile = '', ...args] = process.argv.slice(2);
const github = JSON.parse(readFileSync(stateFile, 'utf8')) as GitHub;

const shaOf = (value: unknown) => createHash('sha1').update(JSON.stringify(value)).digest('hex');
const input = <T>() => JSON.parse(readFileSync(0, 'utf8')) as T;
const base64 = (text: string) => Buffer.from(text).toString('base64');

function refuse(why: string): never {
  console.error(`gh: ${why}`);
  process.exit(1);
}

function addBlob(content: string) {
  github.blobs[shaOf(content)] = content;
  return shaOf(content);
}

function addTree({ base_tree: base, tree }: { base_tree?: string; tree: Entry[] }) {
  const files = { ...(base ? (github.commits[base]?.files ?? refuse('Not Found (HTTP 404)')) : {}) };
  for (const { path, sha, content = '' } of tree) {
    if (sha === null && !files[path]) refuse('Not Found (HTTP 404)');
    else if (sha === null) delete files[path];
    else files[path] = sha ?? addBlob(base64(content));
  }
  if (!Object.keys(files).length) refuse('Not Found (HTTP 404)');
  github.trees[shaOf(files)] = files;
  return shaOf(files);
}

function addCommit(files: Files, parents: string[]) {
  const sha = shaOf([files, parents]);
  github.commits[sha] = { files, parents };
  return sha;
}

function rivalWritesFirst(rival: Files) {
  github.rival = null;
  const added = Object.entries(rival).map(([path, text]) => [path, addBlob(base64(text))]);
  const before = github.pictures ? github.commits[github.pictures]?.files : {};
  const files = { ...before, ...(Object.fromEntries(added) as Files) };
  github.pictures = addCommit(files, github.pictures ? [github.pictures] : []);
}

function updateRef({ name, beforeOid, afterOid }: { name: string; beforeOid: string; afterOid: string }) {
  if (name !== 'refs/proof/pictures') refuse(`unexpected ref ${name}`);
  if (github.rival) rivalWritesFirst(github.rival);
  if (beforeOid === (github.pictures ?? '0'.repeat(40))) github.pictures = afterOid;
  else process.exitCode = 1;
  return { data: { updateRefs: null } };
}

function filesOf(commit: string) {
  const files = github.commits[commit]?.files ?? refuse('Not Found (HTTP 404)');
  return { tree: Object.entries(files).map(([path, sha]) => ({ path, mode: '100644', type: 'blob', sha })) };
}

function answer() {
  const [command, target = ''] = args;
  const head = args.join(' ').match(/^pr list --head (\S+) --state all --json state$/)?.[1];
  if (head) return (github.prs[head] ?? []).map((state) => ({ state }));
  if (command !== 'api') refuse(`unexpected gh ${args.join(' ')}`);
  if (target === 'repos/{owner}/{repo}/git/blobs') return { sha: addBlob(input<{ content: string }>().content) };
  if (target === 'repos/{owner}/{repo}/git/trees') return { sha: addTree(input()) };
  if (target === 'repos/{owner}/{repo}/git/commits') {
    const { tree, parents } = input<{ tree: string; parents: string[] }>();
    return { sha: addCommit(github.trees[tree] ?? refuse('Not Found (HTTP 404)'), parents) };
  }
  if (target === 'repos/{owner}/{repo}')
    return { node_id: 'repo-1', private: github.isPrivate, full_name: 'acme/widget' };
  if (target === 'repos/{owner}/{repo}/git/matching-refs/proof/pictures')
    return github.pictures ? [{ ref: 'refs/proof/pictures', object: { sha: github.pictures } }] : [];
  const commit = target.match(/^repos\/\{owner\}\/\{repo\}\/git\/trees\/([0-9a-f]{40})\?recursive=1$/)?.[1];
  if (commit) return filesOf(commit);
  if (target !== 'graphql') refuse(`unexpected gh ${args.join(' ')}`);
  if (args.includes('--input'))
    return updateRef(input<{ variables: { update: Parameters<typeof updateRef>[0] } }>().variables.update);
  return { data: { repository: { ref: null } } };
}

console.log(JSON.stringify(answer()));
writeFileSync(stateFile, JSON.stringify(github));
