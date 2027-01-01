import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  backgroundListHint,
  changesCheckout,
  findHint,
  grepHint,
  heavySlotCommand,
  launchGuard,
  mergeHint,
  nextDevHint,
  nextDevTwiceHint,
  notRunNote,
  prHint,
  osascriptHint,
  pipeHint,
  publishHint,
  registerSearchGuard,
  searchGuardReason,
  sharedWrites,
  sharedWriteHint,
  slowdownHint,
} from '../../extensions/pstack/search-guard.ts';
import { until } from '../until.mjs';

/** @typedef {(event: object, ctx: object) => unknown} Handler */

const home = '/Users/someone';
const repo = '/Users/someone/dev/app';

/** @param {string} command @param {string} [cwd] */
const reason = (command, cwd = repo) => searchGuardReason(command, cwd, home);

test('blocks recursive grep without --exclude-dir', () => {
  for (const command of [
    'grep -r foo .',
    'grep -R foo src',
    'grep -rn "needle" tests web',
    'grep -inR needle .',
    'grep --recursive needle .',
    'grep --dereference-recursive needle .',
    'grep -d recurse needle .',
    'grep --directories=recurse needle .',
    'egrep -r "a|b" .',
    '/usr/bin/grep -r foo .',
    'grep -rn foo tests web 2>/dev/null | head -20',
    'cd web && grep -rl foo . | wc -l',
    'LC_ALL=C grep -r foo .',
    'timeout 10 grep -r foo .',
    'xargs -n 1 grep -r foo',
    'bash -lc "grep -r foo ."',
    'echo $(grep -r foo .)',
    'echo `grep -r foo .`',
    'cat <(grep -r foo .)',
    'echo "$(grep -r foo .)"',
    'echo "found: `grep -r foo .`"',
    'x="$(echo "$(grep -r foo .)")"',
    "bash -c 'echo $(grep -r foo .)'",
    '(grep -r foo .)',
    'grep -r foo . &',
    'grep -e bar -r foo .',
    'grep -A3 -r foo .',
    'ls\ngrep -r foo .',
    'grep -r \\\n  foo .',
  ])
    assert.equal(reason(command), grepHint, command);
});

test('allows grep that is not an unbounded recursive walk', () => {
  for (const command of [
    'grep -rn foo --exclude-dir=node_modules .',
    'grep -r --exclude-dir node_modules foo .',
    'grep -n foo src/index.ts',
    'grep -e -r file.txt',
    'grep -- -r file.txt',
    'ps aux | grep node',
    'git grep -n foo',
    'rg -n foo',
    'echo "grep -r foo ."',
    "echo 'grep -r foo .'",
    'printf "%s" x > grep-r.txt',
    '# grep -r foo .\nls',
    "cat <<'EOF' > notes.sh\ngrep -r foo .\nfind / -name x\nEOF\nls",
    'cat <<-EOF\n\tgrep -r foo .\n\tEOF',
    'grep --include -r foo file.txt',
  ])
    assert.equal(reason(command), undefined, command);
});

test('blocks find rooted at home, root, or a folder above home', () => {
  for (const command of [
    'find ~ -name "*.plist"',
    'find ~/ -name x',
    'find / -name rg 2>/dev/null',
    'find $HOME -name x',
    'find "${HOME}" -type d -name node_modules',
    'find /Users -name x',
    'find /Users/someone -name x',
    'find /opt/homebrew ~ -name x',
    'find /* -name x',
    'find -L ~ -name x',
    'find ~ -maxdepth 6 -name x',
    'find . -name x',
    'cd && find . -name x',
    'cd ~/dev && cd .. && find . -name x',
    'sudo find / -name x',
    'sh -c "find / -name x"',
    'echo "$(find / -name x)"',
    'cd ~ && find . -name x',
    'bash -c "cd ~ && find . -name x"',
    '(cd ~ && find . -name x)',
  ])
    assert.equal(reason(command, command.startsWith('find .') ? home : repo), findHint, command);
});

test('allows find under a narrower root or with a shallow depth', () => {
  for (const command of [
    'find . -name x',
    'find src -name "*.ts"',
    'find /opt/homebrew/bin -name rg',
    'find ~/dev/app -name x',
    'find ~ -maxdepth 2 -name x',
    'find / -maxdepth 1 -type d',
    'cd ~/dev/app && find . -name x',
    'find $SOMEWHERE -name x',
    'echo "find / -name x"',
    'fd x ~',
  ])
    assert.equal(reason(command), undefined, command);
  assert.equal(reason('cd ~/dev/app && find . -name x', home), undefined);
  assert.equal(reason('cd - && find . -name x', home), undefined);
});

test('a cd in a child shell does not move later commands in the parent', () => {
  for (const command of [
    'bash -c "cd ~" && find . -name x',
    "sh -c 'cd /'; find . -name x",
    '(cd ~) && find . -name x',
    'echo "$(cd ~)" && find . -name x',
    'x=$(cd ~ && pwd); find . -name x',
    'echo `cd ~` && find . -name x',
    'cd ~ | true; find . -name x',
    'cd ~ & find . -name x',
  ])
    assert.equal(reason(command), undefined, command);
});

test('blocks osascript in any form', () => {
  for (const command of [
    `osascript -e 'tell application "Finder" to delete POSIX file "/Applications/App.app"'`,
    `osascript -e 'quit app "App"'`,
    `osascript -e 'tell application "System Events" to keystroke "v" using command down'`,
    'osascript -l JavaScript -e "Application(\'Finder\').home()"',
    'osascript ~/scripts/quit.scpt',
    '/usr/bin/osascript -e "beep"',
    'sleep 1 && osascript -e "beep"',
    'bash -c "osascript -e beep"',
    'echo $(osascript -e "path to desktop")',
    'osascript <<EOF\ntell application "Finder" to activate\nEOF',
  ])
    assert.equal(reason(command), osascriptHint, command);
});

test('allows commands that only mention osascript', () => {
  for (const command of [
    'echo "osascript -e beep"',
    'rg -n osascript src',
    'mv /Applications/App.app ~/.Trash/',
    'pkill -x App',
  ])
    assert.equal(reason(command), undefined, command);
});

test('blocks a PR merge while JOB_RUNNER_NO_MERGE is set, and only then', () => {
  const noMerge = { JOB_RUNNER_NO_MERGE: '1' };
  const merges = [
    'gh pr merge --squash https://github.com/owner/app/pull/7',
    'gh pr merge 7 --auto --squash',
    'gh --repo owner/app pr merge 7 --squash',
    'gh -R owner/app pr merge 7 --squash',
    'gh pr --repo owner/app merge 7 --squash',
    'gh pr -R owner/app merge 7',
    'gh --repo=owner/app pr merge 7',
    'gh -Rowner/app pr merge 7',
    'gh pr merge -R owner/app 7',
    'gh -R owner/app api -X PUT repos/owner/app/pulls/7/merge',
    'GH_TOKEN=x gh pr merge 7',
    '/opt/homebrew/bin/gh pr merge 7',
    'gh pr checks 7 --watch && gh pr merge 7 --squash',
    'bash -c "gh pr merge 7"',
    'gh api -X PUT repos/owner/app/pulls/7/merge -f merge_method=squash',
    'gh api graphql -f query=\'mutation { mergePullRequest(input: {pullRequestId: "x"}) { clientMutationId } }\'',
    'gh api graphql -f query=\'mutation { enablePullRequestAutoMerge(input: {pullRequestId: "x"}) { clientMutationId } }\'',
  ];
  for (const command of merges) {
    assert.equal(searchGuardReason(command, repo, home, noMerge), mergeHint, command);
    assert.equal(
      searchGuardReason(command, repo, home, {}),
      undefined,
      `merges are fine without the variable: ${command}`,
    );
    assert.equal(
      searchGuardReason(command, repo, home, { JOB_RUNNER_NO_MERGE: '' }),
      undefined,
      `an empty value is unset: ${command}`,
    );
  }
  for (const command of [
    'gh pr create --fill',
    'gh pr checks 7 --watch',
    'gh -R owner/app pr view 7',
    'gh pr --repo owner/app checks 7',
    'gh -R merge pr view 7',
    'gh pr view 7 --json mergedAt,mergeStateStatus',
    'gh api repos/owner/app/pulls/7',
    'echo "gh pr merge 7"',
    'git merge origin/main',
  ])
    assert.equal(searchGuardReason(command, repo, home, noMerge), undefined, command);
});

