import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const VM_HOST = path.join(import.meta.dirname, 'vm-host');
const ACCOUNT = ` a b"c\\d'e$f\`g%h `;
const RUN_IN_A_TERMINAL = `
import os, pty, sys, time
pid, fd = pty.fork()
if pid == 0:
    os.execv(sys.argv[1], sys.argv[1:-1])
answers = sys.argv[-1].split('\\n') if sys.argv[-1] else []
out = b''
while True:
    try:
        chunk = os.read(fd, 4096)
    except OSError:
        break
    if not chunk:
        break
    out += chunk
    if chunk.endswith(b': '):
        time.sleep(0.1)
        os.write(fd, answers.pop(0).encode() + b'\\n' if answers else b'\\x04')
sys.stdout.buffer.write(out)
sys.exit(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]) if hasattr(os, 'waitstatus_to_exitcode') else 1)
`;

const FAKE_SECURITY = `
const { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const home = process.env.HOME;
const file = (name) => home + '/' + name;
appendFileSync(file('argv'), process.argv.slice(2).join(' ') + '\\n');
const words = (line) =>
  [...line.matchAll(/"((?:[^"\\\\]|\\\\.)*)"|(\\S+)/g)].map((m) => m[2] ?? m[1].replace(/\\\\(.)/g, '$1'));
const args = process.argv[2] === '-i' ? words(readFileSync(0, 'utf8')) : process.argv.slice(2);
const flag = (name) => args[args.indexOf(name) + 1];
const password = readFileSync(file('keychain'), 'utf8');
if (args.at(-1) !== home + '/Library/Keychains/login.keychain-db') process.exit(50);
const wrongTries = Number(existsSync(file('wrong-tries')) && readFileSync(file('wrong-tries'), 'utf8'));
const wrong = () => {
  writeFileSync(file('wrong-tries'), String(wrongTries + 1));
  console.error('security: ' + args.join(' ') + ': The user name or passphrase you entered is not correct.');
  process.exit(51);
};
if (args[0] === 'unlock-keychain') {
  if (flag('-p') !== password && !existsSync(file('desktop-login'))) wrong();
  writeFileSync(file('unlocked'), '');
} else if (args[0] === 'set-keychain-password') {
  if (existsSync(file('refuse'))) process.exit(1);
  if (wrongTries >= 2 || flag('-o') !== password) wrong();
  rmSync(file('wrong-tries'), { force: true });
  writeFileSync(file('keychain'), flag('-p'));
  if (flag('-p') !== password && existsSync(file('crash-after-change'))) {
    rmSync(file('crash-after-change'));
    process.kill(Number(readFileSync(file('script-pid'), 'utf8')), 'SIGKILL');
  }
} else if (args[0] === 'set-keychain-settings') {
  writeFileSync(file('auto-lock-off'), '');
} else process.exit(2);
`;

function setup() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'vm-host-'));
  const home = path.join(dir, 'home');
  const bin = path.join(dir, 'bin');
  mkdirSync(home);
  mkdirSync(bin);
  const script = (name: string, body: string) => {
    writeFileSync(path.join(bin, name), body);
    chmodSync(path.join(bin, name), 0o755);
  };
  writeFileSync(path.join(dir, 'security.cjs'), FAKE_SECURITY);
  script('security', `#!/bin/sh\nexec '${process.execPath}' '${dir}/security.cjs' "$@"\n`);
  script('id', `#!/bin/sh\necho "\${FAKE_USER:-agent}"\n`);
  script('caffeinate', `#!/bin/sh\nshift\nexec "$@"\n`);
  script('tart', `#!/bin/sh\n[ -e "$HOME/unlocked" ] && s=unlocked || s=locked\necho "tart $* with the keychain $s"\n`);
  script(
    'ssh',
    `#!/bin/sh
while [ $# -gt 0 ]; do case $1 in -n) shift ;; -o) shift 2 ;; *) break ;; esac; done
shift
exec sh -c "$*"
`,
  );
  const at = (name: string) => path.join(home, name);
  writeFileSync(at('keychain'), ACCOUNT);
  const env = { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}` };
  const stored = at('.config/vm-host/login-keychain-password');
  const read = (file: string) => (existsSync(file) ? readFileSync(file, 'utf8') : '');
  const outputs: string[] = [];
  const keychain = (args: string[], answers: string[] = [], user = 'agent') => {
    const wrapper = path.join(dir, 'start');
    writeFileSync(wrapper, `#!/bin/sh\necho $$ > "$HOME/script-pid"\nexec '${VM_HOST}/agent-keychain' "$@"\n`);
    chmodSync(wrapper, 0o755);
    const run = spawnSync('python3', ['-c', RUN_IN_A_TERMINAL, wrapper, ...args, answers.join('\n')], {
      env: { ...env, FAKE_USER: user },
      encoding: 'utf8',
      timeout: 60_000,
    });
    outputs.push(run.stdout + run.stderr);
    return { ok: run.status === 0, output: run.stdout + run.stderr };
  };
  const tart = (...args: string[]) => {
    const run = spawnSync(path.join(VM_HOST, 'tart'), args, { env, encoding: 'utf8', timeout: 60_000 });
    outputs.push(run.stdout + run.stderr);
    return run;
  };
  const assertNoPasswordSeen = () => {
    const passwords = [ACCOUNT, read(at('keychain')), read(stored).trim()].filter(Boolean);
    for (const shown of [...outputs, read(at('argv'))])
      for (const password of passwords) assert.ok(!shown.includes(password), `a password shows in: ${shown}`);
  };
  return {
    home,
    stored,
    keychain,
    tart,
    assertNoPasswordSeen,
    password: () => read(at('keychain')),
    storedPassword: () => read(stored).trim(),
    files: () => (existsSync(path.dirname(stored)) ? readdirSync(path.dirname(stored)) : []),
    has: (name: string) => existsSync(at(name)),
    put: (name: string) => writeFileSync(at(name), ''),
    remove: (name: string) => rmSync(at(name)),
  };
}

