import { execFile } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, realpathSync } from 'node:fs';
import { rename, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

/**
 * Stops what a closed ticket's lead left running. Pi runs each bash call in its own process group, so a dev server,
 * a database or a test browser a lead starts in the background outlives the lead and its tmux session, reparented
 * to launchd. On 2026-12-15 such leftovers from Done tickets held about 3.3 GB on alex-m1 (ALE-1177). Leads also
 * start them in scratch folders in `/tmp` named for the ticket, such as `/tmp/ale-1244-rr2` (ALE-1379). Then it deletes
 * those folders: on 2026-12-17 alex-m1 held 149 checkouts (90 GB) and 200 such folders (9.5 GB) for 4 live leads (ALE-1387).
 */

const exec = promisify(execFile);

export type Proc = { pid: number; ppid: number; tty: boolean; command: string; cwd: string };

/**
 * Programs a lead may start but every session then shares, so they never count as one lead's leftovers: tmux, whose
 * server keeps the folder of the first session it ran, and the container engines a `docker` call starts on demand.
 */
export const SHARED = /^(?:\S*\/)?tmux\b|\/(?:OrbStack|Docker)\.app\//;

/** This user's processes, each with its parent, whether it has a terminal, its command line and its working folder. */
export async function processes(): Promise<Proc[]> {
  const uid = String(os.userInfo().uid);
  const ps = (await exec('ps', ['-x', '-U', uid, '-o', 'pid=,ppid=,tty=,command='], { maxBuffer: 64 << 20 })).stdout;
  // lsof exits 1 when it cannot read some process, and still prints the rest.
  const lsof = await exec('lsof', ['-a', '-d', 'cwd', '-u', uid, '-Fpn'], { maxBuffer: 64 << 20 }).then(
    (r) => r.stdout,
    (e: { stdout?: string }) => e.stdout ?? '',
  );
  const cwd = new Map<number, string>();
  let pid = 0;
  for (const line of lsof.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1));
    // On Linux lsof marks a deleted folder's path with ` (deleted)`; macOS prints the path alone.
    else if (line.startsWith('n')) cwd.set(pid, line.slice(1).replace(/ \(deleted\)$/, ''));
  }
  return ps.split('\n').flatMap((line) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    return m
      ? [
          {
            pid: Number(m[1]),
            ppid: Number(m[2]),
            tty: !/^\?+$/.test(m[3]),
            command: m[4],
            cwd: cwd.get(Number(m[1])) ?? '',
          },
        ]
      : [];
  });
}

/** Whether `p` works in folder `d` or names it on its command line. */
const uses = (p: Proc, d: string) =>
  p.cwd === d ||
  p.cwd.startsWith(`${d}/`) ||
  new RegExp(`(^|[\\s'"=])${d.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[/\\s'"])`).test(p.command);

/**
 * The processes left in `dirs`: their working folder or command line is in one of them, and nothing up their parent
 * chain has a terminal, so no person's shell and no live Pi owns them. The caller and its parents never count.
 */
export function leftovers(procs: Proc[], dirs: string[], self = process.pid): (Proc & { dir: string })[] {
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
    const dir = dirs.find((d) => uses(p, d));
    return dir && !mine.has(p.pid) && !owned(p) && !SHARED.test(p.command) ? [{ ...p, dir }] : [];
  });
}

/** Ends the name of a folder `reap` is deleting. */
const DELETING = '.deleting';

/**
 * Cleans up the checkouts and scratch folders in `candidates` whose ticket is over, as `ticket` reads it, and says what it did.
 * First it kills, with SIGKILL, every process in `procs` left in the folders of a ticket that is closed or no longer the
 * runner's: nothing needs a clean exit, and one signal needs no grace period to time. Then it deletes each folder of a
 * closed ticket that no other process uses and `unsaved` finds nothing in. It deletes in this process, not with a child
 * `rm`, whose command line would name the folder. It renames the folder first, so a pass that finds a delete cut short
 * finishes it, rather than reading the missing files as uncommitted changes.
 */