test("in a runner lead's session, blocks gh opening a PR or setting its title or body, and sends it to ticket.ts pr", () => {
  const lead = { JOB_RUNNER_HEAVY_SLOT: '/runner/heavy-slot run ALE-7' };
  for (const command of [
    'gh pr create --title T --body-file pr.md',
    'gh -R owner/app pr create --fill',
    'git push -u origin HEAD && gh pr create --title T --body B',
    'gh pr edit 7 --body-file pr.md',
    'gh pr edit 7 -t "New title"',
    'gh pr edit --body=B',
    'bash -c "gh pr create --fill"',
  ]) {
    assert.equal(searchGuardReason(command, repo, home, lead), prHint, command);
    assert.equal(searchGuardReason(command, repo, home, {}), undefined, `fine outside a lead: ${command}`);
  }
  for (const command of [
    'gh pr view 7 --json body',
    'gh pr edit 7 --add-label ready',
    'gh pr list --head job/ale-7-x --state all',
    'ticket.ts pr "Title" pr.md',
  ])
    assert.equal(searchGuardReason(command, repo, home, lead), undefined, command);
});

test('blocks an && or || list that ends in &, since the shell sends the whole list to the background', () => {
  for (const command of [
    'git add -A && git commit -m x && nohup ./run.sh > log 2>&1 &',
    'git commit -m x && nohup ./run.sh > log 2>&1 & echo $!',
    'npm run build || nohup ./run.sh > log 2>&1 &',
    'git fetch && git log -1 | cat && nohup ./run.sh &',
    'git status; npm run build && nohup ./run.sh &',
    'npm run build &&\n  nohup ./run.sh > log 2>&1 &',
    'bash -c "npm run build && nohup ./run.sh &"',
  ])
    assert.equal(reason(command), backgroundListHint, command);
  for (const command of [
    'nohup ./run.sh > log 2>&1 & echo $!',
    'cd app; nohup ./run.sh > log 2>&1 & echo $!',
    'npm run build && echo built',
    'git log -1 | cat &',
    'echo "a && b &"',
  ])
    assert.equal(reason(command), undefined, command);
  assert.match(backgroundListHint, /nohup .*& echo \$!/u, 'the hint names the fix');
});

test('blocks a publishing step that follows ; & or a line break, since it runs even when the step before it failed', () => {
  for (const command of [
    'git commit -m x; git push',
    'git commit -m x\ngit push --force-with-lease',
    'git commit -m x || true; git push',
    'git commit -m x & git push',
    'git -C app commit -m x; git -C app push origin HEAD',
    'gh pr checks 7; gh pr merge 7 --squash',
    'gh pr merge 7 --squash; ticket.ts done ALE-1',
    'gh pr merge 7 --squash; ~/dev/runner/ticket.ts done ALE-1',
    'if git commit -m x; then echo ok; fi; git push',
    'git commit -F - <<EOF\nmsg\nEOF\ngit push',
    'bash -c "git commit -m x; git push"',
    'set -e; git commit -m x && echo ok; git push',
    'set -euo pipefail\ngit commit -m x\ngit push',
  ])
    assert.equal(reason(command), publishHint, command);
  for (const command of [
    'git commit -m x && git push',
    'git commit -m x &&\n  git push',
    'git status; git log -1',
    'git push; git status',
    'git push',
    '# push now\ngit push',
    'git push origin a || git push -u origin a',
    'if git commit -m x; then git push; fi',
    'for b in a c; do\n  git push origin $b\ndone',
    'gh pr view 7; ticket.ts show',
    'echo "x; git push"',
  ])
    assert.equal(reason(command), undefined, command);
  assert.match(publishHint, /&&/u, 'the hint names the fix');
});

test('blocks a publishing step joined with && after a pipe, since the pipe hides the exit of the steps that feed it', () => {
  for (const command of [
    'gh pr merge 1 --squash 2>&1 | tail -2 && ticket.ts done ALE-1',
    'git push 2>&1 | tail -1 && ticket.ts done ALE-1',
    'gh pr merge 7 --squash 2>&1 | tail -2 && git fetch && ticket.ts done ALE-1',
    'git push |& tee push.log && ticket.ts done ALE-1',
    'git commit -m x | tail -1 && git push',
    'npm test 2>&1 | tail -5 && git rebase main && git push --force-with-lease',
    'bash -c "gh pr merge 1 | tail -2 && ticket.ts done ALE-1"',
  ])
    assert.equal(reason(command), pipeHint, command);
  for (const command of [
    'gh pr merge 1 --squash && ticket.ts done ALE-1',
    'git log | head -5 && git status',
    'gh pr merge 1 --squash 2>&1 | tail -2',
    'git log | head -5\ngit commit -m x && git push',
    'git diff | head; git commit -m x && git push',
  ])
    assert.equal(reason(command), undefined, command);
  assert.match(pipeHint, /pipe.*hides.*exit/u, "the hint says the pipe hides the publishing step's exit");
});

test('blocks git stash only in a repo with a linked worktree', (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'stash-guard-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  /** @param {string} dir @param {string[]} args */
  const git = (dir, ...args) =>
    execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { stdio: 'ignore' });
  /** @param {string} command @param {string} dir */
  const check = (command, dir) => searchGuardReason(command, dir, root);
  /** @param {string} command @param {string} dir */
  const assertBlocked = (command, dir) => {
    const reason = check(command, dir) ?? '';
    for (const alternative of [/git commit/u, /git worktree add/u, /git diff/u, /git apply/u])
      assert.match(reason, alternative, `${command} in ${dir}`);
  };
  const main = join(root, 'main');
  const linked = join(root, 'linked');
  const plain = join(root, 'plain');
  for (const dir of [main, plain]) {
    git(root, 'init', '-q', dir);
    git(dir, 'commit', '-q', '--allow-empty', '-m', 'init');
  }
  const writes = [
    'git stash',
    'git stash -u',
    'git stash push -m fix',
    'git stash save fix',
    'git stash pop',
    'git stash apply stash@{0}',
    'git stash drop',
    'git stash clear',
    'git stash branch tmp',
  ];
  const reads = ['git stash list', 'git stash show -p', 'git stash create'];

  for (const command of [...writes, ...reads]) assert.equal(check(command, main), undefined, command);

  git(main, 'worktree', 'add', '-q', linked);
  git(main, 'worktree', 'add', '-q', '--detach', join(root, 'linked two'));
  for (const dir of [main, linked]) {
    for (const command of writes) assertBlocked(command, dir);
    for (const command of reads) assert.equal(check(command, dir), undefined, `${command} in ${dir}`);
  }
  for (const command of [
    `git -C ${main} stash pop`,
    'git -C ~/main stash pop',
    'git -C $HOME/linked stash',
    `cd ${linked} && git stash`,
    'cd ~/linked && git stash drop',
    'git -C ~/"linked two" stash',
    "git -C ~/'linked two' stash pop",
    'git -C ~/linked\\ two stash apply',
    `git -c core.pager=cat --no-pager -C ${linked} stash push`,
    `bash -c "cd ${main} && git stash pop"`,
  ])
    assertBlocked(command, plain);
  for (const command of writes) assert.equal(check(command, plain), undefined, command);
  assert.equal(check('git -C ~/plain stash', main), undefined);
  assert.equal(check(`cd ${plain} && git stash`, main), undefined);
  assert.equal(check('git -C ~/"plain" stash', main), undefined);
  for (const command of ["git -C '~/main' stash", 'git -C "~/linked two" stash', 'git -C \\~/main stash']) {
    assert.equal(check(command, plain), undefined, `a quoted ~ names a folder called ~: ${command}`);
  }
  assert.equal(check('git stash', root), undefined, 'outside any repo');
});

