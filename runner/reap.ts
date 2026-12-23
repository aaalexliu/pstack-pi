import { execFile } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, realpathSync } from 'node:fs';
import { rename, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export type Proc = { pid: number; ppid: number; tty: boolean; command: string; cwd: string };

export const SHARED_PROGRAMS = /^(?:\S*\/)?tmux\b|\/(?:OrbStack|Docker)\.app\//;

export async function processes(): Promise<Proc[]> {
  const uid = String(os.userInfo().uid);
  const ps = (await exec('ps', ['-x', '-U', uid, '-o', 'pid=,ppid=,tty=,command='], { maxBuffer: 64 << 20 })).stdout;
  const lsof = await exec('lsof', ['-a', '-d', 'cwd', '-u', uid, '-Fpn'], { maxBuffer: 64 << 20 }).then(
    (r) => r.stdout,
    (e: { stdout?: string }) => e.stdout ?? '',
  );
  const cwd = new Map<number, string>();
  let pid = 0;
  for (const line of lsof.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1));
    else if (line.startsWith('n')) cwd.set(pid, line.slice(1).replace(/ \(deleted\)$/, ''));
  }
  return ps.split('\n').flatMap((line) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    return m
      ? [
          {
            pid: Number(m[1]),
            ppid: Number(m[2]),
            tty: !/^\?+$/.test(m[3]!),
            command: m[4]!,
            cwd: cwd.get(Number(m[1])) ?? '',
          },
        ]
      : [];
  });
}

const worksInOrNames = (p: Proc, d: string) =>
  p.cwd === d ||
  p.cwd.startsWith(`${d}/`) ||
  new RegExp(`(^|[\\s'"=])${d.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[/\\s'"])`).test(p.command);

function leftovers(procs: Proc[], dirs: string[], self = process.pid): (Proc & { dir: string })[] {
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const chain = (p: Proc) => {
    const seen: Proc[] = [];
    for (let at: Proc | undefined = p; at && !seen.includes(at); at = byPid.get(at.ppid)) seen.push(at);
    return seen;
  };
  const owned = (p: Proc) => chain(p).some((q) => q.tty || q.pid === self);
  const mine = new Set(
    chain(byPid.get(self) ?? { pid: self, ppid: 0, tty: false, command: '', cwd: '' }).map((p) => p.pid),
  );
  return procs.flatMap((p) => {
    const dir = dirs.find((d) => worksInOrNames(p, d));
    return dir && !mine.has(p.pid) && !owned(p) && !SHARED_PROGRAMS.test(p.command) ? [{ ...p, dir }] : [];
  });
}

function killUnlessEnded(pid: number) {
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    return;
  }
}

const DELETING_SUFFIX = '.deleting';

export async function reap(
  candidates: { key: string; dir: string }[],
  procs: Proc[],
  ticket: (key: string) => Promise<{ closed: boolean; delegated: boolean } | null>,
  say: (line: string) => void,
) {
  const realPathEvenIfDeleted = (dir: string) => path.join(realpathSync(path.dirname(dir)), path.basename(dir));
  const aliases = (dir: string) => [...new Set([realPathEvenIfDeleted(dir), dir])];
  const real = candidates.flatMap((c) => aliases(c.dir).map((dir) => ({ ...c, dir })));
  const asked = new Map<string, ReturnType<typeof ticket>>();
  const read = (key: string) => asked.get(key) ?? asked.set(key, ticket(key)).get(key)!;
  const stopped = new Set<number>();
  for (const p of leftovers(
    procs,
    real.map((c) => c.dir),
  )) {
    const key = real.find((c) => c.dir === p.dir)!.key;
    const t = await read(key);
    if (!t || (!t.closed && t.delegated)) continue;
    killUnlessEnded(p.pid);
    stopped.add(p.pid);
    say(`Stopped ${p.pid}, left in ${p.dir} after its ticket closed: ${p.command.slice(0, 160)}`);
  }
  const linked = (dir: string) => {
    try {
      return lstatSync(path.join(dir, '.git')).isFile();
    } catch {
      return false;
    }
  };
  for (const { key, dir } of candidates
    .filter((c) => existsSync(c.dir))
    .sort((a, b) => Number(linked(b.dir)) - Number(linked(a.dir)))) {
    if (!(await read(key))?.closed) continue;
    const user = procs.find((p) => !stopped.has(p.pid) && aliases(dir).some((d) => worksInOrNames(p, d)));
    try {
      const why = user
        ? `process ${user.pid} uses it: ${user.command.slice(0, 160)}`
        : dir.endsWith(DELETING_SUFFIX)
          ? ''
          : await unsaved(dir);
      if (why) {
        say(`Kept ${dir} of closed ${key}: ${why}`);
        continue;
      }
      const common =
        linked(dir) && !dir.endsWith(DELETING_SUFFIX)
          ? (await exec('git', ['-C', dir, 'rev-parse', '--path-format=absolute', '--git-common-dir'])).stdout.trim()
          : '';
      const going = dir.endsWith(DELETING_SUFFIX) ? dir : dir + DELETING_SUFFIX;
      await rename(dir, going);
      await rm(going, { recursive: true, force: true });
      if (common) await exec('git', ['-C', common, 'worktree', 'prune']).catch(() => {});
      say(`Deleted ${dir} of closed ${key}`);
    } catch (error) {
      const { stderr, message } = error as { stderr?: string; message: string };
      say(`Kept ${dir} of closed ${key}: could not check or delete it: ${(stderr || message).trim().split('\n')[0]}`);
    }
  }
}

