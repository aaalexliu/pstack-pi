import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { setTimeout } from 'node:timers/promises';

const VM_SLOT = path.join(import.meta.dirname, 'vm-slot');
/**
 * Every process group a test starts, killed at the end, and every fake VM folder, whose VMs get stopped, so a failed
 * test leaves no orphans: vm-slot starts `tart run` in a group of its own.
 */
const groups = new Set<number>();
const vmFolders = new Set<string>();
/** Ends the waits a timed-out test left polling, so the file can exit. */
const ended = new AbortController();
after(() => {
  ended.abort();
  for (const pid of groups) try { process.kill(-pid, 'SIGKILL'); } catch {}
  for (const vms of vmFolders) for (const vm of readdirSync(vms).filter((f) => f.endsWith('.vm'))) writeFileSync(path.join(vms, vm.replace(/vm$/, 'stop')), '');
});
/**
 * Each wait in a test lasts until its event, however long a loaded Mac takes. The timeout only ends a test whose
 * event never comes, such as one where vm-slot hangs.
 */
const opts = { skip: !existsSync('/usr/bin/lockf') && 'vm-slot needs the macOS lockf', timeout: 120_000 };

/**
 * A fake `tart` that keeps its VMs as files in the test folder and enforces macOS's limit of two running VMs.
 * A VM runs while its `tart run` process lives, as a real one does, so killing that process stops it.
 * `tart exec` runs its command on the host, and only once the VM has booted, `boot` seconds after `tart run`.
 * It logs every call to `calls`.
 */