for (const shell of ['/bin/bash', '/bin/sh', '/bin/zsh'].filter((path) => existsSync(path)))
  test(`git reset --soft runs only onto a base the branch contains when the reset runs, in ${shell}`, (t) =>
    checkSoftReset(t, shell));

/** @param {import('node:test').TestContext} t @param {string} shell */
async function checkSoftReset(t, shell) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'reset-guard-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@t',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@t',
    GIT_CONFIG_GLOBAL: '/dev/null',
  };
  /** @type {Map<string, Handler>} */
  const handlers = new Map();
  registerSearchGuard(
    /** @type {any} */ ({
      on(/** @type {string} */ name, /** @type {Handler} */ fn) {
        handlers.set(name, fn);
      },
    }),
  );
  /** @param {string} command @param {string} cwd */
  const runAsPi = async (command, cwd) => {
    const input = { command };
    assert.equal(await handlers.get('tool_call')?.({ toolName: 'bash', input }, { cwd }), undefined, command);
    return spawnSync(shell, ['-c', input.command], { cwd, env, encoding: 'utf8' });
  };
  /** @param {string} cwd @param {string} script */
  const sh = (cwd, script) => execFileSync('/bin/bash', ['-ec', script], { cwd, env, encoding: 'utf8' }).trim();

  const upstream = join(root, 'upstream');
  sh(root, `git init -q -b main upstream && cd upstream && echo old > theirs && git add . && git commit -qm base`);
  /** @param {string} name */
  const branch = (name) => {
    sh(root, `git clone -q upstream ${name} && cd ${name} && git switch -qc job && echo mine > mine`);
    sh(join(root, name), 'git add . && git commit -qm one && echo more >> mine && git commit -qam two');
    return join(root, name);
  };
  const behind = branch('behind');
  const unfetched = branch('unfetched');
  const current = branch('current');
  const rebasesFirst = branch('rebases-first');
  sh(upstream, 'echo new > theirs && git commit -qam theirs');
  sh(behind, 'git fetch -q');
  sh(current, 'git fetch -q && git rebase -q origin/main');
  sh(rebasesFirst, 'git fetch -q');

  const squash = 'git reset -q && git add -A && git commit -qm squashed';
  const tip = sh(behind, 'git rev-parse HEAD');
  for (const command of [
    `git reset -q --soft origin/main && ${squash}`,
    `git reset origin/main --soft && ${squash}`,
    `B=$(git rev-parse origin/main); git reset --soft $B && ${squash}`,
    `cd / && git -C '${behind}' -c core.pager=cat reset --soft origin/main && cd '${behind}' && ${squash}`,
  ]) {
    const refused = await runAsPi(command, behind);
    assert.notEqual(refused.status, 0, command);
    assert.match(refused.stderr, /git rebase \S/u, command);
    assert.match(refused.stderr, /git reset --soft \$\(git merge-base HEAD \S+\)/u, command);
    assert.equal(sh(behind, 'git rev-parse HEAD'), tip, command);
  }
  const fetchedFirst = await runAsPi(`git fetch -q && git reset -q --soft origin/main && ${squash}`, unfetched);
  assert.match(fetchedFirst.stderr, /git rebase origin\/main/u, 'a base that moved earlier in the same call');

  for (const [dir, command] of /** @type {const} */ ([
    [current, `git reset -q --soft origin/main && ${squash}`],
    [rebasesFirst, `git rebase -q origin/main && git reset -q --soft origin/main && ${squash}`],
    [unfetched, `git reset -q --soft $(git merge-base HEAD origin/main) && ${squash}`],
  ])) {
    const ran = await runAsPi(command, dir);
    assert.equal(ran.status, 0, `${command}: ${ran.stderr}`);
    assert.equal(sh(dir, 'git diff --name-only origin/main...HEAD'), 'mine', command);
    assert.equal(sh(dir, 'git rev-list --count $(git merge-base HEAD origin/main)..HEAD'), '1', command);
  }
  for (const undo of ['ORIG_HEAD', 'HEAD@{1}']) {
    const undone = await runAsPi(`git reset -q --soft HEAD~1 && git reset -q --soft ${undo}`, behind);
    assert.equal(undone.status, 0, undone.stderr);
    assert.equal(sh(behind, 'git rev-parse HEAD'), tip, undo);
  }
  const unknown = await runAsPi('git reset --soft nowhere', behind);
  assert.match(unknown.stderr, /ambiguous argument 'nowhere'/u, "git's own error for a base that does not exist");
}

for (const shell of ['/bin/bash', '/bin/sh', '/bin/zsh'].filter((path) => existsSync(path)))
  test(`git grep -E finds what \\b, \\w, \\s and \\d mean, in ${shell} (ALE-2456)`, async (t) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'git-grep-guard-')));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' };
    execFileSync('git', ['init', '-q'], { cwd: root });
    mkdirSync(join(root, 'sub'));
    writeFileSync(join(root, 'sub/a.txt'), 'a word here\nswordfish 42\n-E\n');
    writeFileSync(join(root, 'b.txt'), 'word\n');
    execFileSync('git', ['add', '.'], { cwd: root });
    /** @type {Map<string, Handler>} */
    const handlers = new Map();
    registerSearchGuard(
      /** @type {any} */ ({
        on(/** @type {string} */ name, /** @type {Handler} */ fn) {
          handlers.set(name, fn);
        },
      }),
    );
    /** @param {string} command */
    const guarded = async (command) => {
      const input = { command };
      assert.equal(await handlers.get('tool_call')?.({ toolName: 'bash', input }, { cwd: root }), undefined, command);
      return input.command;
    };
    for (const [command, found] of /** @type {[string, string][]} */ ([
      [String.raw`git grep -E '\bword\b'`, 'b.txt:word\nsub/a.txt:a word here\n'],
      [String.raw`git grep -E "\bword\b"`, 'b.txt:word\nsub/a.txt:a word here\n'],
      [String.raw`git grep -nE '\bword\b'`, 'b.txt:1:word\nsub/a.txt:1:a word here\n'],
      [String.raw`git grep -E -e '\w+' -- b.txt`, 'b.txt:word\n'],
      [String.raw`git grep -hoEe '\d+'`, '42\n'],
      [String.raw`git grep -h -e 'a\sword' --extended-regexp`, 'a word here\n'],
      [String.raw`git grep -h -A 1 -E '\bword ' -- sub`, 'a word here\nswordfish 42\n'],
      [String.raw`git grep -hE -- '\bword$'`, 'word\n'],
      [String.raw`git grep -h -E -e -E -e '\d'`, 'swordfish 42\n-E\n'],
      [String.raw`git grep -hE \( -e '\bword' --and -e here \)`, 'a word here\n'],
      [String.raw`cd sub && git grep -hE '\bword\b'`, 'a word here\n'],
      [String.raw`git -C sub -c color.ui=never grep -hE '\bword\b'`, 'a word here\n'],
      [String.raw`P='\bword\b'; for d in sub; do echo "$(git grep -hE "$P" -- $d | wc -l | tr -d ' ')"; done`, '1\n'],
      [String.raw`git grep -hE '\bnowhere\b' || echo none`, 'none\n'],
      [String.raw`git grep -hE -F '\bword' || echo none`, 'none\n'],
      [String.raw`git reset -q --soft 2>/dev/null; git grep -hE '\bword\b' -- b.txt`, 'word\n'],
    ])) {
      const ran = spawnSync(shell, ['-c', await guarded(command)], { cwd: root, env, encoding: 'utf8' });
      assert.equal(ran.stdout, found, `${command}: ${ran.stderr}`);
    }
    for (const command of [
      `git grep -E 'a|b'`,
      String.raw`git grep -P '\bword'`,
      String.raw`git grep '\bword'`,
      String.raw`grep -E '\bword' b.txt`,
      String.raw`git log -E --grep '\bword'`,
    ])
      assert.equal(await guarded(command), command, 'runs unchanged');
  });

