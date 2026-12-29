import { existsSync } from 'node:fs';
import path from 'node:path';
import type { Config, Repo } from './config.ts';
import { stateFiles } from './state-files.ts';
import {
  copyFolder,
  gitCheckout,
  gitClean,
  gitClearStash,
  gitClone,
  gitConfig,
  gitDeleteBranches,
  gitDiff,
  gitFetch,
  gitGetOrigin,
  gitListBranches,
  gitResetBisect,
  gitRevParse,
  gitSetOrigin,
  gitStatus,
  makeCheckoutsFolder,
  makeSeedsFolder,
  npmCi,
  removeCopiedSequence,
  removeCopiedWorktrees,
  removeCopiedPatches,
  removeCopiedRebase,
  removeFailedInstall,
  removeStaleSeed,
} from './writes.ts';

const succeeds = (step: Promise<unknown>) =>
  step.then(
    () => true,
    () => false,
  );

const off = stateFiles['copy-on-write-off'];
export const copyOff = (config: Pick<Config, 'worktreeRoot'>) => off.path(config);

export async function copiesOff(
  config: Pick<Config, 'worktreeRoot'>,
  closed: (key: string) => Promise<boolean>,
): Promise<boolean> {
  const file = off.path(config);
  const text = off.read(config);
  if (text === null) return false;
  const keys = [...new Set(text.match(/\b[A-Z][A-Z0-9]*-[1-9]\d*\b/g))];
  if (!keys.length) return true;
  for (const key of keys) {
    const done = await closed(key).catch((error) => {
      console.error(`${file} names ${key}, and Linear could not say if it is closed, so copies stay off`, error);
      return false;
    });
    if (!done) return true;
  }
  if (off.exists(config) && off.read(config) !== text) return copiesOff(config, closed);
  off.remove(config);
  console.log(`Deleted ${file}: ${keys.join(', ')} closed, so copies are on again`);
  return false;
}

const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

const lockFolders = async (dir: string, from: string) =>
  (await gitDiff('execFile', dir, '--name-only', '--diff-filter=d', from, 'HEAD', '--', ':(glob)**/package-lock.json'))
    .split('\n')
    .filter(Boolean)
    .map((lock) => path.join(dir, path.dirname(lock)));

async function installStale(dir: string, from: string) {
  const changed = await lockFolders(dir, from);
  const stale = (await lockFolders(dir, EMPTY_TREE)).filter(
    (folder) => changed.includes(folder) || !existsSync(path.join(folder, 'node_modules')),
  );
  for (const [done, folder] of stale.entries())
    try {
      await npmCi(folder);
    } catch (error) {
      stale.slice(done).forEach(removeFailedInstall);
      throw error;
    }
}

export async function refreshSeed(repo: Repo, seed: string) {
  const origin = await gitGetOrigin('execFile', repo.path);
  if (!existsSync(path.join(seed, '.git')) || (await gitGetOrigin('execFile', seed).catch(() => '')) !== origin) {
    removeStaleSeed(seed);
    makeSeedsFolder(seed);
    await gitClone(repo.base, repo.path, seed);
    await gitConfig(seed, 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*');
    await gitSetOrigin(seed, origin);
  }
  await gitConfig(seed, 'maintenance.autoDetach', 'false');
  const from = await gitRevParse('execFile', seed, 'HEAD');
  await gitFetch('execFile', seed, '-q', 'origin', repo.base);
  await gitCheckout('execFile', seed, '-q', '-f', '--detach', `origin/${repo.base}`);
  await succeeds(gitDeleteBranches(seed, repo.base));
  await installStale(seed, from);
}

export async function copyCheckout(src: string, dir: string, branch: string, base: string) {
  makeCheckoutsFolder(dir);
  await copyFolder(src, dir);
  removeCopiedWorktrees(dir);
  removeCopiedRebase(dir);
  removeCopiedPatches(dir);
  removeCopiedSequence(dir);
  const from = await gitRevParse('execFile', dir, 'HEAD');
  await gitFetch('execFile', dir, '-q', 'origin', base);
  const pushed = await succeeds(
    gitFetch('execFile', dir, '-q', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`),
  );
  await gitStatus('execFile', dir, '--untracked-files=no');
  await gitCheckout('execFile', dir, '-q', '-f', '-B', branch, `origin/${pushed ? branch : base}`);
  await gitResetBisect(dir, branch);
  const installs = (await lockFolders(dir, EMPTY_TREE)).map((folder) => path.join(folder, 'node_modules'));
  await gitClean(dir, ...installs.map((install) => `--exclude=/${path.relative(dir, install)}`));
  await gitClearStash(dir);
  const others = (await gitListBranches(dir)).split('\n').filter((name) => name !== branch);
  if (others.length) await gitDeleteBranches(dir, '--', ...others);
  await installStale(dir, from);
}