async function unsaved(dir: string) {
  const { stdout } = await exec(
    'find',
    [dir, '-maxdepth', '4', '-name', 'node_modules', '-prune', '-o', '-name', '.git', '-prune', '-print'],
    { maxBuffer: 16 << 20 },
  );
  for (const repo of stdout
    .split('\n')
    .filter(Boolean)
    .map((git) => path.dirname(git))) {
    const git = async (...args: string[]) =>
      (await exec('git', ['-C', repo, ...args], { maxBuffer: 64 << 20 })).stdout.trim();
    if (await git('status', '--porcelain')) return `uncommitted changes in ${repo}`;
    if (await git('stash', 'list')) return `a stash in ${repo}`;
    if (await git('rev-list', '-1', 'HEAD', '--branches', '--not', '--remotes'))
      return `commits no remote has in ${repo}`;
    if (!lstatSync(path.join(repo, '.git')).isDirectory()) continue;
    const [, ...linkedWorktrees] = (await git('worktree', 'list', '--porcelain'))
      .split('\n')
      .filter((l) => l.startsWith('worktree '))
      .map((l) => l.slice(9));
    const other = linkedWorktrees.find(existsSync);
    if (other) return `the linked worktree ${other} needs ${repo}`;
  }
  return '';
}

const foldersIncludingDeleted = (root: string, procs: Proc[]) => {
  if (!existsSync(root)) return [];
  const roots = [...new Set([root, realpathSync(root)])];
  const used = procs.flatMap((p) =>
    roots.flatMap((r) => (p.cwd.startsWith(`${r}/`) ? [p.cwd.slice(r.length + 1).split('/')[0]!] : [])),
  );
  return [
    ...new Set([
      ...readdirSync(root, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? [e.name] : [])),
      ...used,
    ]),
  ];
};

export const checkouts = (roots: string[], procs: Proc[] = []) =>
  [...new Set(roots)].flatMap((root) =>
    foldersIncludingDeleted(root, procs).flatMap((name) => {
      const key = /^job-([a-z]+-\d+)(?:-|$)/i.exec(name)?.[1]!.toUpperCase();
      return key ? [{ key, dir: path.join(root, name) }] : [];
    }),
  );

export const scratchNameCapturingNumber = (team: string) => `${team}-?(\\d+)\\b`;

export const scratch = (team: string, procs: Proc[], root = process.env.JOB_RUNNER_SCRATCH ?? '/tmp') =>
  foldersIncludingDeleted(root, procs).flatMap((name) => {
    const n = new RegExp(`^${scratchNameCapturingNumber(team)}`, 'i').exec(name)?.[1];
    return n ? [{ key: `${team.toUpperCase()}-${n}`, dir: path.join(root, name) }] : [];
  });