test('the tool_call hook blocks only bash calls that trip the guard', async () => {
  /** @type {Map<string, Handler>} */
  const handlers = new Map();
  registerSearchGuard(
    /** @type {any} */ ({
      on(/** @type {string} */ name, /** @type {Handler} */ fn) {
        handlers.set(name, fn);
      },
    }),
  );
  const onToolCall = handlers.get('tool_call');
  assert.ok(onToolCall);
  const ctx = { cwd: repo };
  /** @param {string} toolName @param {Record<string, unknown>} input */
  const call = (toolName, input) => onToolCall({ type: 'tool_call', toolCallId: 'call', toolName, input }, ctx);
  /** @param {string} hint */
  const blocked = (hint) => ({ block: true, reason: `${notRunNote} ${hint}` });
  assert.match(notRunNote, /nothing in this call ran/u);
  assert.deepEqual(await call('bash', { command: 'grep -rn foo .' }), blocked(grepHint));
  assert.deepEqual(await call('bash', { command: 'find / -name foo' }), blocked(findHint));
  assert.deepEqual(await call('bash', { command: `osascript -e 'quit app "App"'` }), blocked(osascriptHint));
  assert.deepEqual(
    await call('bash', { command: 'git add -A && git commit -m x && nohup ./run.sh > log 2>&1 &' }),
    blocked(backgroundListHint),
  );
  assert.deepEqual(await call('bash', { command: 'git commit -m x; git push' }), blocked(publishHint));
  assert.deepEqual(
    await call('bash', { command: 'gh pr merge 1 --squash 2>&1 | tail -2 && ticket.ts done ALE-1' }),
    blocked(pipeHint),
  );
  assert.equal(await call('bash', { command: 'rg -n foo' }), undefined);
  assert.equal(await call('bash', { command: 'gh pr merge 7' }), undefined);
  process.env.JOB_RUNNER_NO_MERGE = '1';
  try {
    assert.deepEqual(await call('bash', { command: 'gh pr merge 7' }), blocked(mergeHint));
  } finally {
    delete process.env.JOB_RUNNER_NO_MERGE;
  }
  assert.equal(await call('read', { path: 'grep -r' }), undefined);
});

const heavySlot = '/runner/heavy-slot run ALE-7';
const lead = { JOB_RUNNER_HEAVY_SLOT: heavySlot };

test("a runner lead's test suites run in the heavy slot, waiting half the call's timeout", () => {
  for (const command of [
    'npm test',
    'npm t',
    'npm run test:fast',
    'npm run testAll',
    'npm run check',
    'npm --prefix wp-poc run check',
    'npx vitest run',
    'npx --yes vitest run',
    'npx vitest run --reporter dot -c vitest.config.ts',
    'npx vitest run src/a.test.ts && npm test',
    'npx vitest run --exclude src/a.test.ts',
    'npx vitest run --config vitest.test.ts',
    'npx vitest run --config=vitest.test.ts',
    'npm test -- --exclude src/a.test.ts',
    'npx jest -c jest.test.js',
    'npx vitest run --coverage.exclude a.test.ts',
    'npx vitest run -t older-year',
    'npx vitest run -u older-year',
    'npx vitest run -- older-year',
    'npx vitest --watch false',
    'npx vitest run .',
    'npx vitest run --exclude $F',
    'npm test -- --exclude $F',
    'npx vitest run -- $F',
    'npx jest --testPathIgnorePatterns node_modules "$BUILD_DIR"',
    'npm test -- --testPathIgnorePatterns node_modules "$BUILD_DIR"',
    'npm --prefix $DIR test',
    'npx vitest run > /tmp/t.log 2>&1',
    'npx -p vitest vitest run',
    'npx jest -w 4',
    'npx jest --testPathIgnorePatterns node_modules dist',
    'npx jest --testPathIgnorePatterns=node_modules dist',
    'npm test -- older-year',
    'npm exec vitest',
    'pnpm test',
    'pnpm exec vitest',
    'yarn vitest',
    'bun test',
    'vitest run',
    './node_modules/.bin/vitest run',
    'jest --ci',
    'cd wp-poc && npm test 2>&1 | tail -20',
    'CI=1 npx vitest run',
    'timeout 600 npm test',
    "bash -lc 'npm test'",
    'nohup npm test > /tmp/t.log 2>&1 & echo $!',
    '/runner/heavy-slot run ALE-7 -- npm test && npm test',
  ])
    assert.equal(
      heavySlotCommand(command, 1200, lead)?.includes(` ${heavySlot} --wait 600 -- bash -c '`),
      true,
      command,
    );
  assert.equal(
    heavySlotCommand('npm test', undefined, lead)?.endsWith(` ${heavySlot} --wait 1800 -- bash -c 'npm test'`),
    true,
    'no timeout: 30 minutes',
  );
  assert.equal(heavySlotCommand('npm test', 1, lead)?.endsWith(` ${heavySlot} --wait 1 -- bash -c 'npm test'`), true);
});

test('leaves a call alone outside a runner lead, inside the slot, with its suite already under heavy-slot, naming its test files, a variable or a filter, or running no suite', () => {
  assert.equal(heavySlotCommand('npm test', 600, {}), undefined, 'not a runner lead');
  assert.equal(heavySlotCommand('npm test', 600, { ...lead, HEAVY_SLOT: 'ALE-7' }), undefined, 'already in the slot');
  for (const command of [
    '/runner/heavy-slot run ALE-7 --wait 60 -- npm test',
    'heavy-slot run ALE-7 -- npx vitest run',
    'npx vitest run src/a.test.ts',
    'npm test -- src/a.test.ts',
    'npm run test:fast -- tests/pstack/search-guard.test.mjs',
    'npx vitest run --reporter=dot src/a.test.ts',
    'npx vitest --run src/a.test.ts',
    'npm test -- --run src/a.test.ts',
    'npx vitest run --no-isolate src/a.test.ts',
    'npx vitest run --reporter dot src/a.test.ts',
    'npx vitest run src/app/admin',
    'npx vitest run older-year',
    'npx vitest older-year --run',
    'npx vitest run -w src/a.test.ts',
    'npx vitest run --reporter dot older-year 2>&1 | tail -20',
    'npm exec -- vitest run older-year',
    'pnpm exec vitest run older-year',
    'npx jest older-year',
    'npx jest older-year --ci',
    'for f in a.test.ts b.test.ts; do npx vitest run "$f"; done',
    'npx vitest run $FILES --testTimeout=50',
    'npx vitest run $(git diff --name-only main -- "*.test.ts")',
    'npx jest "${FILES[@]}"',
    'npm run test:focused -- $T',
    'npm --prefix wp-poc run test:focused -- $T --run',
    'pnpm test $T',
    'cd wp-poc && npx vitest run src/a.test.ts src/b.spec.tsx 2>&1 | tail -20',
    '.agents/verify',
    'sh .agents/verify',
    'npm ci',
    'npm run build',
    'npm run lint',
    'npm run check:content',
    'npm run check:static',
    'npm install vitest',
    'node --test runner/budget.test.ts',
    'echo "npm test"',
    'rg -n vitest package.json',
    'git commit -m "npm test passes"',
  ])
    assert.equal(heavySlotCommand(command, 600, lead), undefined, command);
});

