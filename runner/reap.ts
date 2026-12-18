import { execFile } from 'node:child_process';
import { existsSync, readdirSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

/**
 * Stops what a closed ticket's lead left running. Pi runs each bash call in its own process group, so a dev server,
 * a database or a test browser a lead starts in the background outlives the lead and its tmux session, reparented
 * to launchd. On 2026-12-15 such leftovers from Done tickets held about 3.3 GB on alex-m1 (ALE-1177). Leads also
 * start them in scratch folders in `/tmp` named for the ticket, such as `/tmp/ale-1244-rr2` (ALE-1379).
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
  const lsof = await exec('lsof', ['-a', '-d', 'cwd', '-u', uid, '-Fpn'], { maxBuffer: 64 << 20 }).then((r) => r.stdout, (e: { stdout?: string }) => e.stdout ?? '');
  const cwd = new Map<number, string>();
  let pid = 0;
  for (const line of lsof.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1));
    // On Linux lsof marks a deleted folder's path with ` (deleted)`; macOS prints the path alone.
    else if (line.startsWith('n')) cwd.set(pid, line.slice(1).replace(/ \(deleted\)$/, ''));
  }
  return ps.split('\n').flatMap((line) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    return m ? [{ pid: Number(m[1]), ppid: Number(m[2]), tty: !/^\?+$/.test(m[3]), command: m[4], cwd: cwd.get(Number(m[1])) ?? '' }] : [];
  });
}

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
  const mine = new Set(chain(byPid.get(self) ?? { pid: self, ppid: 0, tty: false, command: '', cwd: '' }).map((p) => p.pid));
  const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return procs.flatMap((p) => {
    const dir = dirs.find((d) => p.cwd === d || p.cwd.startsWith(`${d}/`) || new RegExp(`(^|[\\s'"=])${escape(d)}($|[/\\s'"])`).test(p.command));
    return dir && !mine.has(p.pid) && !owned(p) && !SHARED.test(p.command) ? [{ ...p, dir }] : [];
  });
}

/**
 * Kills, with SIGKILL, every process in `procs` left in a checkout or scratch folder whose ticket `closed` confirms, and returns them. It asks only
 * about tickets with leftovers, so a pass costs Linear nothing when none are left. The ticket is closed, so nothing
 * needs a clean exit, and one signal needs no grace period to time.
 */
export async function reap(candidates: { key: string; dir: string }[], procs: Proc[], closed: (key: string) => Promise<boolean>) {
  // lsof prints the real path, such as /private/tmp/ale-1, and a command line may name either. A folder someone deleted has no real path, but its parent does.
  const real = candidates.flatMap((c) => [...new Set([path.join(realpathSync(path.dirname(c.dir)), path.basename(c.dir)), c.dir])].map((dir) => ({ ...c, dir })));
  const found = leftovers(procs, real.map((c) => c.dir)).map((p) => ({ ...p, key: real.find((c) => c.dir === p.dir)!.key }));
  const confirmed = new Set<string>();
  for (const key of new Set(found.map((p) => p.key))) if (await closed(key)) confirmed.add(key);
  const stopped = found.filter((p) => confirmed.has(p.key));
  for (const p of stopped) try { process.kill(p.pid, 'SIGKILL'); } catch { /* it already ended */ }
  return stopped;
}

/**
 * The folders in `root`, and each folder there that someone deleted while a process in `procs` still has it as its
 * working folder, as `lsof` shows: `node --test` from a deleted `/private/tmp/ale1140-wt` ran 31 hours (ALE-1389).
 */
const folders = (root: string, procs: Proc[]) => {
  if (!existsSync(root)) return [];
  const roots = [...new Set([root, realpathSync(root)])];
  const used = procs.flatMap((p) => roots.flatMap((r) => (p.cwd.startsWith(`${r}/`) ? [p.cwd.slice(r.length + 1).split('/')[0]] : [])));
  return [...new Set([...readdirSync(root, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? [e.name] : [])), ...used])];
};

/** The `job-<key>-*` checkouts under `roots`, deleted ones `procs` still use included, each with its ticket key, such as `ALE-12` for `job-ale-12-fix-it-ALE-13`. */
export const checkouts = (roots: string[], procs: Proc[] = []) => [...new Set(roots)].flatMap((root) => folders(root, procs).flatMap((name) => {
  const key = /^job-([a-z]+-\d+)(?:-|$)/i.exec(name)?.[1].toUpperCase();
  return key ? [{ key, dir: path.join(root, name) }] : [];
}));

/** How a scratch folder's name, such as `ale-1244-rr2` or `ale1101`, names a ticket of `team`: group 1 is its number. slowdown.ts reads it too. */
export const scratchName = (team: string) => `${team}-?(\\d+)\\b`;

/**
 * The folders a lead makes in `/tmp` named for a ticket, each with its key, such as ALE-1244 for `/tmp/ale-1244-rr2`
 * and ALE-1101 for `/tmp/ale1101`, deleted ones `procs` still use included. Not `os.tmpdir()`, which on macOS is a `/var/folders` path.
 * `JOB_RUNNER_SCRATCH` replaces `/tmp` for tests.
 */
export const scratch = (team: string, procs: Proc[], root = process.env.JOB_RUNNER_SCRATCH ?? '/tmp') => folders(root, procs).flatMap((name) => {
  const n = new RegExp(`^${scratchName(team)}`, 'i').exec(name)?.[1];
  return n ? [{ key: `${team.toUpperCase()}-${n}`, dir: path.join(root, name) }] : [];
});
