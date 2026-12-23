import { execFile, execFileSync, spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { rename, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { marks } from './marks.ts';
import { exactSession, shQuote } from './shell.ts';
import { counted } from './state-files.ts';
import { limit, timers } from './timers.ts';

const exec = promisify(execFile);
const bin = (name: 'pi' | 'tmux' | 'sysctl') => process.env[`JOB_RUNNER_${name.toUpperCase()}`] ?? name;
const lastLines = (text: string) => text.trimEnd().split('\n').slice(-20).join('\n');

function run(cmd: string, args: string[], cwd: string): Promise<{ code: number; out: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (chunk) => (out += chunk));
    child.stderr.on('data', (chunk) => (out += chunk));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code ?? 1, out }));
  });
}

async function must(cmd: string, args: string[], cwd: string): Promise<string> {
  const { code, out } = await run(cmd, args, cwd);
  if (code !== 0) throw new Error(`${path.basename(cmd)} ${args[0]} exited ${code}:\n${lastLines(out)}`);
  return out.trim();
}

async function stdoutOf(cmd: string, args: string[], cwd: string): Promise<string> {
  try {
    return (await exec(cmd, args, { cwd, maxBuffer: 64 * 1024 * 1024 })).stdout.trim();
  } catch (error) {
    const e = error as { code?: number | string; stdout?: string; stderr?: string };
    // eslint-disable-next-line preserve-caught-error
    throw new Error(
      `${path.basename(cmd)} ${args[0]} exited ${e.code}:\n${lastLines(`${e.stdout ?? ''}${e.stderr ?? ''}`)}`,
    );
  }
}
export const tmuxRead = (command: 'has-session' | 'list-panes' | 'list-sessions', ...args: string[]) =>
  run(bin('tmux'), [command, ...args], process.cwd());

export const tmuxNewSession = counted(
  'tmuxNewSession',
  (o: { name: string; folder: string; script: string; cwd: string; flags?: string[] }) =>
    must(
      bin('tmux'),
      [
        'new-session',
        ...['-d', '-s', o.name, '-x', '200', '-y', '50', '-c', o.folder],
        ...(o.flags ?? []),
        `sh ${shQuote(o.script)}`,
      ],
      o.cwd,
    ),
);

export const tmuxKillSession = counted('tmuxKillSession', (name: string, cwd: string) =>
  run(bin('tmux'), ['kill-session', '-t', exactSession(name)], cwd),
);

export const tmuxTagSession = counted('tmuxTagSession', (name: string, cwd: string) =>
  run(bin('tmux'), ['set-option', '-t', `${exactSession(name)}:`, marks.tmuxTag, name], cwd),
);

export const tmuxSendKeys = counted('tmuxSendKeys', (target: string, cwd: string, ...keys: string[]) =>
  must(bin('tmux'), ['send-keys', '-t', target, ...keys], cwd),
);

export const tmuxSetEnvironment = counted(
  'tmuxSetEnvironment',
  (name: string) => `${shQuote(bin('tmux'))} set-environment -t ${shQuote(exactSession(name))}`,
);

const piCommand = (args: string[]) => [bin('pi'), ...args].map(shQuote).join(' ');

export const leadPi = counted('leadPi', (args: string[], input: string) => piCommand([...args, `@${input}`]));

export const heldPi = counted('heldPi', (args: string[]) => piCommand(args));

export const investigatorPi = counted('investigatorPi', (args: string[], input: string) =>
  piCommand(['-p', ...args, `@${input}`]),
);

export const tokenCommand = counted('tokenCommand', (command: string) =>
  must('/bin/sh', ['-c', command], process.cwd()),
);

export const routineTokenCommand = counted('routineTokenCommand', (command: string) =>
  execFileSync('/bin/sh', ['-c', command], { encoding: 'utf8', timeout: timers.routineCall }).trim(),
);