test(
  'the wrapped call runs the same shell steps inside the heavy slot',
  { skip: !existsSync('/usr/bin/lockf') && 'heavy-slot needs the macOS lockf' },
  () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'heavy-slot-guard-')));
    try {
      const run = `'${join(import.meta.dirname, '../../runner/heavy-slot')}' run ALE-7`;
      const command = `cd /tmp && echo "it's $HEAVY_SLOT in $(pwd)" | tr a-z A-Z; npm test --version >/dev/null 2>&1 || true`;
      const wrapped = heavySlotCommand(command, 60, { JOB_RUNNER_HEAVY_SLOT: run });
      assert.ok(wrapped);
      /** @type {NodeJS.ProcessEnv} */
      const env = {
        ...process.env,
        HEAVY_SLOT_LOCK: join(dir, 'lock'),
        JOB_RUNNER_BACKPRESSURE: join(dir, 'backpressure'),
      };
      delete env.HEAVY_SLOT;
      assert.equal(
        execFileSync('bash', ['-c', wrapped], { env, encoding: 'utf8' }),
        execFileSync('bash', ['-c', command], { env: { ...env, HEAVY_SLOT: 'ALE-7' }, encoding: 'utf8' }),
      );
      assert.match(readFileSync(join(dir, 'lock'), 'utf8'), /^ALE-7 since /);
      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify({ name: 'demo', scripts: { test: 'echo "suite in slot $HEAVY_SLOT"' } }),
      );
      const chain = `cd ${dir} && ${run} -- sh -c 'echo "step in slot $HEAVY_SLOT"' && npm test --silent`;
      assert.equal(
        execFileSync('bash', ['-c', heavySlotCommand(chain, 60, { JOB_RUNNER_HEAVY_SLOT: run }) ?? 'false'], {
          env,
          encoding: 'utf8',
        }),
        'step in slot ALE-7\nsuite in slot ALE-7\n',
        'a heavy-slot step of its own does not wait on the slot the whole call holds',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  'a wrapped call the busy slot refuses says first that nothing in it ran, and runs none of its steps',
  { skip: !existsSync('/usr/bin/lockf') && 'heavy-slot needs the macOS lockf' },
  async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'heavy-slot-guard-')));
    const slot = join(import.meta.dirname, '../../runner/heavy-slot');
    /** @type {NodeJS.ProcessEnv} */
    const env = {
      ...process.env,
      HEAVY_SLOT_LOCK: join(dir, 'lock'),
      JOB_RUNNER_BACKPRESSURE: join(dir, 'backpressure'),
    };
    delete env.HEAVY_SLOT;
    const holder = spawn(slot, ['run', 'ALE-1', '--', 'sleep', '30'], { env, detached: true, stdio: 'ignore' });
    try {
      await until(() => existsSync(join(dir, 'lock')) && readFileSync(join(dir, 'lock'), 'utf8').startsWith('ALE-1'));
      const wrapped = heavySlotCommand(`touch ${dir}/edited && npm test`, 2, {
        JOB_RUNNER_HEAVY_SLOT: `'${slot}' run ALE-7`,
      });
      const refused = spawnSync('bash', ['-c', wrapped ?? 'false'], { env, encoding: 'utf8' });
      assert.equal(refused.status, 75);
      assert.match(
        refused.stderr,
        /\nBlocked: nothing in this call ran\b[^\n]*\nheavy-slot: ALE-7 did not start: the heavy slot is busy, held by ALE-1 [^\n]*\n$/,
        'the refusal is the last thing the call prints',
      );
      assert.equal(existsSync(join(dir, 'edited')), false, 'a step before the suite ran');
    } finally {
      process.kill(-(holder.pid ?? 0), 'SIGKILL');
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test("the tool_call hook patches a runner lead's test suite into the heavy slot and runs it", async () => {
  /** @type {Map<string, Handler>} */
  const handlers = new Map();
  registerSearchGuard(
    /** @type {any} */ ({
      on(/** @type {string} */ name, /** @type {Handler} */ fn) {
        handlers.set(name, fn);
      },
    }),
  );
  const onToolCall = handlers.get('tool_call');
  assert.ok(onToolCall);
  process.env.JOB_RUNNER_HEAVY_SLOT = heavySlot;
  const saved = process.env.HEAVY_SLOT;
  delete process.env.HEAVY_SLOT;
  try {
    const input = { command: 'npx vitest run', timeout: 900 };
    assert.equal(
      await onToolCall({ type: 'tool_call', toolCallId: 'call', toolName: 'bash', input }, { cwd: repo }),
      undefined,
    );
    assert.equal(input.command.endsWith(` ${heavySlot} --wait 450 -- bash -c 'npx vitest run'`), true, input.command);
    const blocked = { command: 'grep -r vitest . && npm test' };
    assert.deepEqual(
      await onToolCall({ type: 'tool_call', toolCallId: 'call', toolName: 'bash', input: blocked }, { cwd: repo }),
      { block: true, reason: `${notRunNote} ${grepHint}` },
    );
  } finally {
    delete process.env.JOB_RUNNER_HEAVY_SLOT;
    if (saved !== undefined) process.env.HEAVY_SLOT = saved;
  }
});

test("a runner lead's vitest outside the heavy slot gets at most 2 workers, and never more than it asked for", async () => {
  /** @type {Map<string, Handler>} */
  const handlers = new Map();
  registerSearchGuard(
    /** @type {any} */ ({
      on(/** @type {string} */ name, /** @type {Handler} */ fn) {
        handlers.set(name, fn);
      },
    }),
  );
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'vitest-workers-')));
  const slot = `'${join(import.meta.dirname, '../../runner/heavy-slot')}' run ALE-7`;
  for (const tool of ['npx', 'npm'])
    writeFileSync(join(dir, tool), '#!/bin/sh\necho "${VITEST_MAX_WORKERS-uncapped}"\n', { mode: 0o755 });
  /** @type {NodeJS.ProcessEnv} */
  const env = {
    ...process.env,
    PATH: `${dir}:${process.env.PATH}`,
    HEAVY_SLOT_LOCK: join(dir, 'lock'),
    JOB_RUNNER_BACKPRESSURE: join(dir, 'backpressure'),
  };
  delete env.HEAVY_SLOT;
  delete env.VITEST_MAX_WORKERS;
  const workers = async (/** @type {string} */ command) => {
    const input = { command };
    await handlers.get('tool_call')?.({ type: 'tool_call', toolCallId: 'c', toolName: 'bash', input }, { cwd: repo });
    return execFileSync('bash', ['-c', input.command], { env, encoding: 'utf8' }).trim();
  };
  const saved = { lead: process.env.JOB_RUNNER_HEAVY_SLOT, slot: process.env.HEAVY_SLOT };
  delete process.env.HEAVY_SLOT;
  process.env.JOB_RUNNER_HEAVY_SLOT = slot;
  try {
    for (const [command, count] of [
      ['npx vitest run src/app src/db', '2'],
      ['cd /tmp && npx vitest run src/a.test.ts | tail -5', '2'],
      ['npm test -- src/a.test.ts', '2'],
      ['npx vitest run src/app --maxWorkers=5', '2'],
      ['npx vitest run src/a.test.ts --maxWorkers=1', '1'],
      ['npx vitest run src/a.test.ts --max-workers 1', '1'],
      ['npx vitest run src/a.test.ts --no-file-parallelism', '1'],
      ['npx vitest run src/a.test.ts --fileParallelism=false', '1'],
      ['W=1; npx vitest run src/a.test.ts --maxWorkers=$W', 'uncapped'],
      ['npx vitest run src/a.test.ts --maxWorkers=10%', 'uncapped'],
    ])
      assert.equal(await workers(command ?? ''), count, command);
    if (existsSync('/usr/bin/lockf')) {
      assert.equal(await workers('npx vitest run'), 'uncapped', 'a whole suite, which the guard runs in the slot');
      assert.equal(
        await workers(`npx vitest run src/a.test.ts && ${slot} -- npx vitest run src/app`),
        '2\nuncapped',
        'the step a lead put in the slot itself keeps every worker',
      );
    }
    delete process.env.JOB_RUNNER_HEAVY_SLOT;
    assert.equal(await workers('npx vitest run src/app'), 'uncapped', 'not a runner lead');
  } finally {
    if (saved.lead === undefined) delete process.env.JOB_RUNNER_HEAVY_SLOT;
    else process.env.JOB_RUNNER_HEAVY_SLOT = saved.lead;
    if (saved.slot !== undefined) process.env.HEAVY_SLOT = saved.slot;
    rmSync(dir, { recursive: true, force: true });
  }
});

const appWithDevServers = () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'slowdown-guard-')));
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({
      scripts: {
        dev: 'next dev --turbopack',
        'test:e2e': 'playwright test',
        e2e: 'npm run test:e2e',
        build: 'next build',
        lint: 'eslint .',
      },
    }),
  );
  mkdirSync(join(dir, 'web'));
  writeFileSync(join(dir, 'web/package.json'), JSON.stringify({ scripts: { dev: 'next dev', build: 'next build' } }));
  return dir;
};