export async function reap(
  candidates: { key: string; dir: string }[],
  procs: Proc[],
  ticket: (key: string) => Promise<{ closed: boolean; delegated: boolean } | null>,
  say: (line: string) => void,
) {
  // lsof prints the real path, such as /private/tmp/ale-1, and a command line may name either. A folder someone deleted has no real path, but its parent does.
  const aliases = (dir: string) => [...new Set([path.join(realpathSync(path.dirname(dir)), path.basename(dir)), dir])];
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
    try {
      process.kill(p.pid, 'SIGKILL');
    } catch {
      /* it already ended */
    }
    stopped.add(p.pid);
    say(`Stopped ${p.pid}, left in ${p.dir} after its ticket closed: ${p.command.slice(0, 160)}`);
  }
  // A linked worktree, such as a reviewer's in /tmp, goes before the checkout its `.git` file points into, so git can still read it.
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
    const user = procs.find((p) => !stopped.has(p.pid) && aliases(dir).some((d) => uses(p, d)));
    try {
      const why = user
        ? `process ${user.pid} uses it: ${user.command.slice(0, 160)}`
        : dir.endsWith(DELETING)
          ? ''
          : await unsaved(dir);
      if (why) {
        say(`Kept ${dir} of closed ${key}: ${why}`);
        continue;
      }
      const common =
        linked(dir) && !dir.endsWith(DELETING)
          ? (await exec('git', ['-C', dir, 'rev-parse', '--path-format=absolute', '--git-common-dir'])).stdout.trim()
          : '';
      const going = dir.endsWith(DELETING) ? dir : dir + DELETING;
      await rename(dir, going);
      await rm(going, { recursive: true, force: true });
      // The repo a linked worktree belonged to forgets it, so its branch is free to check out again.
      if (common) await exec('git', ['-C', common, 'worktree', 'prune']).catch(() => {});
      say(`Deleted ${dir} of closed ${key}`);
    } catch (error) {
      // A repo git cannot read, or a folder find cannot read, may hold work: nothing proves it does not.
      const { stderr, message } = error as { stderr?: string; message: string };
      say(`Kept ${dir} of closed ${key}: could not check or delete it: ${(stderr || message).trim().split('\n')[0]}`);
    }
  }
}

/**
 * Why deleting `dir` would lose work, or '' when it would not. Work is uncommitted changes, a stash, or a commit that HEAD
 * or a branch holds and no remote has, in `dir` or any repo within 4 levels of it outside `node_modules`, such
 * as a `tart` clone in `/tmp/ale-1163` (ALE-1387), or a linked worktree, anywhere, that still needs the repo's
 * `.git`. It throws when find or git cannot read a folder.
 */
export async function unsaved(dir: string) {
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
    // A linked worktree keeps its commits and index in this repo's `.git`. The first entry is this repo itself.
    if (!lstatSync(path.join(repo, '.git')).isDirectory()) continue;
    const other = (await git('worktree', 'list', '--porcelain'))
      .split('\n')
      .filter((l) => l.startsWith('worktree '))
      .slice(1)
      .map((l) => l.slice(9))
      .find(existsSync);
    if (other) return `the linked worktree ${other} needs ${repo}`;
  }
  return '';
}

/**
 * The folders in `root`, and each folder there that someone deleted while a process in `procs` still has it as its
 * working folder, as `lsof` shows: `node --test` from a deleted `/private/tmp/ale1140-wt` ran 31 hours (ALE-1389).
 */
const folders = (root: string, procs: Proc[]) => {
  if (!existsSync(root)) return [];
  const roots = [...new Set([root, realpathSync(root)])];
  const used = procs.flatMap((p) =>
    roots.flatMap((r) => (p.cwd.startsWith(`${r}/`) ? [p.cwd.slice(r.length + 1).split('/')[0]] : [])),
  );
  return [
    ...new Set([
      ...readdirSync(root, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? [e.name] : [])),
      ...used,
    ]),
  ];
};

/** The `job-<key>-*` checkouts under `roots`, deleted ones `procs` still use included, each with its ticket key, such as `ALE-12` for `job-ale-12-fix-it-ALE-13`. */
export const checkouts = (roots: string[], procs: Proc[] = []) =>
  [...new Set(roots)].flatMap((root) =>
    folders(root, procs).flatMap((name) => {
      const key = /^job-([a-z]+-\d+)(?:-|$)/i.exec(name)?.[1].toUpperCase();
      return key ? [{ key, dir: path.join(root, name) }] : [];
    }),
  );

/** How a scratch folder's name, such as `ale-1244-rr2` or `ale1101`, names a ticket of `team`: group 1 is its number. slowdown.ts reads it too. */
export const scratchName = (team: string) => `${team}-?(\\d+)\\b`;

/**
 * The folders a lead makes in `/tmp` named for a ticket, each with its key, such as ALE-1244 for `/tmp/ale-1244-rr2`
 * and ALE-1101 for `/tmp/ale1101`, deleted ones `procs` still use included. Not `os.tmpdir()`, which on macOS is a `/var/folders` path.
 * `JOB_RUNNER_SCRATCH` replaces `/tmp` for tests.
 */
export const scratch = (team: string, procs: Proc[], root = process.env.JOB_RUNNER_SCRATCH ?? '/tmp') =>
  folders(root, procs).flatMap((name) => {
    const n = new RegExp(`^${scratchName(team)}`, 'i').exec(name)?.[1];
    return n ? [{ key: `${team.toUpperCase()}-${n}`, dir: path.join(root, name) }] : [];
  });
