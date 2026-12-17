/**
 * One run of the slowdown monitor, which launchd runs every minute on the runner's Mac. It reads swap-ins, swap in use,
 * the kernel's memory pressure level and load, and keeps the last minutes of readings. After two readings in a row over
 * the limit it writes the backpressure file, whose first line says why and whose rest names the top 5 memory owners
 * from a triage snapshot. The runner starts no lead, and heavy work waits, while that file exists. After two readings
 * under the limit it deletes the file.
 *
 * Why: on 2026-12-17 alex-m1 swapped up to 1.35 million pages a minute back in, with 13.8 of 14.3 GB of swap in use,
 * and no tool said who held the memory or held back the leads, dev servers and daemons already running (ALE-1371).
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { checkouts, processes, SHARED, type Proc } from './reap.ts';
import { configFile, loadConfig, type Config } from './runner.ts';

const exec = promisify(execFile);
const out = async (cmd: string, args: string[]) => (await exec(cmd, args, { maxBuffer: 64 << 20 })).stdout;
const env = process.env;
export const files = () => ({
  backpressure: env.JOB_RUNNER_BACKPRESSURE ?? '/tmp/runner-backpressure',
  state: env.SLOWDOWN_STATE ?? '/tmp/runner-slowdown.json',
  logs: env.SLOWDOWN_LOG_DIR ?? path.join(os.homedir(), 'Library', 'Logs', 'runner-slowdown'),
  heavySlot: env.HEAVY_SLOT_LOCK ?? '/tmp/heavy-slot.lock',
});

/** Swap-ins count over this window, so one burst between two readings does not decide alone. */
const WINDOW = 3 * 60_000;
/** A new snapshot replaces the file's top 5 this often while the Mac stays slowed down. */
const RESNAPSHOT = 5 * 60_000;
/** The kernel's `kern.memorystatus_vm_pressure_level`: 1 normal, 2 warn, 4 critical. */
const LEVELS: Record<number, string> = { 1: 'normal', 2: 'warn', 4: 'critical' };

export type Reading = { at: number; swapins: number; swapMB: number; level: number; load: number };
type State = { readings: Reading[]; over: number; under: number; since?: number; snapshotAt?: number };

const n = (x: number) => Math.round(x).toLocaleString('en-US');
const clock = (at: number) => new Date(at).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });

async function read(at: number): Promise<Reading> {
  const swapins = Number(/Swapins:\s+(\d+)/.exec(await out('vm_stat', []))?.[1]);
  const swapMB = Number(/used = ([\d.]+)M/.exec(await out('sysctl', ['-n', 'vm.swapusage']))?.[1]);
  const level = Number((await out('sysctl', ['-n', 'kern.memorystatus_vm_pressure_level'])).trim());
  if ([swapins, swapMB, level].some(Number.isNaN)) throw new Error('vm_stat or sysctl printed no reading');
  return { at, swapins, swapMB, level, load: os.loadavg()[0] };
}

/**
 * Why the latest reading is over the limit, or null: swap-ins over the last minutes above `maxSwapIns` a minute, or
 * critical memory pressure. Swap in use alone is not slow: on 2026-12-17 at 9:48 AM 12.5 GB sat in swap while under
 * 3,000 pages a minute came back. Load and free memory do not tell slow from fast builds (ALE-402); the snapshot shows them.
 */
export function overLimit(readings: Reading[], maxSwapIns: number): string | null {
  const last = readings.at(-1)!, first = readings.find((r) => r.at >= last.at - WINDOW - 30_000) ?? last;
  const minutes = (last.at - first.at) / 60_000;
  const rate = minutes >= 1 && last.swapins >= first.swapins ? (last.swapins - first.swapins) / minutes : 0;
  if (rate > maxSwapIns) return `swap-ins ran ${n(rate)} pages a minute over the last ${n(minutes)} minutes, over the ${n(maxSwapIns)} limit`;
  return last.level >= 4 ? 'the kernel reports critical memory pressure' : null;
}