test('while the backpressure file exists, a runner lead starts no next dev, Playwright or ffmpeg, and the refusal quotes its first line (ALE-1377)', () => {
  const dir = appWithDevServers();
  const file = join(dir, 'backpressure');
  const env = { ...lead, JOB_RUNNER_BACKPRESSURE: file };
  /** @type {[string, import('../../extensions/pstack/search-guard.ts').Launch][]} */
  const starts = [
    ['next dev', '`next dev`'],
    ['npx next dev -p 3001', '`next dev`'],
    ['npm run dev', '`next dev`'],
    ['cd web && npm run dev', '`next dev`'],
    ['pnpm dev', '`next dev`'],
    ['pnpm next dev', '`next dev`'],
    ['yarn dev', '`next dev`'],
    ['nohup npm run dev > /tmp/dev.log 2>&1 & echo $!', '`next dev`'],
    ['bash -lc "npm run dev"', '`next dev`'],
    ['npx playwright test', 'Playwright'],
    ['npx playwright install chromium', 'Playwright'],
    ['playwright test e2e/a.spec.ts', 'Playwright'],
    ['playwright screenshot https://example.com out.png', 'Playwright'],
    ['playwright codegen https://example.com', 'Playwright'],
    ['npm run e2e', 'Playwright'],
    ['pnpm exec playwright test', 'Playwright'],
    ['ffmpeg -i in.mov out.mp4', '`ffmpeg`'],
    ['/opt/homebrew/bin/ffmpeg -y -i a.mov b.mp4', '`ffmpeg`'],
    ['git status && ffmpeg -i a.mov b.mp4', '`ffmpeg`'],
  ];
  const calm = [
    'npm run build',
    'cd web && npm run build',
    'npm run lint',
    'npm install',
    'pnpm install',
    'echo next dev',
    'rg -n ffmpeg',
    'playwright --version',
    'npx playwright --help',
    'git commit -m "next dev works"',
  ];
  try {
    writeFileSync(file, 'swap-ins 900,000 pages a minute\ntop: ALE-9 next-server 2.1 GB\n');
    for (const [command, launch] of starts) {
      assert.deepEqual(
        launchGuard(command, dir, home, env),
        { reason: slowdownHint(launch, 'swap-ins 900,000 pages a minute', file) },
        command,
      );
      assert.equal(
        launchGuard(command, dir, home, { JOB_RUNNER_BACKPRESSURE: file }),
        undefined,
        `fine outside a lead: ${command}`,
      );
    }
    assert.match(
      slowdownHint('`next dev`', 'why', file),
      /the Mac is slowed down: why\. .*Retry once that file is gone/u,
    );
    for (const command of calm) assert.equal(launchGuard(command, dir, home, env), undefined, command);
    writeFileSync(file, '');
    assert.deepEqual(
      launchGuard('ffmpeg -i a.mov b.mp4', dir, home, env),
      { reason: slowdownHint('`ffmpeg`', `${file} exists`, file) },
      'an empty file still means slowed down',
    );
    rmSync(file);
    for (const [command] of starts)
      assert.equal(
        Object.hasOwn(launchGuard(command, dir, home, env) ?? {}, 'reason'),
        false,
        `no slowdown: ${command}`,
      );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('while the Mac is slowed down, a runner lead starts no proof app, but still stops one or gets the URL of the one its checkout runs (ALE-2429)', async () => {
  const checkout = appWithDevServers();
  execFileSync('git', ['init', '-q'], { cwd: checkout });
  writeFileSync(
    join(checkout, 'web/package.json'),
    JSON.stringify({ scripts: { 'proof-app': 'node scripts/proof-app/proof-app.ts' } }),
  );
  const file = join(checkout, 'backpressure');
  const env = { ...lead, JOB_RUNNER_BACKPRESSURE: file };
  const starts = [
    'cd web && npm run proof-app',
    'cd web && U=$(npm run -s proof-app | sed -n "s/^proof app: //p") && npx tsx walk.ts $U',
    'cd web && npm run proof-app -- stop; npm run proof-app',
  ];
  /** @param {string} command */
  const guard = (command) => launchGuard(command, checkout, home, env);
  /** @type {import('node:child_process').ChildProcess | undefined} */
  let server;
  try {
    for (const command of starts) assert.equal(guard(command), undefined, `no slowdown: ${command}`);
    writeFileSync(file, 'swap-ins 900,000 pages a minute\n');
    for (const command of starts)
      assert.deepEqual(
        guard(command),
        { reason: slowdownHint('`next dev`', 'swap-ins 900,000 pages a minute', file) },
        command,
      );
    assert.equal(guard('cd web && npm run proof-app -- stop'), undefined);
    server = spawn('bash', ['-c', 'exec -a "next-server (v16.5.1)" sleep 60'], {
      cwd: join(checkout, 'web'),
      stdio: 'ignore',
    });
    const { pid } = server;
    await until(() =>
      spawnSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).stdout.includes('next-server'),
    );
    for (const command of starts) assert.equal(guard(command), undefined, `a server runs: ${command}`);
  } finally {
    server?.kill('SIGKILL');
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("a runner lead starts no next dev in a checkout where one runs, found by the server's folder or command line, nor two in one call (ALE-1377)", async () => {
  const checkout = appWithDevServers();
  const other = appWithDevServers();
  for (const dir of [checkout, other]) execFileSync('git', ['init', '-q'], { cwd: dir });
  const env = { ...lead, JOB_RUNNER_BACKPRESSURE: join(other, 'backpressure') };
  /** @param {string} name @param {string} cwd */
  const serve = (name, cwd) =>
    spawn('bash', ['-c', `exec -a "${name}" sleep 60`], { cwd, detached: true, stdio: 'ignore' });
  /** @param {string} command @param {string} [cwd] */
  const guard = (command, cwd = checkout) => launchGuard(command, cwd, home, env);
  /** @param {{ reason: string } | { command: string } | undefined} result */
  const allowed = (result) =>
    !result ||
    ('command' in result && (!existsSync('/usr/bin/lockf') || /\n(?:npm run|next) dev$/u.test(result.command)));
  /** @param {number | undefined} pid */
  const started = (pid) =>
    until(() => spawnSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).stdout.includes('next'));
  const servers = [serve('next-server (v15.5.4)', join(checkout, 'web'))];
  try {
    assert.deepEqual(guard('next dev -p 3001 & next dev -p 3002 & wait', other), { reason: nextDevTwiceHint });
    assert.deepEqual(
      guard('nohup npm run dev > a.log 2>&1 & nohup npx next dev -p 3002 > b.log 2>&1 & echo started', other),
      { reason: nextDevTwiceHint },
    );
    await started(/** @type {import('node:child_process').ChildProcess} */ (servers[0]).pid);
    const first = {
      reason: nextDevHint(
        {
          pid: /** @type {import('node:child_process').ChildProcess} */ (servers[0]).pid ?? 0,
          command: 'next-server (v15.5.4) 60',
        },
        checkout,
      ),
    };
    assert.deepEqual(guard('npm run dev', join(checkout, 'web')), first);
    assert.deepEqual(guard('npx next dev'), first, "from the checkout's root");
    assert.deepEqual(guard('cd web && npm run dev'), first);
    assert.equal(allowed(guard('npm run dev', other)), true, 'another checkout starts its own');
    assert.equal(launchGuard('npm run dev', checkout, home, {}), undefined, 'outside a lead');
    assert.equal(guard('npm run build'), undefined);
    process.kill(/** @type {import('node:child_process').ChildProcess} */ (servers[0]).pid ?? 0, 'SIGKILL');
    servers.push(serve(`node ${checkout}/node_modules/.bin/next dev`, tmpdir()));
    await started(/** @type {import('node:child_process').ChildProcess} */ (servers[1]).pid);
    assert.deepEqual(
      guard('next dev'),
      {
        reason: nextDevHint(
          {
            pid: /** @type {import('node:child_process').ChildProcess} */ (servers[1]).pid ?? 0,
            command: `node ${checkout}/node_modules/.bin/next dev 60`,
          },
          checkout,
        ),
      },
      'found by its command line',
    );
    process.kill(/** @type {import('node:child_process').ChildProcess} */ (servers[1]).pid ?? 0, 'SIGKILL');
    await new Promise((resolve) =>
      /** @type {import('node:child_process').ChildProcess} */ (servers[1]).once('exit', resolve),
    );
    assert.equal(allowed(guard('next dev')), true, 'once the server is gone');
  } finally {
    for (const server of servers)
      try {
        process.kill(server.pid ?? 0, 'SIGKILL');
      } catch {
        continue;
      }
    rmSync(checkout, { recursive: true, force: true });
    rmSync(other, { recursive: true, force: true });
  }
});

test(
  "of two calls in one message, which Pi checks before it runs either, that each start next dev in one checkout, the second exits 75 before any of it runs, while the first's server runs, even one `ps` does not show as next dev yet (ALE-1377)",
  { skip: !existsSync('/usr/bin/lockf') && 'the next dev lock needs the macOS lockf' },
  async () => {
    const checkout = appWithDevServers();
    execFileSync('git', ['init', '-q'], { cwd: checkout });
    mkdirSync(join(checkout, 'node_modules/.bin'), { recursive: true });
    const log = join(checkout, 'next.log');
    writeFileSync(join(checkout, 'node_modules/.bin/next'), `#!/bin/sh\necho "next $*" >> '${log}'\nexec sleep 30\n`, {
      mode: 0o755,
    });
    const env = { ...lead, JOB_RUNNER_BACKPRESSURE: join(checkout, 'backpressure') };
    const lines = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []);
    /** @type {import('node:child_process').ChildProcess[]} */
    const calls = [];
    const guarded = (/** @type {string} */ command) => {
      const guard = launchGuard(command, checkout, home, env);
      assert.ok(guard && 'command' in guard);
      return guard.command;
    };
    try {
      const [a, b] = ['npm run dev', 'touch edited && npm run dev'].map(guarded);
      assert.ok(a && b);
      calls.push(spawn('bash', ['-c', a], { cwd: checkout, detached: true, stdio: 'ignore' }));
      await until(() => lines().length > 0);
      const second = spawnSync('bash', ['-c', b], { cwd: checkout, encoding: 'utf8' });
      assert.equal(second.status, 75);
      assert.match(
        second.stderr,
        new RegExp(
          `^${notRunNote.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')} Another call started a \`next dev\` in this checkout, \`${checkout}\`, and it still runs`,
          'u',
        ),
      );
      assert.equal(existsSync(join(checkout, 'edited')), false, 'a step before the second server ran');
      process.kill(-(/** @type {import('node:child_process').ChildProcess} */ (calls[0]).pid ?? 0), 'SIGKILL');
      await new Promise((resolve) =>
        /** @type {import('node:child_process').ChildProcess} */ (calls[0]).once('exit', resolve),
      );
      const third = guarded('npm run dev');
      calls.push(spawn('bash', ['-c', third], { cwd: checkout, detached: true, stdio: 'ignore' }));
      await until(() => lines().length === 2);
      assert.deepEqual(
        lines(),
        ['next dev --turbopack', 'next dev --turbopack'],
        'the next server starts once the first is gone',
      );
    } finally {
      for (const call of calls)
        try {
          process.kill(-(call.pid ?? 0), 'SIGKILL');
        } catch {
          continue;
        }
      rmSync(checkout, { recursive: true, force: true });
    }
  },
);

test(
  "while the backpressure file exists, the tool_call hook refuses a runner lead's sub-lead and its ffmpeg, and heavy-slot its wrapped suite (ALE-1377)",
  { skip: !existsSync('/usr/bin/lockf') && 'heavy-slot needs the macOS lockf' },
  async () => {
    /** @type {Map<string, Handler>} */
    const handlers = new Map();
    registerSearchGuard(
      /** @type {any} */ ({
        on(/** @type {string} */ name, /** @type {Handler} */ fn) {
          handlers.set(name, fn);
        },
      }),
    );
    const onToolCall = handlers.get('tool_call');
    assert.ok(onToolCall);
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'slowdown-guard-')));
    const file = join(dir, 'backpressure');
    /** @param {string} toolName @param {Record<string, unknown>} input */
    const call = (toolName, input) =>
      onToolCall({ type: 'tool_call', toolCallId: 'call', toolName, input }, { cwd: dir });
    const subLead = { agent: 'sub-lead', name: 'ALE-8', task: 'Drive ALE-8', cwd: dir };
    const saved = { slot: process.env.JOB_RUNNER_HEAVY_SLOT, file: process.env.JOB_RUNNER_BACKPRESSURE };
    process.env.JOB_RUNNER_BACKPRESSURE = file;
    try {
      writeFileSync(file, 'swap in use 9,000 MB\n');
      delete process.env.JOB_RUNNER_HEAVY_SLOT;
      assert.equal(await call('subagent', subLead), undefined, 'outside a lead');
      process.env.JOB_RUNNER_HEAVY_SLOT = heavySlot;
      assert.deepEqual(await call('subagent', subLead), {
        block: true,
        reason: `Blocked: the sub-lead did not start. ${slowdownHint('a sub-lead', 'swap in use 9,000 MB', file)}`,
      });
      assert.equal(await call('subagent', { ...subLead, agent: 'general-purpose' }), undefined, 'any other agent');
      assert.deepEqual(await call('bash', { command: 'ffmpeg -i a.mov b.mp4' }), {
        block: true,
        reason: `${notRunNote} ${slowdownHint('`ffmpeg`', 'swap in use 9,000 MB', file)}`,
      });
      const wrapped = heavySlotCommand(`touch ${dir}/edited && npm test`, 60, {
        JOB_RUNNER_HEAVY_SLOT: `'${join(import.meta.dirname, '../../runner/heavy-slot')}' run ALE-7`,
      });
      /** @type {NodeJS.ProcessEnv} */
      const env = { ...process.env, HEAVY_SLOT_LOCK: join(dir, 'lock') };
      delete env.HEAVY_SLOT;
      const refused = spawnSync('bash', ['-c', wrapped ?? 'false'], { env, encoding: 'utf8' });
      assert.equal(refused.status, 75);
      assert.match(
        refused.stderr,
        /^Blocked: nothing in this call ran\b[^\n]*\nheavy-slot: ALE-7 did not start: the Mac is slowed down: swap in use 9,000 MB\. [^\n]*\n$/u,
      );
      assert.equal(existsSync(join(dir, 'edited')), false, 'a step before the suite ran');
      rmSync(file);
      assert.equal(await call('subagent', subLead), undefined, 'no slowdown');
    } finally {
      if (saved.slot === undefined) delete process.env.JOB_RUNNER_HEAVY_SLOT;
      else process.env.JOB_RUNNER_HEAVY_SLOT = saved.slot;
      if (saved.file === undefined) delete process.env.JOB_RUNNER_BACKPRESSURE;
      else process.env.JOB_RUNNER_BACKPRESSURE = saved.file;
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test('a bash call changes the checkout when any command in it does, and only then', () => {
  for (const command of [
    'git commit -m "one"',
    'git push',
    'git merge main',
    'git rebase origin/main',
    'git reset --hard',
    'git checkout -b topic',
    'git switch topic',
    'git restore .',
    'git cherry-pick abc',
    'git am < a.patch',
    'git pull --rebase',
    'git worktree add ../b',
    'gh pr merge 1 --squash',
    'npm ci',
    'npm --prefix web ci',
    'git -C ../app -c user.name=A commit -m one',
    'cd ../app && sleep 1 && git push 2>&1 | tail -1',
    "bash -c 'git push'",
    'if git push; then echo done; fi',
    'echo "$(git commit -m one)"',
  ])
    assert.equal(changesCheckout(command), true, command);
  for (const command of [
    'git status',
    'git log -1',
    'git diff main',
    'git worktree list',
    'git push --dry-run origin HEAD',
    'git fetch',
    'gh pr view 1',
    'npm test',
    'npm run ci',
    'echo "git push"',
    "rg 'git commit' docs",
    'git log --grep commit',
  ])
    assert.equal(changesCheckout(command), false, command);
});

test('finds each program run against a shared environment named as its own word or after =', () => {
  for (const [command, writes] of /** @type {[string, [string, string][]][]} */ ([
    ['sh scripts/migrate.sh staging', [['migrate.sh', 'staging']]],
    ['cd /tmp/demo && time sh scripts/migrate.sh staging; echo "exit=$?"', [['migrate.sh', 'staging']]],
    [`scripts/db.sh staging 'ALTER TABLE users ADD COLUMN nickname text;'`, [['db.sh', 'staging']]],
    ['./deploy --env=prod', [['deploy', 'prod']]],
    ['DEPLOY_ENV=Production make deploy', [['make', 'production']]],
    ['kubectl --context production apply -f app.yaml', [['kubectl', 'production']]],
    [`bash -lc 'scripts/migrate.sh staging'`, [['migrate.sh', 'staging']]],
    ['echo $(scripts/migrate.sh prod)', [['migrate.sh', 'prod']]],
    [
      'sh scripts/migrate.sh staging; sh scripts/migrate.sh production',
      [
        ['migrate.sh', 'staging'],
        ['migrate.sh', 'production'],
      ],
    ],
    ['sh scripts/db.sh staging "SELECT 1"; sh scripts/db.sh staging "SELECT 2"', [['db.sh', 'staging']]],
    ['DEPLOY_ENV=staging bash -lc "./deploy"', [['deploy', 'staging']]],
    ['env DEPLOY_ENV=staging bash -lc "./deploy"', [['deploy', 'staging']]],
    [`bash -c 'make deploy ENV=staging'`, [['make', 'staging']]],
    ['for e in staging; do ./deploy $e; done', [['deploy', 'staging']]],
    [`awk -v env=staging 'BEGIN { system("./deploy " env) }'`, [['awk', 'staging']]],
    ['for k in production dev; do echo "== $k"; uv run check.py --env "$k" | cut -c1-80; done', [['uv', 'production']]],
    ['for e in dev prod; do for t in a b; do vercel env add T ${e} < $t; done; done', [['vercel', 'prod']]],
    ['for k in production dev; do TOKEN=$(cat keys/$k) uv run check.py; done', [['uv', 'production']]],
    [
      'for t in dev prod; do [ $t = dev ] && X=$DEV_URL || X=$PROD_URL; DATABASE_URL="$X" npx drizzle-kit migrate; done',
      [['npx', 'prod']],
    ],
    ['for k in staging; do while read -r l; do echo "$l"; done < keys/$k; ./deploy $k; done', [['deploy', 'staging']]],
  ]))
    assert.deepEqual(
      sharedWrites(command),
      writes.map(([program, target]) => ({ program, target })),
      command,
    );
});

test('ignores staging and prod inside a longer word, a quoted phrase, a redirect or a heredoc', () => {
  for (const command of [
    'cat .env.staging',
    'git log origin/staging',
    'npm run deploy:staging',
    'git commit -m "fix staging signup"',
    'ls > prod',
    'cat <<EOF\nstaging\nEOF',
    'rg -n product src',
  ])
    assert.deepEqual(sharedWrites(command), [], command);
});

test('ignores staging and prod as a search pattern, a file a local tool reads, or the env of a test suite', () => {
  for (const command of [
    'rg staging src',
    'grep -e prod file',
    'rg -n -i -e merge -e production docs | head -20',
    '~/dev/agent-memory/skills/papercut-triage/triage.py collect --grep production > /tmp/g.txt',
    'T=triage.py; $T collect --grep=staging',
    'git log --oneline --grep prod',
    'for k in production dev; do cat keys/$k; done',
    'for k in staging dev; do while read -r l; do echo "$l"; done < keys/$k; done',
    'for k in staging; do cat keys/$k; done; ./deploy',
    `T=triage.py; for g in 'pre-commit|lefthook' production; do $T collect --grep "$g"; done`,
    'VERCEL_ENV=production npm test',
    'VERCEL_ENV=production npx vitest run older-year',
  ])
    assert.deepEqual(sharedWrites(command), [], command);
});

test('the tool_call hook asks for one line per shared-environment program before it runs, until the message has them', async () => {
  /** @type {Map<string, Handler>} */
  const handlers = new Map();
  registerSearchGuard(
    /** @type {any} */ ({
      on(/** @type {string} */ name, /** @type {Handler} */ fn) {
        handlers.set(name, fn);
      },
    }),
  );
  const onToolCall = handlers.get('tool_call');
  assert.ok(onToolCall);
  /** @param {string} command @param {string} text */
  const call = (command, text) => {
    const branch = [
      {
        type: 'message',
        message: {
          role: 'user',
          content: [{ type: 'text', text: 'Get migration 002 onto staging with migrate.sh (hosted).' }],
        },
      },
      {
        type: 'message',
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'Running migrate.sh against staging (hosted).' },
            { type: 'text', text },
            { type: 'toolCall', id: 'call', name: 'bash', arguments: { command } },
          ],
        },
      },
    ];
    return onToolCall(
      { type: 'tool_call', toolCallId: 'call', toolName: 'bash', input: { command } },
      { cwd: repo, sessionManager: { getBranch: () => branch } },
    );
  };
  /** @param {string} hint */
  const blocked = (hint) => ({ block: true, reason: `${notRunNote} ${hint}` });
  const migrate = 'sh scripts/migrate.sh staging';
  const staging = blocked(sharedWriteHint([{ program: 'migrate.sh', target: 'staging' }]));
  assert.deepEqual(await call(migrate, ''), staging, 'the line only in thinking');
  assert.deepEqual(await call(migrate, 'Running the migration now.'), staging);
  assert.deepEqual(await call(migrate, 'Staging is hosted.'), staging, 'no program');
  assert.deepEqual(await call(migrate, 'Inspecting staging (hosted) with scripts/db.sh.'), staging, 'another program');
  assert.deepEqual(
    await call(migrate, 'Running migrate.sh against staging next.\nThe database is hosted.'),
    staging,
    'parts on separate lines',
  );
  assert.equal(
    await call(migrate, 'Running `sh scripts/migrate.sh staging` against staging (hosted Postgres).'),
    undefined,
  );
  assert.equal(
    await call(
      migrate,
      'Running `migrate.sh` against staging (hosted): it adds the nickname column, then I read the schema back.',
    ),
    undefined,
    'text after the line',
  );
  assert.equal(await call('scripts/db.sh local "SELECT 1"', ''), undefined);
  assert.equal(await call('rg -n staging src', ''), undefined, 'a search pattern');
  assert.deepEqual(
    await call('./deploy --env=prod', 'Running deploy against staging (hosted).'),
    blocked(sharedWriteHint([{ program: 'deploy', target: 'prod' }])),
    'another target',
  );
  const both = 'sh scripts/migrate.sh staging; sh scripts/migrate.sh production';
  assert.deepEqual(
    await call(both, 'Running `sh scripts/migrate.sh staging` against staging (hosted).'),
    blocked(sharedWriteHint([{ program: 'migrate.sh', target: 'production' }])),
    'only staging announced',
  );
  assert.equal(
    await call(
      both,
      'Running `migrate.sh staging` against staging (hosted).\nRunning `migrate.sh production` against production (hosted).',
    ),
    undefined,
  );
  for (const wrapped of ['DEPLOY_ENV=staging bash -lc "./deploy"', 'env DEPLOY_ENV=staging bash -lc "./deploy"']) {
    assert.deepEqual(
      await call(wrapped, ''),
      blocked(sharedWriteHint([{ program: 'deploy', target: 'staging' }])),
      wrapped,
    );
    assert.equal(await call(wrapped, 'Running `./deploy` against staging (hosted).'), undefined, wrapped);
  }
});