test('tart run unlocks the keychain from the password file first, and no other tart call does', () => {
  const t = setup();
  t.keychain([], [ACCOUNT]);
  assert.equal(t.tart('list').stdout, 'tart list with the keychain locked\n');
  const run = t.tart('run', '--no-graphics', 'a vm');
  assert.equal(run.stdout, 'tart run --no-graphics a vm with the keychain unlocked\n');
  assert.equal(run.stderr, '');
  t.assertNoPasswordSeen();
});

test('with no password file, tart run starts the VM and never calls security', () => {
  const t = setup();
  const run = t.tart('run', 'vm');
  assert.equal(run.stdout, 'tart run vm with the keychain locked\n');
  assert.equal(run.stderr, '');
  assert.equal(t.has('argv'), false);
});

test('when the unlock fails, tart run says so and starts the VM anyway', () => {
  const t = setup();
  t.keychain([], [ACCOUNT]);
  writeFileSync(path.join(t.home, 'keychain'), 'changed by hand');
  const run = t.tart('run', 'vm');
  assert.equal(run.stdout, 'tart run vm with the keychain locked\n');
  assert.equal(run.stderr, 'vm-host: the stored password did not unlock the login keychain\n');
  t.assertNoPasswordSeen();
});

test('setup stores a random password only its user can read, turns off auto-lock, and a rerun changes nothing', () => {
  const t = setup();
  assert.equal(t.keychain([], [ACCOUNT]).ok, true);
  assert.match(t.password(), /^[0-9a-f]{64}$/);
  assert.equal(t.storedPassword(), t.password());
  assert.equal(statSync(t.stored).mode & 0o777, 0o600);
  assert.equal(t.has('auto-lock-off'), true);
  const password = t.password();
  const again = t.keychain([]);
  assert.equal(again.ok, true);
  assert.match(again.output, /already set up/);
  assert.equal(t.password(), password);
  assert.deepEqual(t.files(), ['login-keychain-password']);
  t.assertNoPasswordSeen();
});

test('a mistyped account password changes nothing, even with the desktop logged in, and setup asks again', () => {
  const t = setup();
  t.put('desktop-login');
  const wrong = t.keychain([], ['not it']);
  assert.equal(wrong.ok, false);
  assert.match(wrong.output, /refused that password/);
  assert.equal(t.password(), ACCOUNT);
  assert.equal(existsSync(t.stored), false);
  t.remove('wrong-tries');
  assert.equal(t.keychain([], [ACCOUNT]).ok, true);
  assert.equal(t.storedPassword(), t.password());
  t.assertNoPasswordSeen();
});

test('one typo costs one of the two tries macOS allows, so the right password works next', () => {
  const t = setup();
  assert.equal(t.keychain([], ['not it', ACCOUNT]).ok, true);
  assert.equal(t.storedPassword(), t.password());
});

