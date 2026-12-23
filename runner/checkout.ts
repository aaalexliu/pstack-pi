import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { Config, Repo } from './runner.ts';

/**
 * Copy-on-write checkouts. Each one is a whole repo with its own `.git`, so no two leads share a stash, branches or
 * config, as linked worktrees of one repo do. The runner README's "Checkouts" section explains the design.
 */

const exec = promisify(execFile);

/** Runs a command in `cwd` and returns its stdout, or throws with the command and the tail of its output. */
async function must(cmd: string, args: string[], cwd: string): Promise<string> {
  try {
    return (await exec(cmd, args, { cwd, maxBuffer: 64 * 1024 * 1024 })).stdout.trim();
  } catch (error) {
    const e = error as { code?: number | string; stdout?: string; stderr?: string };
    // eslint-disable-next-line preserve-caught-error
    throw new Error(
      `${path.basename(cmd)} ${args[0]} exited ${e.code}:\n${`${e.stdout ?? ''}${e.stderr ?? ''}`.trimEnd().split('\n').slice(-20).join('\n')}`,
    );
  }
}
const succeeds = (cmd: string, args: string[], cwd: string) =>
  must(cmd, args, cwd).then(
    () => true,
    () => false,
  );

/** While this file exists, the runner and leads make linked worktrees instead of copies. It holds the link to the ticket that says why. */
export const copyOff = (config: Pick<Config, 'worktreeRoot'>) => path.join(config.worktreeRoot, 'copy-on-write-off');

/**
 * Whether copies are off: `copy-on-write-off` exists and names a ticket that is not Done or Canceled, or names none, or
 * Linear could not say. Once every ticket it names is closed, it deletes the file, so copies come back without anyone
 * having to remember to (ALE-1064). A ticket's state alone counts, since a ticket filed by hand may not be delegated to the runner.
 */
export async function copiesOff(
  config: Pick<Config, 'worktreeRoot'>,
  closed: (key: string) => Promise<boolean>,
): Promise<boolean> {
  const file = copyOff(config);
  if (!existsSync(file)) return false;
  const text = readFileSync(file, 'utf8');
  const keys = [...new Set(text.match(/\b[A-Z][A-Z0-9]*-[1-9]\d*\b/g))];
  if (!keys.length) return true;
  for (const key of keys) {
    const done = await closed(key).catch((error) => {
      console.error(`${file} names ${key}, and Linear could not say if it is closed, so copies stay off`, error);
      return false;
    });
    if (!done) return true;
  }
  // A lead may write a new reason while Linear answers: check that one instead. A reason written between this read and
  // the delete is lost, as one written just after a start found no file always was. That costs one copy attempt at most:
  // a copy that fails falls back to a linked worktree, and its lead hears to write the file again.
  if (existsSync(file) && readFileSync(file, 'utf8') !== text) return copiesOff(config, closed);
  rmSync(file, { force: true });
  console.log(`Deleted ${file}: ${keys.join(', ')} closed, so copies are on again`);
  return false;
}

/** Whether a `package-lock.json` anywhere in the repo differs between two commits, so installed dependencies are stale. */
const locksChanged = async (dir: string, from: string, to: string) =>
  !(await succeeds('git', ['diff', '--quiet', from, to, '--', ':(glob)**/package-lock.json'], dir));

/**
 * Keeps the repo's seed, the checkout every ticket's copy starts from, at `origin/<base>` with its dependencies installed.
 * It is a clone with its own `.git` and the repo's `origin`, and no lead works in it. It runs `npm ci` when it has no
 * `node_modules` or the new commit changed a lockfile, and drops a half-made `node_modules` so the next start retries.
 */
export async function refreshSeed(repo: Repo, seed: string) {
  const origin = await must('git', ['remote', 'get-url', 'origin'], repo.path);
  // A seed with another origin, as after a config change, is not this repo's: make it again.
  if (
    !existsSync(path.join(seed, '.git')) ||
    (await must('git', ['remote', 'get-url', 'origin'], seed).catch(() => '')) !== origin
  ) {
    rmSync(seed, { recursive: true, force: true });
    mkdirSync(path.dirname(seed), { recursive: true });
    await must(
      'git',
      ['clone', '-q', '--no-checkout', '--single-branch', '--branch', repo.base, repo.path, seed],
      path.dirname(seed),
    );
    await must('git', ['config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*'], seed);
    await must('git', ['remote', 'set-url', 'origin', origin], seed);
  }
  // A fetch starts `git maintenance run --auto`, which by default outlives it and holds lock files in `.git` that a copy
  // can list and then miss (ALE-901). Run it to the end instead; copies keep this, so a lead's checkout is safe to copy too.
  await must('git', ['config', 'maintenance.autoDetach', 'false'], seed);
  const from = await must('git', ['rev-parse', 'HEAD'], seed);
  await must('git', ['fetch', '-q', 'origin', repo.base], seed);
  await must('git', ['checkout', '-q', '-f', '--detach', `origin/${repo.base}`], seed);
  await succeeds('git', ['branch', '-q', '-D', repo.base], seed);
  const modules = path.join(seed, 'node_modules');
  if (
    !existsSync(path.join(seed, 'package-lock.json')) ||
    (existsSync(modules) && !(await locksChanged(seed, from, 'HEAD')))
  )
    return;
  try {
    await must('npm', ['ci', '--no-audit', '--no-fund'], seed);
  } catch (error) {
    rmSync(modules, { recursive: true, force: true });
    throw error;
  }
}

/**
 * Makes `dir` a copy-on-write copy of the checkout `src` (APFS `clonefile` on a Mac; a reflink or full copy elsewhere), on
 * `branch` from `origin/<branch>` once pushed, else from `origin/<base>`. It reruns `npm ci` only when that changed a lockfile.
 */
export async function copyCheckout(src: string, dir: string, branch: string, base: string) {
  mkdirSync(path.dirname(dir), { recursive: true });
  await must(
    'cp',
    process.platform === 'darwin' ? ['-c', '-R', src, dir] : ['-R', '--reflink=auto', src, dir],
    path.dirname(dir),
  );
  rmSync(path.join(dir, '.runner'), { recursive: true, force: true });
  const from = await must('git', ['rev-parse', 'HEAD'], dir);
  await must('git', ['fetch', '-q', 'origin', base], dir);
  const pushed = await succeeds(
    'git',
    ['fetch', '-q', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`],
    dir,
  );
  await must('git', ['checkout', '-q', '-f', '-B', branch, `origin/${pushed ? branch : base}`], dir);
  await must('git', ['clean', '-q', '-f', '-d'], dir);
  // The source's stash came along in `.git`; a pop here must never apply its changes.
  await must('git', ['stash', 'clear'], dir);
  if (existsSync(path.join(dir, 'node_modules')) && (await locksChanged(dir, from, 'HEAD')))
    await must('npm', ['ci', '--no-audit', '--no-fund'], dir);
}