/** Memory in MB from a `top` MEM cell such as `4951M+`, `512K` or `2G`. */
const mb = (cell: string) => {
  const m = /^([\d.]+)([BKMGT])/.exec(cell);
  return m ? Number(m[1]) * 1024 ** ('BKMGT'.indexOf(m[2]) - 2) : 0;
};

export type Owned = { pid: number; command: string; mb: number; owner: string };

/**
 * The top memory users from `top`, each with its owner: the ticket whose checkout, or `/tmp/ale-<n>` scratch folder,
 * it or a parent runs in, else the launchd agent or tmux window it runs under, else `system` for another user's
 * process such as root's, else `other`.
 */
export async function owners(config: Config): Promise<{ owned: Owned[]; windows: string }> {
  const top = (await out('top', ['-l', '1', '-o', 'mem', '-n', '40', '-stats', 'pid,command,mem'])).split('\n');
  const rows = top.slice(top.findIndex((l) => /^PID\s+COMMAND\s+MEM/.test(l)) + 1).flatMap((l) => {
    const m = /^(\d+)\s+(.*?)\s+(\S+)\s*$/.exec(l);
    return m ? [{ pid: Number(m[1]), command: m[2], mb: mb(m[3]) }] : [];
  });
  const procs = new Map((await processes()).map((p) => [p.pid, p]));
  const agents = new Map((await out('launchctl', ['list']).catch(() => '')).split('\n').flatMap((l) => {
    const [pid, , label] = l.split('\t');
    // An app's label ends in instance numbers, as in application.com.google.Chrome.170496.319248406.
    return /^\d+$/.test(pid) && label ? [[Number(pid), label.replace(/(\.\d+)+$/, '')] as const] : [];
  }));
  const tmux = (args: string[]) => out(env.JOB_RUNNER_TMUX ?? 'tmux', args).catch(() => '');
  const panes = new Map((await tmux(['list-panes', '-a', '-F', '#{pane_pid}\t#{session_name}:#{window_index} #{window_name}'])).split('\n').flatMap((l) => {
    const [pid, window] = l.split('\t');
    return window ? [[Number(pid), window] as const] : [];
  }));
  const roots = [config.worktreeRoot, ...Object.values(config.repos).map((r) => r.worktreeRoot ?? config.worktreeRoot)];
  const dirs = checkouts(roots).flatMap((c) => (existsSync(c.dir) ? [{ ...c, dir: realpathSync(c.dir) }] : []));
  const ticket = (p: Proc) => {
    const where = `${p.cwd} ${p.command}`;
    const checkout = dirs.find((d) => where.includes(d.dir));
    const scratch = new RegExp(`(?:^|[\\s'"=])(?:/private)?/tmp/${config.team}-?(\\d+)\\b`, 'i').exec(where);
    return checkout?.key ?? (scratch && `${config.team}-${scratch[1]}`);
  };
  const owner = (pid: number) => {
    if (!procs.has(pid)) return 'system';
    for (let p = procs.get(pid), seen = new Set<number>(); p && !seen.has(p.pid); seen.add(p.pid), p = procs.get(p.ppid)) {
      // A shared program, such as the OrbStack a lead's `docker` call started, belongs to no ticket.
      const found = (SHARED.test(p.command) ? null : ticket(p)) ?? (agents.has(p.pid) ? `launchd ${agents.get(p.pid)}` : panes.has(p.pid) ? `tmux ${panes.get(p.pid)}` : null);
      if (found) return found;
    }
    return 'other';
  };
  return { owned: rows.map((r) => ({ ...r, owner: owner(r.pid) })), windows: await tmux(['list-windows', '-a', '-F', '#{session_name}:#{window_index} #{window_name}']) };
}

/** The top 5 owners by memory, each with its two biggest processes. */
export function topOwners(owned: Owned[]): string[] {
  const by = new Map<string, Owned[]>();
  for (const o of owned) by.set(o.owner, [...(by.get(o.owner) ?? []), o]);
  const sum = (list: Owned[]) => list.reduce((s, o) => s + o.mb, 0);
  return [...by].sort((a, b) => sum(b[1]) - sum(a[1])).slice(0, 5)
    .map(([owner, list]) => `- ${owner}: ${n(sum(list))} MB (${list.slice(0, 2).map((o) => `${o.command} ${n(o.mb)} MB`).join(', ')})`);
}

