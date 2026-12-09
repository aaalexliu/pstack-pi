import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const PROOF_MEDIA = path.join(import.meta.dirname, 'proof-media');
const GITHUB = 'https://github.com/acme/widget.git';

/** A checkout whose origin reads as GitHub's acme/widget but pushes to a local bare repo, with a staged and an unstaged change. */
function setup() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'proof-media-'));
  const remote = path.join(dir, 'remote.git');
  const work = path.join(dir, 'work');
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git(dir, 'init', '-q', '--bare', remote);
  git(dir, 'init', '-q', work);
  git(work, 'config', 'user.name', 'Lead');
  git(work, 'config', 'user.email', 'lead@example.com');
  git(work, 'remote', 'add', 'origin', GITHUB);
  git(work, 'config', `url.${remote}.pushInsteadOf`, GITHUB);
  writeFileSync(path.join(work, 'README.md'), 'one\n');
  git(work, 'add', 'README.md');
  git(work, 'commit', '-q', '-m', 'one');
  writeFileSync(path.join(work, 'README.md'), 'two\n');
  writeFileSync(path.join(work, 'staged.txt'), 'staged\n');
  git(work, 'add', 'staged.txt');
  mkdirSync(path.join(work, 'evidence'));
  const state = () => [git(work, 'rev-parse', 'HEAD'), git(work, 'status', '--porcelain'), git(work, 'diff', '--cached')];
  const run = (cwd: string, ...args: string[]) => spawnSync(PROOF_MEDIA, args, { cwd, encoding: 'utf8' });
  return { git, remote, work, state, run };
}

test('pushes the files as one commit to refs/proof/KEY/<commit>, prints a body line and a fetch command for each, and leaves the checkout as it was', () => {
  const { git, remote, work, state, run } = setup();
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  const mp4 = Buffer.from('\0\0\0\x18ftypmp42 clip bytes', 'latin1');
  writeFileSync(path.join(work, 'evidence', 'after.png'), png);
  writeFileSync(path.join(work, 'evidence', 'demo.mp4'), mp4);
  const before = state();

  const result = run(path.join(work, 'evidence'), 'ALE-1', 'after.png', 'demo.mp4');
  assert.equal(result.status, 0, result.stderr);

  const refs = git(remote, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/proof').split('\n');
  assert.equal(refs.length, 1);
  const [ref, commit] = refs[0].split(' ');
  assert.equal(ref, `refs/proof/ALE-1/${commit}`);
  assert.equal(git(remote, 'ls-tree', '--name-only', commit), 'after.png\ndemo.mp4');
  assert.deepEqual(execFileSync('git', ['cat-file', 'blob', `${commit}:after.png`], { cwd: remote }), png);
  assert.deepEqual(execFileSync('git', ['cat-file', 'blob', `${commit}:demo.mp4`], { cwd: remote }), mp4);
  assert.equal(result.stdout, [
    `![after.png](https://github.com/acme/widget/blob/${commit}/after.png?raw=true)`,
    `f=$(mktemp) && curl -sS -H "Authorization: token $(gh auth token)" -o "$f" -w '%{http_code}\\n' https://raw.githubusercontent.com/acme/widget/${commit}/after.png && file "$f"`,
    `[demo.mp4](https://github.com/acme/widget/blob/${commit}/demo.mp4?raw=true)`,
    `f=$(mktemp) && curl -sS -H "Authorization: token $(gh auth token)" -o "$f" -w '%{http_code}\\n' https://raw.githubusercontent.com/acme/widget/${commit}/demo.mp4 && file "$f"`,
    '',
  ].join('\n'));
  assert.deepEqual(state(), before);
});

test('a second push for the same key gets its own ref, so the first link still resolves', () => {
  const { git, remote, work, run } = setup();
  writeFileSync(path.join(work, 'evidence', 'shot.png'), 'first');
  assert.equal(run(work, 'ALE-1', 'evidence/shot.png').status, 0);
  writeFileSync(path.join(work, 'evidence', 'shot.png'), 'second');
  assert.equal(run(work, 'ALE-1', 'evidence/shot.png').status, 0);

  const commits = git(remote, 'for-each-ref', '--format=%(objectname)', 'refs/proof/ALE-1').split('\n');
  assert.equal(commits.length, 2);
  assert.deepEqual(commits.map((commit) => git(remote, 'cat-file', 'blob', `${commit}:shot.png`)).sort(), ['first', 'second']);
});

test('refuses an origin that is not on GitHub and pushes nothing', () => {
  const { git, remote, work, run } = setup();
  git(work, 'remote', 'set-url', 'origin', remote);
  writeFileSync(path.join(work, 'evidence', 'shot.png'), 'shot');

  const result = run(work, 'ALE-1', 'evidence/shot.png');
  assert.equal(result.status, 65);
  assert.equal(git(remote, 'for-each-ref', 'refs/proof'), '');
});
