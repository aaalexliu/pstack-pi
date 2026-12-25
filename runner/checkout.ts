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
  makeCheckoutsFolder,
  makeSeedsFolder,
  npmCi,
  removeCopiedRunnerFolder,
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

const locksChanged = async (dir: string, from: string, to: string) =>
  !(await succeeds(gitDiff('execFile', dir, from, to, ':(glob)**/package-lock.json')));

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
  if (
    !existsSync(path.join(seed, 'package-lock.json')) ||
    (existsSync(path.join(seed, 'node_modules')) && !(await locksChanged(seed, from, 'HEAD')))
  )
    return;
  try {
    await npmCi(seed);
  } catch (error) {
    removeFailedInstall(seed);
    throw error;
  }
}

export async function copyCheckout(src: string, dir: string, branch: string, base: string) {
  makeCheckoutsFolder(dir);
  await copyFolder(src, dir);
  removeCopiedRunnerFolder(dir);
  removeCopiedWorktrees(dir);
  removeCopiedRebase(dir);
  removeCopiedPatches(dir);
  removeCopiedSequence(dir);
  const from = await gitRevParse('execFile', dir, 'HEAD');
  await gitFetch('execFile', dir, '-q', 'origin', base);
  const pushed = await succeeds(
    gitFetch('execFile', dir, '-q', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`),
  );
  await gitCheckout('execFile', dir, '-q', '-f', '-B', branch, `origin/${pushed ? branch : base}`);
  await gitResetBisect(dir, branch);
  await gitClean(dir);
  await gitClearStash(dir);
  const others = (await gitListBranches(dir)).split('\n').filter((name) => name !== branch);
  if (others.length) await gitDeleteBranches(dir, '--', ...others);
  if (existsSync(path.join(dir, 'node_modules')) && (await locksChanged(dir, from, 'HEAD'))) await npmCi(dir);
}