function setup(boot = 0) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'vm-slot-'));
  const vms = path.join(dir, 'vms');
  mkdirSync(path.join(dir, 'bin'));
  mkdirSync(vms);
  vmFolders.add(vms);
  writeFileSync(path.join(vms, 'bao-vm.vm'), '');
  const tart = path.join(dir, 'bin', 'tart');
  writeFileSync(
    tart,
    `#!/bin/sh
d='${vms}'
echo "tart $*" >> '${dir}/calls'
alive() { [ -e "$d/$1.pid" ] && kill -0 "$(cat "$d/$1.pid" 2> /dev/null)" 2> /dev/null; }
eval last=\\\${$#}
case $1 in
list)
  echo 'Source Name Disk Size Accessed State'
  for f in "$d"/*.vm; do
    n=$(basename "$f" .vm)
    if alive "$n"; then s=running; else s=stopped; fi
    echo "local $n 50 GB 41 GB 1 second ago $s"
  done ;;
clone) [ -e "$d/$2.vm" ] && [ ! -e "$d/$3.vm" ] && : > "$d/$3.vm" ;;
set) [ -e "$d/$2.vm" ] ;;
run)
  [ -e "$d/$last.vm" ] || exit 1
  up=0
  for f in "$d"/*.vm; do n=$(basename "$f" .vm); alive "$n" && up=$((up + 1)); done
  if [ $up -ge 2 ]; then echo 'Error: The number of VMs exceeds the system limit' >&2; exit 1; fi
  rm -f "$d/$last.up"
  echo $$ > "$d/$last.pid"
  sleep ${boot}
  : > "$d/$last.up"
  until [ -e "$d/$last.stop" ]; do sleep 0.05; done
  rm -f "$d/$last.pid" "$d/$last.stop" "$d/$last.up" ;;
stop)
  alive "$last" || exit 2
  : > "$d/$last.stop"
  while alive "$last"; do sleep 0.05; done ;;
delete) [ -e "$d/$2.vm" ] && ! alive "$2" && rm "$d/$2.vm" ;;
exec)
  [ "$2" = -i ] && shift
  alive "$2" && [ -e "$d/$2.up" ] || exit 1
  shift 2
  exec "$@" ;;
esac
`,
  );
  chmodSync(tart, 0o755);
  const log = path.join(dir, 'log');
  const env = { ...process.env, VM_SLOT_DIR: dir, PATH: `${path.join(dir, 'bin')}:${process.env.PATH}` };
  const lines = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []);
  /** The VMs `tart list` shows, as `name state`. */
  const list = () =>
    execFileSync(tart, ['list'], { encoding: 'utf8' }).trim().split('\n').slice(1).map((line) => {
      const cols = line.split(' ');
      return `${cols[1]} ${cols.at(-1)}`;
    });
  const calls = () => readFileSync(path.join(dir, 'calls'), 'utf8');
  /** Starts `vm-slot` in its own process group; `done` resolves with its exit code and stderr. */
  const run = (...args: string[]) => {
    const child = spawn(VM_SLOT, args, { env, cwd: dir, detached: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    groups.add(child.pid!);
    const done = new Promise<{ code: number | null; stderr: string }>((resolve) => {
      child.on('close', (code) => resolve({ code, stderr }));
    });
    return { child, done, stderr: () => stderr };
  };
  /** A step that logs its start with the VM it got, proves the VM answers `tart exec`, runs `body`, and logs its end. */
  const step = (key: string, body: string) =>
    run('run', key, '--', 'sh', '-c', `tart exec "$TART_VM" true && echo "${key} start $TART_VM" >> "$0"; ${body}; echo "${key} end" >> "$0"`, log);
  /** Starts a VM the way a lead did before vm-slot: `tart run` with nobody's slot. */
  const startOutside = (name: string) => {
    writeFileSync(path.join(vms, `${name}.vm`), '');
    const child = spawn(tart, ['run', '--no-graphics', name], { detached: true, stdio: 'ignore' });
    groups.add(child.pid!);
  };
  return { dir, lines, list, calls, run, step, startOutside, tart, release: (key: string) => writeFileSync(path.join(dir, key), '') };
}

async function until(check: () => boolean) {
  while (!check()) await setTimeout(20, undefined, { signal: ended.signal });
}

test('a third run waits while two hold slots, says who holds them, and starts on the VM slot that frees', opts, async () => {
  // Each VM takes 6 s to boot, as a loaded Mac's might, which is longer than any one wait in the test.
  const t = setup(6);
  const hold = (key: string) => t.step(key, `until [ -e ${key} ]; do sleep 0.05; done`);
  const first = hold('ALE-1');
  await until(() => t.lines().includes('ALE-1 start vm-slot-1'));
  const second = hold('ALE-2');
  await until(() => t.lines().includes('ALE-2 start vm-slot-2'));
  assert.deepEqual(t.list(), ['bao-vm stopped', 'vm-slot-1 running', 'vm-slot-2 running']);
  const third = hold('ALE-3');
  await until(() => third.stderr().includes('waits'));
  assert.match(third.stderr(), /^vm-slot: ALE-3 waits for a VM slot, held by ALE-1 since \d+:\d\d [AP]M \w+ and ALE-2 since /);
  // A run that starts early calls tart at once, though its VM may boot slower than this wait, so watch tart, not the log.
  const calls = t.calls();
  await setTimeout(1500);
  assert.equal(t.calls(), calls, 'the third run used tart while two held slots');
  t.release('ALE-1');
  await until(() => t.lines().includes('ALE-3 start vm-slot-1'));
  assert.deepEqual(t.lines().slice(-2), ['ALE-1 end', 'ALE-3 start vm-slot-1']);
  t.release('ALE-2');
  t.release('ALE-3');
  const results = await Promise.all([first.done, second.done, third.done]);
  assert.deepEqual(results.map((r) => r.code), [0, 0, 0]);
  await until(() => t.list().length === 1);
  assert.deepEqual(t.list(), ['bao-vm stopped']);
});

test('a killed command leaves no running or stopped clone', opts, async () => {
  const t = setup();
  // exec, so no fork races the group kill and leaves a sleep holding the slot.
  const first = t.step('ALE-1', 'exec sleep 30');
  await until(() => t.lines().includes('ALE-1 start vm-slot-1'));
  process.kill(-first.child.pid!, 'SIGKILL');
  await first.done;
  await until(() => t.list().length === 1);
  assert.deepEqual(t.list(), ['bao-vm stopped']);
});

test('a background job the command leaves keeps the VM until it ends', opts, async () => {
  const t = setup();
  const run = await t.step('ALE-1', `(sleep 1; tart exec "$TART_VM" true && echo "ALE-1 job used the VM" >> "$0") & true`).done;
  assert.equal(run.code, 0);
  await until(() => t.list().length === 1);
  assert.deepEqual(t.lines(), ['ALE-1 start vm-slot-1', 'ALE-1 end', 'ALE-1 job used the VM']);
});

test('two VMs started outside vm-slot make a run wait, and it starts when one stops', opts, async () => {
  const t = setup();
  t.startOutside('ale242-vm');
  t.startOutside('ale243-vm');
  await until(() => t.list().filter((vm) => vm.endsWith('running')).length === 2);
  const run = t.step('ALE-1', 'true');
  await until(() => run.stderr().includes('waits'));
  assert.equal(run.stderr(), 'vm-slot: ALE-1 holds slot 1 and waits for one of the two running VMs to stop: ale242-vm ale243-vm\n');
  execFileSync(t.tart, ['stop', 'ale243-vm']);
  assert.equal((await run.done).code, 0);
  assert.deepEqual(t.lines(), ['ALE-1 start vm-slot-1', 'ALE-1 end']);
});

test('a clone that a slot left behind, such as after a reboot, is replaced', opts, async () => {
  const t = setup();
  writeFileSync(path.join(t.dir, 'vms', 'vm-slot-1.vm'), '');
  const run = await t.step('ALE-1', 'true').done;
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(t.lines(), ['ALE-1 start vm-slot-1', 'ALE-1 end']);
});

test('the command exit code comes back, set flags reach tart set, and a malformed call prints usage', opts, async () => {
  const t = setup();
  assert.equal((await t.run('run', 'ALE-1', '--memory', '4096', '--', 'sh', '-c', 'exit 3').done).code, 3);
  assert.match(t.calls(), /^tart set vm-slot-1 --memory 4096$/m);
  for (const args of [['ALE-1', '--', 'true'], ['run', 'ALE-1', '--memory', 'true'], ['run', 'ALE-1', '--']]) {
    const bad = await t.run(...args).done;
    assert.equal(bad.code, 64, args.join(' '));
    assert.match(bad.stderr, /^usage: vm-slot run KEY \[tart set flags\.\.\.\] -- <command>/);
  }
});
