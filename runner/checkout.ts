import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { Config, Repo } from './runner.ts';

const exec = promisify(execFile);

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

export const copyOff = (config: Pick<Config, 'worktreeRoot'>) => path.join(config.worktreeRoot, 'copy-on-write-off');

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
  if (existsSync(file) && readFileSync(file, 'utf8') !== text) return copiesOff(config, closed);
  rmSync(file, { force: true });
  console.log(`Deleted ${file}: ${keys.join(', ')} closed, so copies are on again`);
  return false;
}

const locksChanged = async (dir: string, from: string, to: string) =>
  !(await succeeds('git', ['diff', '--quiet', from, to, '--', ':(glob)**/package-lock.json'], dir));

export async function refreshSeed(repo: Repo, seed: string) {
  const origin = await must('git', ['remote', 'get-url', 'origin'], repo.path);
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

export async function copyCheckout(src: string, dir: string, branch: string, base: string) {
  mkdirSync(path.dirname(dir), { recursive: true });
  await must(
    'cp',
    process.platform === 'darwin' ? ['-c', '-R', src, dir] : ['-R', '--reflink=auto', src, dir],
    path.dirname(dir),
  );
  rmSync(path.join(dir, '.runner'), { recursive: true, force: true });
  for (const state of ['worktrees', 'rebase-merge', 'rebase-apply', 'sequencer'])
    rmSync(path.join(dir, '.git', state), { recursive: true, force: true });
  const from = await must('git', ['rev-parse', 'HEAD'], dir);
  await must('git', ['fetch', '-q', 'origin', base], dir);
  const pushed = await succeeds(
    'git',
    ['fetch', '-q', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`],
    dir,
  );
  await must('git', ['checkout', '-q', '-f', '-B', branch, `origin/${pushed ? branch : base}`], dir);
  await must('git', ['bisect', 'reset', branch], dir);
  await must('git', ['clean', '-q', '-f', '-d'], dir);
  await must('git', ['stash', 'clear'], dir);
  const branches = await must('git', ['for-each-ref', '--format=%(refname:lstrip=2)', 'refs/heads'], dir);
  const others = branches.split('\n').filter((name) => name !== branch);
  if (others.length) await must('git', ['branch', '-q', '-D', '--', ...others], dir);
  if (existsSync(path.join(dir, 'node_modules')) && (await locksChanged(dir, from, 'HEAD')))
    await must('npm', ['ci', '--no-audit', '--no-fund'], dir);
}