/** The heavy-slot's last holder and the keys in line, from its lock file and queue folder. */
function heavySlot(lock: string) {
  const holder = existsSync(lock) ? readFileSync(lock, 'utf8').trim() : 'none yet';
  const queue = existsSync(`${lock}.queue`) ? readdirSync(`${lock}.queue`).filter((t) => /^\d+$/.test(t)).sort((a, b) => +a - +b) : [];
  const keys = queue.flatMap((t) => { try { return [readFileSync(path.join(`${lock}.queue`, t), 'utf8').trim()]; } catch { return []; } });
  return `Last holder: ${holder}. In line: ${keys.join(', ') || 'no one'}.`;
}

/** Saves a triage snapshot to the log folder and returns its path and top 5 owners. */
export async function snapshot(config: Config, reading: Reading, why: string, at: number) {
  const { owned, windows } = await owners(config), top = topOwners(owned), f = files();
  const free = await out('memory_pressure', ['-Q']).then((s) => /percentage: (\d+)%/.exec(s)?.[1] ?? '?', () => '?');
  const file = path.join(f.logs, `${new Date(at).toISOString().slice(0, 16).replace(/:/g, '-')}.md`);
  mkdirSync(f.logs, { recursive: true });
  writeFileSync(file, [
    `# Slowdown at ${clock(at)}`, '', why, '',
    `Swap in use ${n(reading.swapMB)} MB, memory pressure ${LEVELS[reading.level] ?? `level ${reading.level}`}, ${free}% memory free, load ${reading.load.toFixed(1)}.`, '',
    '## Top memory owners', '', ...top, '',
    '## Processes, from `top -l 1 -o mem`', '', '| PID | Command | MB | Owner |', '| --- | --- | --- | --- |',
    ...owned.map((o) => `| ${o.pid} | ${o.command} | ${n(o.mb)} | ${o.owner} |`), '',
    '## tmux windows', '', '```', windows.trim(), '```', '',
    '## Heavy slot', '', heavySlot(f.heavySlot), '',
  ].join('\n'));
  return { file, top };
}

/** One run: read, judge, and write or delete the backpressure file. Returns what it did, for the log. */
export async function step(config: Config, at = Date.now()): Promise<string> {
  const f = files();
  const state: State = existsSync(f.state) ? JSON.parse(readFileSync(f.state, 'utf8')) : { readings: [], over: 0, under: 0 };
  const reading = await read(at);
  state.readings = [...state.readings.filter((r) => r.at < at && r.at >= at - 2 * WINDOW), reading];
  const why = overLimit(state.readings, config.maxSwapInsPerMinute);
  [state.over, state.under] = why ? [state.over + 1, 0] : [0, state.under + 1];
  const slowed = existsSync(f.backpressure);
  let did = why ? `over: ${why}` : 'under the limits';
  if (why && state.over >= 2 && (!slowed || at - (state.snapshotAt ?? 0) >= RESNAPSHOT)) {
    state.since = slowed ? state.since ?? at : at;
    const { file, top } = await snapshot(config, reading, why, at);
    writeFileSync(f.backpressure, `${why}, since ${clock(state.since)}\n\nTop memory owners (snapshot ${file}):\n${top.join('\n')}\n`);
    state.snapshotAt = at;
    did = `slowed down: ${why}; snapshot ${file}`;
  } else if (!why && state.under >= 2 && slowed) {
    rmSync(f.backpressure, { force: true });
    did = `cleared after ${n((at - (state.since ?? at)) / 60_000)} minutes`;
    delete state.since;
  }
  writeFileSync(f.state, JSON.stringify(state));
  return did;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const at = env.SLOWDOWN_NOW ? Date.parse(env.SLOWDOWN_NOW) : Date.now();
  console.log(`${new Date(at).toISOString()} ${await step(loadConfig(configFile()), at)}`);
}