export const scriptTokenCommand = counted('scriptTokenCommand', (env: string, command: string, stderr: string) => [
  `${env}=$(sh -c ${shQuote(command)} 2>${shQuote(stderr)}) || failed ${shQuote(`the ${env} command \`${command.replace(/\s*\n\s*/g, ' ')}\``)}`,
  `export ${env}`,
]);

export const swapUsage = counted(
  'swapUsage',
  async () => (await run(bin('sysctl'), ['-n', 'vm.swapusage'], process.cwd())).out,
);

const uid = () => String(os.userInfo().uid);

export const listProcesses = counted(
  'listProcesses',
  async () => (await exec('ps', ['-x', '-U', uid(), '-o', 'pid=,ppid=,tty=,command='], { maxBuffer: 64 << 20 })).stdout,
);

export const listWorkingFolders = counted('listWorkingFolders', () =>
  exec('lsof', ['-a', '-d', 'cwd', '-u', uid(), '-Fpn'], { maxBuffer: 64 << 20 }).then(
    (r) => r.stdout,
    (e: { stdout?: string }) => e.stdout ?? '',
  ),
);

export const killLeftover = counted('killLeftover', function killLeftover(pid: number) {
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    return;
  }
});

export const findGitFolders = counted('findGitFolders', async (dir: string) =>
  (
    await exec(
      'find',
      [dir, '-maxdepth', '4', '-name', 'node_modules', '-prune', '-o', '-name', '.git', '-prune', '-print'],
      { maxBuffer: 16 << 20 },
    )
  ).stdout
    .split('\n')
    .filter(Boolean),
);

const gitBy = {
  spawn: (dir: string, args: string[]) => must('git', args, dir),
  spawnResult: (dir: string, args: string[]) => run('git', args, dir),
  execFile: (dir: string, args: string[]) => stdoutOf('git', args, dir),
  execFileC: async (dir: string, args: string[]) => (await exec('git', ['-C', dir, ...args])).stdout.trim(),
  execFileCLarge: async (dir: string, args: string[]) =>
    (await exec('git', ['-C', dir, ...args], { maxBuffer: 64 << 20 })).stdout.trim(),
};
type GitBy = typeof gitBy;

const git = <By extends keyof GitBy>(by: By, dir: string, args: string[]) =>
  gitBy[by](dir, args) as ReturnType<GitBy[By]>;

export const gitGetOrigin = counted('gitGetOrigin', <By extends keyof GitBy>(by: By, dir: string) =>
  git(by, dir, ['remote', 'get-url', 'origin']),
);

export const gitRevParse = counted('gitRevParse', <By extends keyof GitBy>(by: By, dir: string, ...args: string[]) =>
  git(by, dir, ['rev-parse', ...args]),
);

export const gitOnBranch = counted(
  'gitOnBranch',
  async (dir: string) => (await git('spawnResult', dir, ['symbolic-ref', '-q', 'HEAD'])).code === 0,
);

export const gitDiff = counted(
  'gitDiff',
  <By extends keyof GitBy>(by: By, dir: string, from: string, to: string, ...paths: string[]) =>
    git(by, dir, ['diff', '--quiet', from, to, '--', ...paths]),
);

export const gitStatus = counted('gitStatus', <By extends keyof GitBy>(by: By, dir: string, ...args: string[]) =>
  git(by, dir, ['status', '--porcelain', ...args]),
);

export const gitListStash = counted('gitListStash', (dir: string) => git('execFileCLarge', dir, ['stash', 'list']));

export const gitFindUnpushed = counted('gitFindUnpushed', (dir: string) =>
  git('execFileCLarge', dir, ['rev-list', '-1', 'HEAD', '--branches', '--not', '--remotes']),
);

export const gitListWorktrees = counted('gitListWorktrees', (dir: string) =>
  git('execFileCLarge', dir, ['worktree', 'list', '--porcelain']),
);

export const gitClone = counted('gitClone', (base: string, from: string, to: string) =>
  git('execFile', path.dirname(to), [
    ...['clone', '-q', '--no-checkout', '--single-branch', '--branch', base],
    ...[from, to],
  ]),
);

export const gitConfig = counted('gitConfig', (dir: string, key: string, value: string) =>
  git('execFile', dir, ['config', key, value]),
);

export const gitSetOrigin = counted('gitSetOrigin', (dir: string, url: string) =>
  git('execFile', dir, ['remote', 'set-url', 'origin', url]),
);

export const gitFetch = counted('gitFetch', <By extends keyof GitBy>(by: By, dir: string, ...args: string[]) =>
  git(by, dir, ['fetch', ...args]),
);

export const gitCheckout = counted('gitCheckout', <By extends keyof GitBy>(by: By, dir: string, ...args: string[]) =>
  git(by, dir, ['checkout', ...args]),
);

export const gitListBranches = counted('gitListBranches', (dir: string) =>
  git('execFile', dir, ['for-each-ref', '--format=%(refname:lstrip=2)', 'refs/heads']),
);

export const gitDeleteBranches = counted('gitDeleteBranches', (dir: string, ...branches: string[]) =>
  git('execFile', dir, ['branch', '-q', '-D', ...branches]),
);

export const gitResetBisect = counted('gitResetBisect', (dir: string, branch: string) =>
  git('execFile', dir, ['bisect', 'reset', branch]),
);

export const gitClean = counted('gitClean', (dir: string) => git('execFile', dir, ['clean', '-q', '-f', '-d']));

export const gitClearStash = counted('gitClearStash', (dir: string) => git('execFile', dir, ['stash', 'clear']));

export const gitPruneWorktrees = counted('gitPruneWorktrees', <By extends keyof GitBy>(by: By, dir: string) =>
  git(by, dir, ['worktree', 'prune']),
);

export const gitAddWorktree = counted('gitAddWorktree', (dir: string, ...args: string[]) =>
  git('spawn', dir, ['worktree', 'add', ...args]),
);

export const npmCi = counted('npmCi', (dir: string) => stdoutOf('npm', ['ci', '--no-audit', '--no-fund'], dir));

export const copyFolder = counted('copyFolder', (from: string, to: string) =>
  stdoutOf(
    'cp',
    process.platform === 'darwin' ? ['-c', '-R', from, to] : ['-R', '--reflink=auto', from, to],
    path.dirname(to),
  ),
);

const removeNow = (dir: string) => rmSync(dir, { recursive: true, force: true });

export const removeStaleSeed = counted('removeStaleSeed', (seed: string) => removeNow(seed));

export const removeFailedInstall = counted('removeFailedInstall', (seed: string) =>
  removeNow(path.join(seed, 'node_modules')),
);

export const removeCopiedRunnerFolder = counted('removeCopiedRunnerFolder', (dir: string) =>
  removeNow(path.join(dir, '.runner')),
);

export const removeCopiedWorktrees = counted('removeCopiedWorktrees', (dir: string) =>
  removeNow(path.join(dir, '.git', 'worktrees')),
);

export const removeCopiedRebase = counted('removeCopiedRebase', (dir: string) =>
  removeNow(path.join(dir, '.git', 'rebase-merge')),
);

export const removeCopiedPatches = counted('removeCopiedPatches', (dir: string) =>
  removeNow(path.join(dir, '.git', 'rebase-apply')),
);

export const removeCopiedSequence = counted('removeCopiedSequence', (dir: string) =>
  removeNow(path.join(dir, '.git', 'sequencer')),
);

export const removeFailedCopy = counted('removeFailedCopy', (dir: string) => removeNow(dir));

export const renameClosedFolder = counted('renameClosedFolder', (dir: string, going: string) => rename(dir, going));

export const removeClosedFolder = counted('removeClosedFolder', (going: string) =>
  rm(going, { recursive: true, force: true }),
);

const makeParent = (dir: string) => mkdirSync(path.dirname(dir), { recursive: true });

export const makeSeedsFolder = counted('makeSeedsFolder', (seed: string) => makeParent(seed));

export const makeCheckoutsFolder = counted('makeCheckoutsFolder', (checkout: string) => makeParent(checkout));

export const makeGitInfoFolder = counted('makeGitInfoFolder', (exclude: string) => makeParent(exclude));

export const makeNoRepoFolder = counted('makeNoRepoFolder', (dir: string) =>
  mkdirSync(path.join(dir, '.runner'), { recursive: true }),
);

export const excludeRunnerFolder = counted('excludeRunnerFolder', (exclude: string) =>
  appendFileSync(exclude, '\n.runner/\n'),
);

export function writeFireLog(file: string, fires: string) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, fires);
  renameSync(`${file}.tmp`, file);
}

type Get = (url: string, init: { signal: ReturnType<typeof limit> }) => Promise<{ ok: boolean; status: number }>;

export const ping = counted('ping', async function ping(pingUrl: string, fetchFn: Get) {
  try {
    const res = await fetchFn(pingUrl, { signal: limit(timers.ping) });
    if (!res.ok) console.error(`ping failed: HTTP ${res.status}`);
  } catch (error) {
    const e = error as Error & { cause?: { code?: string } };
    console.error(`ping failed: ${e.name}${e.cause?.code ? ` ${e.cause.code}` : ''}`);
  }
});

export const webhookServer = counted(
  'webhookServer',
  async function webhookServer(
    port: number,
    handle: (req: IncomingMessage, res: ServerResponse) => Promise<void>,
  ): Promise<Server> {
    const server = createServer((req, res) => {
      res.on('error', () => {});
      handle(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(400);
        res.end();
      });
    });
    server.on('clientError', (_error, socket) => socket.destroy());
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', resolve);
    });
    return server;
  },
);