test('a setup killed right after it changed the keychain finishes on a rerun, without the account password', () => {
  const t = setup();
  t.put('crash-after-change');
  assert.equal(t.keychain([], [ACCOUNT]).ok, false);
  assert.notEqual(t.password(), ACCOUNT);
  assert.equal(existsSync(t.stored), false);
  assert.equal(t.keychain([]).ok, true);
  assert.equal(t.storedPassword(), t.password());
  t.assertNoPasswordSeen();
});

test('a setup killed before it changed the keychain gives the keychain the password it had written', () => {
  const t = setup();
  const written = 'ab'.repeat(32);
  mkdirSync(path.dirname(t.stored), { recursive: true });
  writeFileSync(`${t.stored}.new`, `${written}\n`);
  assert.equal(t.keychain([], [ACCOUNT]).ok, true);
  assert.equal(t.password(), written);
  assert.equal(t.storedPassword(), written);
});

test('a rerun while macOS blocks every password keeps the one an interrupted setup gave the keychain', () => {
  const t = setup();
  t.put('crash-after-change');
  t.keychain([], [ACCOUNT]);
  writeFileSync(path.join(t.home, 'wrong-tries'), '2');
  assert.equal(t.keychain([], [ACCOUNT]).ok, false);
  t.remove('wrong-tries');
  assert.equal(t.keychain([]).ok, true);
  assert.equal(t.storedPassword(), t.password());
  t.assertNoPasswordSeen();
});

test('a setup killed while it wrote the new password starts that password over', () => {
  const t = setup();
  mkdirSync(path.dirname(t.stored), { recursive: true });
  writeFileSync(`${t.stored}.new`, 'abc');
  assert.equal(t.keychain([], [ACCOUNT]).ok, true);
  assert.match(t.password(), /^[0-9a-f]{64}$/);
  assert.equal(t.storedPassword(), t.password());
});

test('--undo gives the keychain the account password again, deletes the file, and a rerun has nothing to do', () => {
  const t = setup();
  t.keychain([], [ACCOUNT]);
  assert.equal(t.keychain(['--undo'], [ACCOUNT, 'a typo']).ok, false);
  assert.equal(t.storedPassword(), t.password());
  assert.equal(t.keychain(['--undo'], [ACCOUNT, ACCOUNT]).ok, true);
  assert.equal(t.password(), ACCOUNT);
  assert.deepEqual(t.files(), []);
  const again = t.keychain(['--undo']);
  assert.equal(again.ok, true);
  assert.match(again.output, /nothing to undo/);
  t.assertNoPasswordSeen();
});

test('an --undo killed right after it changed the keychain finishes on a rerun', () => {
  const t = setup();
  t.keychain([], [ACCOUNT]);
  t.put('crash-after-change');
  assert.equal(t.keychain(['--undo'], [ACCOUNT, ACCOUNT]).ok, false);
  assert.equal(t.password(), ACCOUNT);
  assert.equal(existsSync(t.stored), false);
  assert.equal(t.keychain(['--undo'], [ACCOUNT, ACCOUNT]).ok, true);
  assert.equal(t.password(), ACCOUNT);
  assert.deepEqual(t.files(), []);
});

test('an --undo the keychain refuses keeps the stored password, and setup puts it back in use', () => {
  const t = setup();
  t.keychain([], [ACCOUNT]);
  const password = t.password();
  t.put('refuse');
  assert.equal(t.keychain(['--undo'], [ACCOUNT, ACCOUNT]).ok, false);
  t.remove('refuse');
  assert.equal(t.password(), password);
  assert.equal(t.keychain([]).ok, true);
  assert.equal(t.storedPassword(), password);
});

test('it refuses any user but agent, a home that agent does not own, and stdin that is no terminal', () => {
  const t = setup();
  assert.match(t.keychain([], [ACCOUNT], 'alex').output, /run it as the user agent/);
  const script = path.join(VM_HOST, 'agent-keychain');
  const env = { ...process.env, PATH: `${path.dirname(t.home)}/bin:${process.env.PATH}` };
  const start = (home: string) =>
    spawnSync(script, { env: { ...env, HOME: home }, input: `${ACCOUNT}\n`, encoding: 'utf8' });
  if (process.getuid!() !== 0) assert.match(start('/').stderr, /run it as the user agent/);
  assert.match(start(t.home).stderr, /needs a terminal/);
  assert.equal(t.password(), ACCOUNT);
  assert.equal(existsSync(t.stored), false);
});
