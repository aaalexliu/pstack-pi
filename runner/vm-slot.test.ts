import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, Socket, type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { until } from '../tests/until.mjs';

const VM_SLOT = path.join(import.meta.dirname, 'vm-slot');
const thisMac = execFileSync('hostname', ['-s'], { encoding: 'utf8' }).trim();
const groups = new Set<number>();
const vmFolders = new Set<string>();
const killGroup = (pid: number) => {
  try {
    return process.kill(-pid, 'SIGKILL');
  } catch {
    return false;
  }
};
after(() => {
  for (const pid of groups) killGroup(pid);
  for (const vms of vmFolders)
    for (const vm of readdirSync(vms).filter((f) => f.endsWith('.vm')))
      writeFileSync(path.join(vms, vm.replace(/vm$/, 'stop')), '');
});
const opts = { skip: !existsSync('/usr/bin/lockf') && 'vm-slot needs the macOS lockf', timeout: 120_000 };

function setup(bootSeconds = 0, localFallbackSlots = 1) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'vm-slot-'));
  const vms = path.join(dir, 'vms');
  const remote = path.join(dir, 'remote');
  mkdirSync(path.join(dir, 'bin'));
  mkdirSync(remote);
  mkdirSync(vms);
  vmFolders.add(vms);
  writeFileSync(path.join(vms, 'bao-vm.vm'), '');
  const script = (file: string, body: string) => {
    writeFileSync(file, `#!/bin/sh\n${body}`);
    chmodSync(file, 0o755);
  };
  script(
    path.join(dir, 'bin', 'ssh'),
    `case "$*" in *pmset*) echo >> '${dir}/host-checks' ;; esac
if [ -e '${dir}/sshd' ]; then
  exec /usr/bin/ssh -F /dev/null -i '${dir}/key' -o IdentitiesOnly=yes -o HostName=127.0.0.1 -o Port="$(cat '${dir}/sshd')" \\
    -o HostKeyAlias=vm-host -o UserKnownHostsFile='${dir}/known_hosts' "$@"
fi
in=
while [ $# -gt 0 ]; do case $1 in -n) in=/dev/null; shift ;; -o) shift 2 ;; *) break ;; esac; done
# Without -n, ssh reads all of its stdin and sends it to the host, whether or not the remote command reads it.
[ -n "$in" ] || { in=$(mktemp '${dir}/stdin.XXXXXX'); cat > "$in"; }
exec < "$in"
if [ -e '${dir}/down' ]; then echo "ssh: connect to host $1 port 22: Operation timed out" >&2; exit 255; fi
shift
PATH='${remote}':/usr/bin:/bin exec /bin/zsh -fc "$*"
`,
  );
  script(
    path.join(dir, 'bin', 'lockf'),
    `[ "$*" != '-s -t 0 9' ] || echo >> '${dir}/slot-tries'\nexec /usr/bin/lockf "$@"\n`,
  );
  const power = (bin: string, prefix: string) => {
    script(
      path.join(bin, 'pmset'),
      `if [ -e '${dir}/${prefix}battery' ]; then echo "Now drawing from 'Battery Power'"; else echo "Now drawing from 'AC Power'"; fi\n`,
    );
    script(
      path.join(bin, 'vm_stat'),
      `echo 'Mach Virtual Memory Statistics: (page size of 16384 bytes)'
echo '    free   active  swapins swapouts'
echo '   65521  1103002    9000K   12000K'
echo "   65521  1103002 $(cat '${dir}/${prefix}swapins' 2> /dev/null || echo 0)        0"
`,
    );
  };
  power(remote, '');
  script(path.join(remote, 'caffeinate'), `echo "caffeinate $*" >> '${dir}/calls'\nshift\nexec "$@"\n`);
  writeFileSync(
    path.join(dir, 'config.json'),
    JSON.stringify({ maxSwapInsPerMinute: 150000, vmLocalFallbackSlots: localFallbackSlots }),
  );
  const fakeTart = (bin: string, vms: string, calls: string) => {
    const tart = path.join(bin, 'tart');
    writeFileSync(
      tart,
      `#!/bin/sh
d='${vms}'
echo "tart $*" >> '${calls}'
alive() { [ -e "$d/$1.pid" ] && kill -0 "$(cat "$d/$1.pid" 2> /dev/null)" 2> /dev/null; }
eval last=\\\${$#}
case $1 in
list)
  while [ -e '${dir}/hold-list' ]; do sleep 0.05; done
  echo 'Source Name Disk Size Accessed State'
  for f in "$d"/*.vm; do
    n=$(basename "$f" .vm)
    [ -e "$d/$n.starting" ] && : > "$d/$n.broken"
    if alive "$n"; then s=running; else s=stopped; fi
    echo "local $n 50 GB 41 GB 1 second ago $s"
  done ;;
clone) [ -e "$d/$2.vm" ] && [ ! -e "$d/$3.vm" ] && : > "$d/$3.vm" ;;
set) [ -e "$d/$2.vm" ] ;;
get)
  [ -e "$d/$2.vm" ] || exit 1
  [ -e "$d/$2.starting" ] && : > "$d/$2.broken"
  if [ -e "$d/$2.linux" ]; then os=linux; else os=darwin; fi
  echo 'OS CPU Memory Disk DiskFormat Size Display MACAddress State'
  echo "$os 4 6144 50 GB asif 41 GB 1440x900 a2:f4:9b:b0:a0:68 stopped" ;;
run)
  [ -e "$d/$last.vm" ] || exit 1
  up=0
  for f in "$d"/*.vm; do n=$(basename "$f" .vm); alive "$n" && [ ! -e "$d/$n.linux" ] && up=$((up + 1)); done
  if [ ! -e "$d/$last.linux" ] && [ $up -ge 2 ]; then echo 'Error: The number of VMs exceeds the system limit' >&2; exit 1; fi
  rm -f "$d/$last.up" "$d/$last.broken"
  echo $$ > "$d/$last.pid"
  if [ -e '${dir}/hold-start' ]; then
    : > "$d/$last.starting"
    while [ -e '${dir}/hold-start' ] && [ ! -e "$d/$last.broken" ] && [ ! -e "$d/$last.stop" ]; do sleep 0.05; done
    rm -f "$d/$last.starting"
    if [ -e "$d/$last.broken" ]; then
      rm -f "$d/$last.pid"
      echo 'Error Domain=VZErrorDomain Code=1 "The virtual machine failed to start." UserInfo={NSLocalizedFailure=Internal Virtualization error., NSLocalizedFailureReason=The virtual machine failed to start.}' >&2
      exit 1
    fi
  fi
  sleep ${bootSeconds}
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
    return tart;
  };
  const tart = fakeTart(remote, vms, path.join(dir, 'calls'));
  const localVms = path.join(dir, 'local-vms');
  const here = path.join(dir, 'here');
  mkdirSync(localVms);
  mkdirSync(here);
  vmFolders.add(localVms);
  writeFileSync(path.join(localVms, 'bao-vm.vm'), '');
  const localTart = fakeTart(here, localVms, path.join(dir, 'local-calls'));
  power(here, 'local-');
  const log = path.join(dir, 'log');
  const local = process.env.PATH!.split(':').filter((p) => !existsSync(path.join(p, 'tart')));
  const env = {
    ...process.env,
    HOME: dir,
    VM_SLOT_DIR: dir,
    JOB_RUNNER_CONFIG: path.join(dir, 'config.json'),
    PATH: [path.join(dir, 'bin'), here, ...local].join(':'),
  };
  const lines = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []);
  const list = (on = tart) =>
    execFileSync(on, ['list'], { encoding: 'utf8' })
      .trim()
      .split('\n')
      .slice(1)
      .map((line) => {
        const cols = line.split(' ');
        return `${cols[1]} ${cols.at(-1)}`;
      });
  const calls = (file = 'calls') =>
    existsSync(path.join(dir, file)) ? readFileSync(path.join(dir, file), 'utf8') : '';
  const run = (...args: string[]) => {
    const child = spawn(VM_SLOT, args, { env, cwd: dir, detached: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    groups.add(child.pid!);
    const done = new Promise<{ code: number | null; stderr: string }>((resolve) => {
      child.on('close', (code) => resolve({ code, stderr }));
    });
    return { child, done, stderr: () => stderr };
  };
  const step = (key: string, body: string) =>
    run(
      'run',
      key,
      '--',
      'sh',
      '-c',
      `tart exec "$TART_VM" true && echo "${key} start $TART_VM" >> "$0"; ${body}; echo "${key} end" >> "$0"`,
      log,
    );
  const startOutside = (name: string, on = tart, os: 'darwin' | 'linux' = 'darwin') => {
    const folder = on === tart ? vms : localVms;
    writeFileSync(path.join(folder, `${name}.vm`), '');
    if (os === 'linux') writeFileSync(path.join(folder, `${name}.linux`), '');
    const child = spawn(on, ['run', '--no-graphics', name], { detached: true, stdio: 'ignore' });
    groups.add(child.pid!);
  };
  return {
    dir,
    lines,
    list,
    calls,
    run,
    step,
    startOutside,
    tart,
    localTart,
    release: (key: string) => writeFileSync(path.join(dir, key), ''),
    holdStarts: () => writeFileSync(path.join(dir, 'hold-start'), ''),
    letStartsEnd: () => rmSync(path.join(dir, 'hold-start')),
    starting: (vm: string) => existsSync(path.join(vms, `${vm}.starting`)),
    hostChecks: () => calls('host-checks').length,
    slotTries: () => calls('slot-tries').length,
    env,
  };
}

async function realSshHost(dir: string) {
  for (const key of ['host-key', 'key'])
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', path.join(dir, key)]);
  writeFileSync(path.join(dir, 'known_hosts'), `vm-host ${readFileSync(path.join(dir, 'host-key.pub'), 'utf8')}`);
  const free = createServer();
  await new Promise<void>((resolve) => free.listen(0, '127.0.0.1', resolve));
  const port = (free.address() as AddressInfo).port;
  await new Promise((resolve) => free.close(resolve));
  writeFileSync(
    path.join(dir, 'sshd_config'),
    `ListenAddress 127.0.0.1:${port}
HostKey ${dir}/host-key
AuthorizedKeysFile ${dir}/key.pub
PidFile none
UsePAM no
StrictModes no
PerSourcePenalties no
PasswordAuthentication no
KbdInteractiveAuthentication no
ForceCommand PATH=${dir}/remote:/usr/bin:/bin exec /bin/zsh -fc "$SSH_ORIGINAL_COMMAND"
`,
  );
  const sshd = spawn('/usr/sbin/sshd', ['-D', '-e', '-f', path.join(dir, 'sshd_config')], {
    detached: true,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  groups.add(sshd.pid!);
  let log = '';
  sshd.stderr.on('data', (chunk) => {
    log += chunk;
  });
  await until(() => log.includes('Server listening'));

  let silent = false;
  let gaveUp = 0;
  const sockets = new Set<Socket>();
  const heldWhileSilent: [Socket, Buffer][] = [];
  const mute = new Set<Socket>();
  const proxy = createServer((client) => {
    sockets.add(client);
    client.on('close', () => {
      if (silent) gaveUp++;
    });
    client.on('error', () => {});
    if (silent) {
      mute.add(client);
      client.on('data', () => {});
      client.write('SSH-2.0-OpenSSH_10.0\r\n');
      return;
    }
    const upstream = new Socket();
    sockets.add(upstream);
    upstream.connect(port, '127.0.0.1');
    const pass = (from: Socket, to: Socket) => {
      from.on('data', (chunk) => (silent ? heldWhileSilent.push([to, chunk]) : to.write(chunk)));
      from.on('close', () => to.destroy());
      from.on('error', () => {});
    };
    pass(client, upstream);
    pass(upstream, client);
  });
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  writeFileSync(path.join(dir, 'sshd'), String((proxy.address() as AddressInfo).port));
  return {
    gaveUp: () => gaveUp,
    silence: () => {
      silent = true;
    },
    speak: () => {
      silent = false;
      for (const socket of mute) socket.destroy();
      mute.clear();
      for (const [to, chunk] of heldWhileSilent.splice(0)) to.write(chunk);
    },
    close: () => {
      for (const socket of sockets) socket.destroy();
      proxy.close();
      killGroup(sshd.pid!);
    },
  };
}

const GIVES_UP_WITHIN_MS = 30_000;

async function twoMore(count: () => number) {
  const before = count();
  await until(() => count() >= before + 2);
}

describe('vm-slot', { concurrency: true }, () => {
  test(
    'a third run waits while two hold slots, says who holds them, and starts on the VM slot that frees',
    opts,
    async () => {
      const bootLongerThanAnyWaitHere = 6;
      const t = setup(bootLongerThanAnyWaitHere);
      const hold = (key: string) => t.step(key, `until [ -e ${key} ]; do sleep 0.05; done`);
      const first = hold('ALE-1');
      await until(() => t.lines().includes('ALE-1 start vm-slot-1'));
      const second = hold('ALE-2');
      await until(() => t.lines().includes('ALE-2 start vm-slot-2'));
      assert.deepEqual(t.list(), ['bao-vm stopped', 'vm-slot-1 running', 'vm-slot-2 running']);
      const third = hold('ALE-3');
      await until(() => third.stderr().includes('waits'));
      const callsWhileBothHeld = t.calls();
      await twoMore(t.slotTries);
      assert.equal(t.calls(), callsWhileBothHeld, 'the third run used tart while two held slots');
      assert.match(
        third.stderr(),
        /^vm-slot: ALE-3 waits for a VM slot, held by ALE-1 since \d+:\d\d [AP]M \w+ and ALE-2 since \d+:\d\d [AP]M \w+\n$/,
      );
      t.release('ALE-1');
      await until(() => t.lines().includes('ALE-3 start vm-slot-1'));
      assert.deepEqual(t.lines().slice(-2), ['ALE-1 end', 'ALE-3 start vm-slot-1']);
      t.release('ALE-2');
      t.release('ALE-3');
      const results = await Promise.all([first.done, second.done, third.done]);
      assert.deepEqual(
        results.map((r) => r.code),
        [0, 0, 0],
      );
      await until(() => t.list().length === 1);
      assert.deepEqual(t.list(), ['bao-vm stopped']);
    },
  );

  test('a killed command leaves no running or stopped clone', opts, async () => {
    const t = setup();
    const first = t.step('ALE-1', 'exec sleep 30');
    await until(() => t.lines().includes('ALE-1 start vm-slot-1'));
    process.kill(-first.child.pid!, 'SIGKILL');
    await first.done;
    await until(() => t.list().length === 1);
    assert.deepEqual(t.list(), ['bao-vm stopped']);
  });

  test('a background job the command leaves keeps the VM until it ends', opts, async () => {
    const t = setup();
    const run = await t.step(
      'ALE-1',
      `(sleep 1; tart exec "$TART_VM" true && echo "ALE-1 job used the VM" >> "$0") & true`,
    ).done;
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
    assert.equal(
      run.stderr(),
      'vm-slot: ALE-1 boots vm-slot-1 on alex-m5-agent, the VM host\nvm-slot: ALE-1 holds slot 1 and waits for a running VM to stop: ale242-vm ale243-vm\n',
    );
    execFileSync(t.tart, ['stop', 'ale243-vm']);
    assert.equal((await run.done).code, 0);
    assert.deepEqual(t.lines(), ['ALE-1 start vm-slot-1', 'ALE-1 end']);
  });

  test('a Linux VM running on the VM host leaves both slots free to boot macOS VMs at once', opts, async () => {
    const t = setup();
    t.startOutside('ci-runners', t.tart, 'linux');
    await until(() => t.list().includes('ci-runners running'));
    const hold = (key: string) => t.step(key, `until [ -e ${key} ]; do sleep 0.05; done`);
    const first = hold('ALE-1');
    await until(() => t.lines().includes('ALE-1 start vm-slot-1'));
    const second = hold('ALE-2');
    await until(() => t.lines().includes('ALE-2 start vm-slot-2') || second.stderr().includes('waits'));
    assert.equal(second.stderr(), 'vm-slot: ALE-2 boots vm-slot-2 on alex-m5-agent, the VM host\n');
    assert.deepEqual(t.list(), ['bao-vm stopped', 'ci-runners running', 'vm-slot-1 running', 'vm-slot-2 running']);
    t.release('ALE-1');
    t.release('ALE-2');
    const results = await Promise.all([first.done, second.done]);
    assert.deepEqual(
      results.map((r) => r.code),
      [0, 0],
    );
  });

  test(
    "two runs started together both boot: neither lists the VM host's VMs while the other's VM starts",
    opts,
    async () => {
      const t = setup(3);
      t.holdStarts();
      const hold = (key: string) => t.step(key, `until [ -e ${key} ]; do sleep 0.05; done`);
      const first = hold('ALE-1');
      await until(() => t.starting('vm-slot-1'));
      const second = hold('ALE-2');
      let ended = 0;
      const done = [first, second].map(async (run) => {
        const result = await run.done;
        ended++;
        return result;
      });
      await until(() => second.stderr().includes('waits') || ended > 0);
      t.letStartsEnd();
      await until(() => t.lines().length === 2 || ended > 0);
      assert.deepEqual(t.lines(), ['ALE-1 start vm-slot-1', 'ALE-2 start vm-slot-2'], first.stderr() + second.stderr());
      assert.equal(
        second.stderr(),
        'vm-slot: ALE-2 boots vm-slot-2 on alex-m5-agent, the VM host\nvm-slot: ALE-2 holds slot 2 and waits: ALE-1 boots vm-slot-1\n',
      );
      t.release('ALE-1');
      t.release('ALE-2');
      const results = await Promise.all(done);
      assert.deepEqual(
        results.map((r) => r.code),
        [0, 0],
      );
    },
  );

  test(
    'a boot that a tart list from outside vm-slot breaks boots again, and a run whose second boot breaks too exits 1',
    opts,
    async () => {
      const t = setup();
      t.holdStarts();
      const once = t.step('ALE-1', 'true');
      await until(() => t.starting('vm-slot-1'));
      t.list();
      t.letStartsEnd();
      const result = await once.done;
      assert.equal(result.code, 0, result.stderr);
      assert.match(
        result.stderr,
        /\nvm-slot: ALE-1: tart run vm-slot-1 stopped with VZErrorDomain Code=1, as when a tart list or tart get reads its disk as it starts, so it boots again\n$/,
      );
      assert.deepEqual(t.lines(), ['ALE-1 start vm-slot-1', 'ALE-1 end']);
      await until(() => t.list().length === 1);

      t.holdStarts();
      const always = t.step('ALE-2', 'true');
      let ended = false;
      const done = always.done.then((result) => {
        ended = true;
        return result;
      });
      await until(() => {
        t.list();
        return ended;
      });
      const failed = await done;
      assert.equal(failed.code, 1);
      assert.match(failed.stderr, /\nvm-slot: ALE-2: tart run vm-slot-1 stopped: Error Domain=VZErrorDomain Code=1 /);
      assert.equal(t.calls().match(/^tart run .*vm-slot-1$/gm)?.length, 4, 'the two runs did not boot twice each');
    },
  );

  test('a clone that a slot left behind, such as after a reboot, is replaced', opts, async () => {
    const t = setup();
    writeFileSync(path.join(t.dir, 'vms', 'vm-slot-1.vm'), '');
    const run = await t.step('ALE-1', 'true').done;
    assert.equal(run.code, 0, run.stderr);
    assert.deepEqual(t.lines(), ['ALE-1 start vm-slot-1', 'ALE-1 end']);
  });

  test(
    'the command exit code comes back, set flags reach tart set, and a malformed call prints usage',
    opts,
    async () => {
      const t = setup();
      assert.equal((await t.run('run', 'ALE-1', '--memory', '4096', '--', 'sh', '-c', 'exit 3').done).code, 3);
      assert.match(t.calls(), /^tart set vm-slot-1 --memory 4096$/m);
      for (const args of [
        ['ALE-1', '--', 'true'],
        ['run', 'ALE-1', '--memory', 'true'],
        ['run', 'ALE-1', '--'],
      ]) {
        const bad = await t.run(...args).done;
        assert.equal(bad.code, 64, args.join(' '));
        assert.match(bad.stderr, /^usage: vm-slot run KEY \[tart set flags\.\.\.\] -- <command>/);
      }
    },
  );

  test('every tart call runs on the VM host over ssh, with its arguments and stdin as given', opts, async () => {
    const t = setup();
    const body = `tart exec "$TART_VM" printf '%s|' 'a b' "c'd" '$HOME' '*' > args
printf 'streamed in' | tart exec -i "$TART_VM" cat > streamed
echo kept | { tart exec "$TART_VM" true; cat; } > kept`;
    const run = await t.run('run', 'ALE-1', '--', 'sh', '-c', body).done;
    assert.equal(run.code, 0, run.stderr);
    const read = (file: string) => readFileSync(path.join(t.dir, file), 'utf8');
    assert.equal(read('args'), `a b|c'd|$HOME|*|`);
    assert.equal(read('streamed'), 'streamed in');
    assert.equal(read('kept'), 'kept\n', "a plain tart call ate the caller's stdin");
    assert.match(t.calls(), /^caffeinate -i tart run --no-graphics vm-slot-1$/m);
    assert.equal(run.stderr, 'vm-slot: ALE-1 boots vm-slot-1 on alex-m5-agent, the VM host\n');
    assert.equal(t.calls('local-calls'), '', 'tart ran on this Mac');
  });

  test(
    'a VM host that does not answer ssh or runs on battery: the run boots its VM on this Mac, says why, and the clone goes after',
    opts,
    async () => {
      const t = setup();
      const away = [
        [
          'down',
          'alex-m5-agent is unreachable over ssh: ssh: connect to host alex-m5-agent port 22: Operation timed out',
        ],
        ['battery', 'alex-m5-agent runs on battery'],
      ] as const;
      for (const [n, [file, why]] of away.entries()) {
        writeFileSync(path.join(t.dir, file), '');
        const run = await t.step(`ALE-${n + 1}`, 'true').done;
        assert.equal(run.code, 0, run.stderr);
        assert.equal(run.stderr, `vm-slot: ALE-${n + 1} boots vm-slot-local-1 on this Mac, ${thisMac}, since ${why}\n`);
        rmSync(path.join(t.dir, file));
        const localSlotFree = () => t.list(t.localTart).length === 1;
        await until(localSlotFree);
        assert.deepEqual(t.list(t.localTart), ['bao-vm stopped']);
      }
      assert.deepEqual(t.lines(), [
        'ALE-1 start vm-slot-local-1',
        'ALE-1 end',
        'ALE-2 start vm-slot-local-1',
        'ALE-2 end',
      ]);
      assert.equal(t.calls(), '', 'tart ran on the VM host');
    },
  );

  test(
    "two runs while the VM host is away: the second waits, naming who holds this Mac's slot, and boots on the VM host once it answers",
    opts,
    async () => {
      const t = setup();
      writeFileSync(path.join(t.dir, 'down'), '');
      const first = t.step('ALE-1', 'until [ -e ALE-1 ]; do sleep 0.05; done');
      await until(() => t.lines().includes('ALE-1 start vm-slot-local-1'));
      const second = t.step('ALE-2', 'true');
      await until(() => second.stderr().includes('waits'));
      await twoMore(t.hostChecks);
      assert.match(
        second.stderr(),
        /^vm-slot: ALE-2 holds slot 1 and waits: alex-m5-agent is unreachable over ssh: ssh: connect to host alex-m5-agent port 22: Operation timed out, and every VM slot on this Mac is held: ALE-1 since \d+:\d\d [AP]M \w+\n$/,
      );
      assert.equal(t.calls('local-calls').match(/^tart run /gm)?.length, 1, 'a second VM booted on this Mac');
      rmSync(path.join(t.dir, 'down'));
      assert.equal((await second.done).code, 0);
      assert.match(second.stderr(), /\nvm-slot: ALE-2 boots vm-slot-1 on alex-m5-agent, the VM host\n$/);
      t.release('ALE-1');
      assert.equal((await first.done).code, 0);
      assert.deepEqual(t.lines(), ['ALE-1 start vm-slot-local-1', 'ALE-2 start vm-slot-1', 'ALE-2 end', 'ALE-1 end']);
    },
  );

  test(
    'a run that finds both slots for the VM host held boots on this Mac once the host goes away, and the next run waits for it',
    opts,
    async () => {
      const t = setup();
      const hold = (key: string) => t.step(key, `until [ -e ${key} ]; do sleep 0.05; done`);
      const first = hold('ALE-1');
      const second = hold('ALE-2');
      await until(() => t.lines().length === 2);
      writeFileSync(path.join(t.dir, 'down'), '');
      const third = hold('ALE-3');
      await until(() => t.lines().includes('ALE-3 start vm-slot-local-1'));
      assert.match(
        third.stderr(),
        /^vm-slot: ALE-3 waits for a VM slot, held by ALE-[12] since .+ and ALE-[12] since .+\nvm-slot: ALE-3 boots vm-slot-local-1 on this Mac, .+, since alex-m5-agent is unreachable over ssh: .+\n$/,
      );
      const fourth = hold('ALE-4');
      await until(() => fourth.stderr().includes('waits'));
      await twoMore(t.slotTries);
      assert.equal(t.calls('local-calls').match(/^tart run /gm)?.length, 1, 'a second VM booted on this Mac');
      t.release('ALE-3');
      await until(() => t.lines().includes('ALE-4 start vm-slot-local-1'));
      rmSync(path.join(t.dir, 'down'));
      for (const key of ['ALE-1', 'ALE-2', 'ALE-4']) t.release(key);
      const results = await Promise.all([first.done, second.done, third.done, fourth.done]);
      assert.deepEqual(
        results.map((r) => r.code),
        [0, 0, 0, 0],
      );
      await until(() => t.list().length === 1 && t.list(t.localTart).length === 1);
    },
  );

  test(
    'a VM started on this Mac outside vm-slot makes a run that falls back wait, so no more VMs run here than vmLocalFallbackSlots',
    opts,
    async () => {
      const t = setup();
      t.startOutside('alex-vm', t.localTart);
      await until(() => t.list(t.localTart).includes('alex-vm running'));
      writeFileSync(path.join(t.dir, 'down'), '');
      const run = t.step('ALE-1', 'true');
      await until(() => run.stderr().includes('running VM'));
      assert.match(run.stderr(), /\nvm-slot: ALE-1 holds slot local-1 and waits for a running VM to stop: alex-vm\n$/);
      execFileSync(t.localTart, ['stop', 'alex-vm']);
      assert.equal((await run.done).code, 0);
      assert.deepEqual(t.lines(), ['ALE-1 start vm-slot-local-1', 'ALE-1 end']);
    },
  );

  test(
    'with vmLocalFallbackSlots 0, an unreachable VM host makes a run wait with one line naming it, and it starts when the host answers',
    opts,
    async () => {
      const t = setup(0, 0);
      writeFileSync(path.join(t.dir, 'down'), '');
      const run = t.step('ALE-1', 'true');
      await until(() => run.stderr().includes('unreachable'));
      await twoMore(t.hostChecks);
      assert.equal(
        run.stderr(),
        'vm-slot: ALE-1 holds slot 1 and waits: alex-m5-agent is unreachable over ssh: ssh: connect to host alex-m5-agent port 22: Operation timed out\n',
      );
      assert.equal(t.calls() + t.calls('local-calls'), '', 'tart ran while the host was unreachable');
      rmSync(path.join(t.dir, 'down'));
      assert.equal((await run.done).code, 0);
      assert.deepEqual(t.lines(), ['ALE-1 start vm-slot-1', 'ALE-1 end']);
    },
  );

  test(
    'a VM host that sends its SSH banner and then goes silent, as alex-m5 did when it woke on 2026-12-01, makes a run with no local slot wait as unreachable, checking again within 30 s',
    opts,
    async () => {
      const t = setup(0, 0);
      const host = await realSshHost(t.dir);
      try {
        host.silence();
        const run = t.step('ALE-1', 'true');
        await until(() => host.gaveUp() > 0, GIVES_UP_WITHIN_MS);
        await until(() => run.stderr().includes('unreachable'));
        assert.match(
          run.stderr(),
          /^vm-slot: ALE-1 holds slot 1 and waits: alex-m5-agent is unreachable over ssh: .+\n$/,
        );
        assert.equal(t.calls(), '', 'tart ran while the host was silent');
        host.speak();
        assert.equal((await run.done).code, 0);
        assert.deepEqual(t.lines(), ['ALE-1 start vm-slot-1', 'ALE-1 end']);
        await until(() => t.list().length === 1);
      } finally {
        host.close();
      }
    },
  );

  test(
    'a VM host that goes silent while a VM boots: a boot check gives up within 30 s, and the VM lives through a second one doing so',
    opts,
    async () => {
      const t = setup(3);
      const host = await realSshHost(t.dir);
      try {
        const run = t.step('ALE-1', 'true');
        await until(() => /^tart run /m.test(t.calls()));
        host.silence();
        await until(() => host.gaveUp() > 0, GIVES_UP_WITHIN_MS);
        await until(() => host.gaveUp() > 1);
        host.speak();
        const result = await run.done;
        assert.equal(result.code, 0, result.stderr);
        assert.deepEqual(t.lines(), ['ALE-1 start vm-slot-1', 'ALE-1 end']);
        assert.equal(t.calls().match(/^tart run /gm)?.length, 1, 'the VM booted again');
        await until(() => t.list().length === 1);
      } finally {
        host.close();
      }
    },
  );

  test(
    'a VM host that goes silent while vm-slot lists its VMs: the list gives up within 30 s, and the run boots once the host answers',
    opts,
    async () => {
      const t = setup();
      const host = await realSshHost(t.dir);
      try {
        writeFileSync(path.join(t.dir, 'hold-list'), '');
        const run = t.step('ALE-1', 'true');
        await until(() => /^tart list /m.test(t.calls()));
        host.silence();
        rmSync(path.join(t.dir, 'hold-list'));
        await until(() => host.gaveUp() > 0, GIVES_UP_WITHIN_MS);
        await until(() => host.gaveUp() > 1);
        host.speak();
        const result = await run.done;
        assert.equal(result.code, 0, result.stderr);
        assert.deepEqual(t.lines(), ['ALE-1 start vm-slot-1', 'ALE-1 end']);
        assert.equal(t.calls().match(/^tart run /gm)?.length, 1, 'the VM booted more than once');
        await until(() => t.list().length === 1);
      } finally {
        host.close();
      }
    },
  );

  test(
    'a swapping VM host makes a run wait, and so does a swapping Mac while the host is away, saying each reason once',
    opts,
    async () => {
      const t = setup();
      writeFileSync(path.join(t.dir, 'swapins'), '30K');
      const run = t.step('ALE-1', 'true');
      await until(() => run.stderr().includes('swaps'));
      writeFileSync(path.join(t.dir, 'local-swapins'), '30K');
      writeFileSync(path.join(t.dir, 'down'), '');
      await until(() => run.stderr().includes('this Mac swaps'));
      await twoMore(t.hostChecks);
      assert.equal(t.calls() + t.calls('local-calls'), '', 'tart ran while both Macs were busy');
      writeFileSync(path.join(t.dir, 'local-swapins'), '1K');
      assert.equal((await run.done).code, 0);
      assert.deepEqual(run.stderr().trim().split('\n'), [
        'vm-slot: ALE-1 holds slot 1 and waits: alex-m5-agent swaps 180000 pages a minute back in, over the 150000 limit',
        'vm-slot: ALE-1 holds slot 1 and waits: alex-m5-agent is unreachable over ssh: ssh: connect to host alex-m5-agent port 22: Operation timed out, and this Mac swaps 180000 pages a minute back in, over the 150000 limit',
        `vm-slot: ALE-1 boots vm-slot-local-1 on this Mac, ${thisMac}, since alex-m5-agent is unreachable over ssh: ssh: connect to host alex-m5-agent port 22: Operation timed out`,
      ]);
      assert.deepEqual(t.lines(), ['ALE-1 start vm-slot-local-1', 'ALE-1 end']);
    },
  );
});
