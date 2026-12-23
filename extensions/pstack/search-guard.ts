import { isToolCallEventType, type ExtensionAPI, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export const notRunNote =
  'Blocked: nothing in this call ran, not even the steps before the one named here. Fix the command, then run all of it again.';
export const grepHint =
  '`grep -r` without `--exclude-dir` walks node_modules and other dependency folders. Use `rg PATTERN [PATH]`, which skips .gitignore matches (add `-uu` to search them), or `git grep` from the repo root. To keep grep, add `--exclude-dir=node_modules`. This is a routine redirect, not a papercut.';
export const findHint =
  '`find` from `~` or `/` walks the whole home folder or disk. Start from the folder you mean, add `-maxdepth 3` or less, or use `rg --files PATH | rg NAME`. To locate a program, ask `command -v`, `brew --prefix`, or the tool itself. This is a routine redirect, not a papercut.';
export const osascriptHint =
  '`osascript` sends Apple Events, so macOS asks the user to let this terminal control another app (Automation) or the whole Mac (Accessibility), and the command hangs until they answer. Use a plain command instead: trash with `mv PATH ~/.Trash/`, open with `open PATH` or `open -a App`, quit with `pkill -x Name` or `kill PID`, read settings with `defaults read`, notify with `cmux notify`, and drive a window with `agent-desktop`. If no plain command can do it, ask the user before you script an app. This is a routine redirect, not a papercut.';
const stashHint =
  "This repo has linked worktrees, and all of them share one stash list, so another agent's `git stash` between your push and pop swaps their changes with yours. Keep your changes out of the stash: make a temp commit (`git commit -m wip`, later `git reset HEAD~`), use a throwaway branch or `git worktree add`, or save a patch with `git diff --binary > /tmp/NAME.patch` and restore it with `git apply /tmp/NAME.patch`. `git stash list` and `git stash show` still run. This is a routine redirect, not a papercut.";
export const backgroundListHint =
  '`&` after an `&&` or `||` list sends the whole list to a background subshell, not just its last command. The call returns before the earlier steps finish and never shows if they failed, and Pi then closes the output, so the list dies the first time a step prints: `nohup` never starts and its log never grows. Run the steps before it in one call joined with `&&`, then start the job in its own call: `nohup JOB > LOG 2>&1 & echo $!`. This is a routine redirect, not a papercut.';
export const publishHint =
  '`git push`, `gh pr merge` and `ticket.ts done` publish, and here one follows `;`, `&` or a line break, so it runs even when the step before it failed: a push lands on the old head, or a sub-issue goes Done with its PR unmerged. Join it to the steps before it with `&&`, as in `git commit -m MSG && git push`. Keep `;` for steps that may fail on purpose. This is a routine redirect, not a papercut.';
export const pipeHint =
  "A pipeline exits with its last command's status, so the pipe hides the exit of the steps that feed it, and here `git push`, `gh pr merge` or `ticket.ts done` follows `&&` after one: `gh pr merge 1 | tail -2 && ticket.ts done ALE-1` closes the sub-issue even when the merge failed. Drop the pipe, as in `gh pr merge 1 --squash && ticket.ts done ALE-1`, or end the call at the pipe and publish in a call of its own once the output shows the steps before it worked. This is a routine redirect, not a papercut.";
export const mergeHint =
  'JOB_RUNNER_NO_MERGE is set, so Alex merges this repo\'s PRs, never an agent. Once every check on the head passed and the latest review names it with `verdict: clean`, ask him to merge with `ticket.ts ask`: the PR link, the review verdict, and "comment here once merged", since a merge on GitHub does not wake you. Then leave the ticket In Review and end. A sub-lead ends its turn with the PR ready instead.';
const heavySlotRefusal =
  "Blocked: nothing in this call ran, not even the steps before its test suite. pstack's bash guard ran the whole call inside the heavy slot, since it runs a full test suite, and heavy-slot did not start it, for the reason on the next line. Run the other steps in a call of their own, then run the suite alone, with a longer timeout if the slot was busy, or check the head's CI run instead. A run that names its test files or a filter, such as `npx vitest run src/a.test.ts` or `npx vitest run src/app`, skips the slot. This is a routine redirect, not a papercut.";
export const prHint =
  "This is a runner lead's session, and `gh` runs as Alex here, so a PR it opens, or whose title or body it sets, links in Linear as Alex and assigns him the issue. Open the PR, and replace its title or body, with `<runner>/ticket.ts pr <title> <body file>`: it adds an `Ignore <key>` line per key so Linear's GitHub link skips the PR, then links it as the runner to each `Fixes` and `Part of` key. This is a routine redirect, not a papercut.";
/** What a runner lead may not start while the Mac is slowed down, since each takes memory the Mac has run out of (ALE-1371). */
export type Launch = '`next dev`' | 'Playwright' | '`ffmpeg`' | 'a sub-lead';
export const slowdownHint = (launch: Launch, why: string, file: string): string =>
  `This call starts ${launch}, and the Mac is slowed down: ${why}. While \`${file}\` exists, a runner lead starts no \`next dev\`, Playwright, \`ffmpeg\` or sub-lead, since each takes memory the Mac does not have. Retry once that file is gone; steps that need none of them can run now. This is a routine redirect, not a papercut.`;
export const nextDevTwiceHint =
  "This call starts `next dev` more than once, and a runner lead's checkout runs one at a time (ALE-1371). Start one server and use it for each step. This is a routine redirect, not a papercut.";
const nextDevStartingHint = (checkout: string, lock: string): string =>
  `Another call started a \`next dev\` in this checkout, \`${checkout}\`, and it still runs, though it may not show in \`ps\` yet: \`lsof ${lock}\` names it. A runner lead's checkout runs one at a time (ALE-1371). Use that one, or stop it and start yours again. This is a routine redirect, not a papercut.`;
export const nextDevHint = (server: { pid: number; command: string }, checkout: string): string =>
  `A \`next dev\` server already runs in this checkout, \`${checkout}\`: pid ${server.pid}, \`${server.command}\`. A runner lead's checkout runs one at a time (ALE-1371). Use that one, as \`lsof -a -p ${server.pid} -iTCP -sTCP:LISTEN\` shows its port, or stop it with \`kill ${server.pid}\` and start yours again. This is a routine redirect, not a papercut.`;
// `program` is the base name of the command's program, or of the script a shell runs, such as `migrate.sh` in `sh scripts/migrate.sh staging`.
type SharedWrite = { program: string; target: string };

export const sharedWriteHint = (writes: SharedWrite[]): string => {
  const runs = writes.map(({ program, target }) => `\`${program}\` against \`${target}\``).join(' and ');
  const { program, target } = writes[0]!;
  return `Shared-system write: this command runs ${runs}, a shared environment, and the text of the message that holds it has no line naming that. Before it runs, write one line of reply text, not thinking, for each: name the program, the target, and whether the target is local or hosted, such as "Running \`${program}\` against ${target} (hosted)." Then call it again in the message that holds the lines. This is a routine redirect, not a papercut.`;
};

const sharedTargets = new Set(['staging', 'prod', 'production']);
// Local text and file tools and shell tests: `staging` in their words is a pattern, a file or a printed value, never a shared env they reach. `awk` and `sed` stay out, since each can run a command.
const localTools = new Set([
  'rg',
  'grep',
  'egrep',
  'fgrep',
  'cat',
  'head',
  'tail',
  'less',
  'cut',
  'sort',
  'uniq',
  'tr',
  'wc',
  'jq',
  'ls',
  'diff',
  'echo',
  'printf',
  'read',
  'test',
  '[',
]);
// The value after one of these is a search pattern, as in `git log --grep prod` or `triage.py collect --grep production`.
const patternFlags = new Set(['--grep', '--regexp', '--pattern']);

const maxFindDepth = 3;

// `quotedStart` means a quote or backslash opens the word, so the shell leaves a leading `~` alone.
type Word = { text: string; quotedStart: boolean };
// A child runs in its own shell: a subshell, substitution, pipeline member, or background job. Its `cd` stays inside it.
// `follows` is the separator before the command's pipeline: '' at the start, or `;`, `&&`, a line break and the like.
// `backgroundsList` marks the last command of an `&&` or `||` list that ends in `&`. `pipes` marks a command whose output goes into `|` or `|&`.
type Item =
  | { kind: 'command'; words: Word[]; child: boolean; follows: string; backgroundsList: boolean; pipes: boolean }
  | { kind: 'child'; items: Item[] };
type Parsed = { items: Item[]; end: number };

const prefixWords = new Set([
  '!',
  '{',
  '}',
  'if',
  'then',
  'elif',
  'else',
  'do',
  'while',
  'until',
  'time',
  'command',
  'builtin',
  'exec',
  'nohup',
]);
const optionPrefixes = new Set(['sudo', 'env', 'nice', 'stdbuf']);
const xargsArgFlags = new Set(['-I', '-J', '-L', '-n', '-P', '-R', '-S', '-s', '-d', '-E', '-a']);
const grepArgFlags = new Set(['e', 'f', 'm', 'A', 'B', 'C', 'd', 'D']);
const grepLongArgFlags = new Set([
  '--regexp',
  '--file',
  '--max-count',
  '--after-context',
  '--before-context',
  '--context',
  '--devices',
  '--label',
  '--color',
  '--colour',
  '--binary-files',
  '--include',
  '--exclude',
  '--exclude-from',
]);
const shells = new Set(['sh', 'bash', 'zsh', 'dash']);
const gitArgOptions = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--config-env',
  '--super-prefix',
]);
// These stash subcommands neither read nor change the shared stash list.
const safeStashCommands = new Set(['list', 'show', 'create']);
// A publishing step after one of these runs even when the step before it failed.
const unconditional = new Set([';', '\n', '&']);
// A command right after one of these runs only on the branch its condition picked.
const blockOpeners = new Set(['then', 'do', 'else', 'elif']);

function base(word: string): string {
  return word.slice(word.lastIndexOf('/') + 1);
}

function readHeredocDelimiter(
  command: string,
  start: number,
): { delimiter: string; strip: boolean; end: number } | undefined {
  let index = start;
  const strip = command[index] === '-';
  if (strip) index++;
  while (command[index] === ' ' || command[index] === '\t') index++;
  let delimiter = '';
  while (index < command.length && !/[\s;&|<>()]/u.test(command[index]!)) {
    const char = command[index];
    if (char !== '"' && char !== "'" && char !== '\\') delimiter += char;
    index++;
  }
  return delimiter ? { delimiter, strip, end: index } : undefined;
}

// Parses until `closer` (`)` or a backtick) or the end, so each substitution and subshell becomes a child item.
function parseScript(command: string, start: number, closer?: ')' | '`'): Parsed {
  const items: Item[] = [];
  let words: Word[] = [];
  let text = '';
  let quoted = false;
  let quotedStart = false;
  let started = false;
  let dropNext = false;
  let piped = false;
  let follows = '';
  let andOr = false;
  const heredocs: { delimiter: string; strip: boolean }[] = [];

  const endWord = (): void => {
    if (started) {
      if (dropNext) dropNext = false;
      else words.push({ text, quotedStart });
    }
    text = '';
    quoted = false;
    quotedStart = false;
    started = false;
  };
  const endCommand = (separator: string): void => {
    endWord();
    dropNext = false;
    // A line break after `&&`, `||` or `|`, or on a line with no command, continues the list.
    if (!words.length && (separator === '\n' || separator === '')) return;
    const pipes = separator === '|' || separator === '|&';
    if (words.length)
      items.push({
        kind: 'command',
        words,
        child: piped || pipes || separator === '&',
        follows,
        backgroundsList: separator === '&' && andOr,
        pipes,
      });
    words = [];
    piped = pipes;
    if (pipes) return;
    andOr = separator === '&&' || separator === '||';
    follows = separator;
  };
  const child = (from: number, close: ')' | '`'): number => {
    const parsed = parseScript(command, from, close);
    items.push({ kind: 'child', items: parsed.items });
    return parsed.end;
  };

  let index = start;
  while (index < command.length) {
    const char = command[index];
    const next = command[index + 1];
    if (char === closer) {
      endCommand(';');
      return { items, end: index + 1 };
    }
    if (char === '\\') {
      if (next === '\n') {
        index += 2;
        continue;
      }
      if (next !== undefined) {
        quotedStart ||= !started;
        text += next;
        started = true;
      }
      index += 2;
      continue;
    }
    if (char === "'") {
      const close = command.indexOf("'", index + 1);
      const stop = close === -1 ? command.length : close;
      text += command.slice(index + 1, stop);
      quotedStart ||= !started;
      started = true;
      quoted = true;
      index = stop + 1;
      continue;
    }
    if (char === '"') {
      index++;
      quotedStart ||= !started;
      started = true;
      quoted = true;
      while (index < command.length && command[index] !== '"') {
        if (command[index] === '\\' && index + 1 < command.length) {
          text += command[index + 1];
          index += 2;
        } else if (command[index] === '$' && command[index + 1] === '(') {
          index = child(index + 2, ')');
          text += '$()';
        } else if (command[index] === '`' && closer !== '`') {
          index = child(index + 1, '`');
          text += '$()';
        } else {
          text += command[index];
          index++;
        }
      }
      index++;
      continue;
    }
    if (char === '$' && next === '(') {
      index = child(index + 2, ')');
      text += '$()';
      started = true;
      continue;
    }
    if (char === '`') {
      index = child(index + 1, '`');
      text += '$()';
      started = true;
      continue;
    }
    if ((char === '<' || char === '>') && next === '(') {
      endWord();
      index = child(index + 2, ')');
      continue;
    }
    if (char === '(') {
      endCommand('');
      index = child(index + 1, ')');
      continue;
    }
    if (char === '#' && !started) {
      while (index < command.length && command[index] !== '\n') index++;
      continue;
    }
    if (char === '<' && next === '<' && command[index + 2] !== '<') {
      endWord();
      const heredoc = readHeredocDelimiter(command, index + 2);
      if (heredoc) {
        heredocs.push({ delimiter: heredoc.delimiter, strip: heredoc.strip });
        index = heredoc.end;
      } else {
        index += 2;
      }
      continue;
    }
    if (char === '<' || char === '>' || (char === '&' && next === '>')) {
      if (started && /^\d+$/u.test(text) && !quoted) {
        text = '';
        started = false;
      }
      endWord();
      index += char === '&' ? 2 : 1;
      while (command[index] === '>' || command[index] === '&' || command[index] === '|' || command[index] === '<')
        index++;
      if (/^\d|^-/u.test(command[index] ?? '') && command[index - 1] === '&') {
        while (/[\d-]/u.test(command[index] ?? '')) index++;
        continue;
      }
      dropNext = true;
      continue;
    }
    if (char === '\n') {
      endCommand('\n');
      index++;
      for (const heredoc of heredocs.splice(0)) {
        while (index < command.length) {
          const lineEnd = command.indexOf('\n', index);
          const stop = lineEnd === -1 ? command.length : lineEnd;
          const line = command.slice(index, stop);
          index = stop + 1;
          if ((heredoc.strip ? line.replace(/^\t+/u, '') : line) === heredoc.delimiter) break;
        }
      }
      continue;
    }
    const pair = char + (next ?? '');
    if (pair === '&&' || pair === '||' || pair === '|&' || pair === ';;') {
      endCommand(pair);
      index += 2;
      continue;
    }
    if (char === '|' || char === ';' || char === '&' || char === ')') {
      endCommand(char);
      index++;
      continue;
    }
    if (char === ' ' || char === '\t') {
      endWord();
      index++;
      continue;
    }
    text += char;
    started = true;
    index++;
  }
  endCommand('\n');
  return { items, end: index };
}

function stripPrefixes(words: Word[]): Word[] {
  let rest = words;
  for (;;) {
    const head = rest[0];
    if (!head) return rest;
    if (!head.quotedStart && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(head.text)) {
      rest = rest.slice(1);
      continue;
    }
    if (prefixWords.has(head.text)) {
      rest = rest.slice(1);
      continue;
    }
    const name = base(head.text);
    if (optionPrefixes.has(name)) {
      rest = rest.slice(1);
      while (
        rest[0] &&
        (rest[0].text.startsWith('-') || (name === 'env' && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(rest[0].text)))
      )
        rest = rest.slice(1);
      continue;
    }
    if (name === 'timeout' || name === 'gtimeout') {
      rest = rest.slice(1);
      while (rest[0]?.text.startsWith('-')) rest = rest.slice(1);
      rest = rest.slice(1);
      continue;
    }
    if (name === 'xargs') {
      rest = rest.slice(1);
      while (rest[0]?.text.startsWith('-')) {
        const flag = rest[0].text;
        rest = rest.slice(xargsArgFlags.has(flag) ? 2 : 1);
      }
      continue;
    }
    return rest;
  }
}

function grepIsUnboundedRecursive(args: Word[]): boolean {
  let recursive = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!.text;
    if (arg === '--') break;
    if (arg.startsWith('--exclude-dir')) return false;
    if (arg === '--recursive' || arg === '--dereference-recursive' || arg === '--directories=recurse') {
      recursive = true;
      continue;
    }
    if (arg === '--directories' && args[index + 1]?.text === 'recurse') {
      recursive = true;
      index++;
      continue;
    }
    if (arg.startsWith('--')) {
      if (grepLongArgFlags.has(arg)) index++;
      continue;
    }
    if (!arg.startsWith('-') || arg === '-') continue;
    for (let position = 1; position < arg.length; position++) {
      const flag = arg.charAt(position);
      if (flag === 'r' || flag === 'R') recursive = true;
      if (grepArgFlags.has(flag)) {
        const value = arg.slice(position + 1) || args[index + 1]?.text;
        if (flag === 'd' && value === 'recurse') recursive = true;
        if (position === arg.length - 1) index++;
        break;
      }
    }
  }
  return recursive;
}

function expandHome(path: string, home: string): string | undefined {
  if (path === '~' || path.startsWith('~/')) return home + path.slice(1);
  const variable = /^(?:\$HOME|\$\{HOME\})(?=\/|$)/u.exec(path);
  if (variable) return home + path.slice(variable[0].length);
  if (path.startsWith('~') || path.includes('$')) return undefined;
  return path;
}

function isHomeOrAncestor(path: string, cwd: string | undefined, home: string): boolean {
  const expanded = expandHome(path.replace(/\/\*$/u, '') || '/', home);
  if (expanded === undefined) return false;
  if (!expanded.startsWith('/') && cwd === undefined) return false;
  const target = resolve(cwd ?? '/', expanded);
  for (let ancestor = home; ; ancestor = dirname(ancestor)) {
    if (target === ancestor) return true;
    if (ancestor === dirname(ancestor)) return false;
  }
}

function findIsHomeWide(args: Word[], cwd: string | undefined, home: string): boolean {
  let index = 0;
  const roots: string[] = [];
  while (index < args.length && /^-[HLPEXdsx]+$/u.test(args[index]!.text)) index++;
  while (index < args.length) {
    const arg = args[index]!.text;
    if (arg === '-f' && args[index + 1]) {
      roots.push(args[index + 1]!.text);
      index += 2;
      continue;
    }
    if (arg.startsWith('-') || arg === '(' || arg === '!') break;
    roots.push(arg);
    index++;
  }
  if (roots.length === 0) roots.push('.');
  for (let position = index; position < args.length; position++) {
    if (args[position]!.text !== '-maxdepth') continue;
    const depth = Number(args[position + 1]?.text);
    if (Number.isInteger(depth) && depth <= maxFindDepth) return false;
  }
  return roots.some((root) => isHomeOrAncestor(root, cwd, home));
}

function changeDirectory(args: Word[], cwd: string | undefined, home: string): string | undefined {
  const target = args.find((arg) => !arg.text.startsWith('-') || arg.text === '-')?.text;
  if (target === undefined) return home;
  if (target === '-') return undefined;
  const expanded = expandHome(target, home);
  if (expanded === undefined) return undefined;
  if (expanded.startsWith('/')) return resolve(expanded);
  return cwd === undefined ? undefined : resolve(cwd, expanded);
}

// The index of git's subcommand in `args`, past options such as `-C DIR`.
function gitSubcommand(args: Word[]): number {
  let index = 0;
  while (args[index]?.text.startsWith('-')) index += gitArgOptions.has(args[index]!.text) ? 2 : 1;
  return index;
}

// For a `git stash` that reads or changes the stash list, returns the git options before `stash`, such as `-C DIR`.
function stashGitOptions(args: Word[], home: string): string[] | undefined {
  const at = gitSubcommand(args);
  if (args[at]?.text !== 'stash' || safeStashCommands.has(args[at + 1]?.text ?? '')) return undefined;
  // The shell expands `~` and `$HOME` before git sees them; a quoted `~` stays literal.
  return args
    .slice(0, at)
    .map((arg, index) =>
      !gitArgOptions.has(args[index - 1]?.text ?? '') || (arg.quotedStart && arg.text.startsWith('~'))
        ? arg.text
        : (expandHome(arg.text, home) ?? arg.text),
    );
}

function hasLinkedWorktrees(dir: string, gitOptions: string[] = []): boolean {
  const result = spawnSync('git', [...gitOptions, 'worktree', 'list', '--porcelain'], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 5000,
  });
  if (result.status !== 0) return false;
  return result.stdout.split('\n').filter((line) => line.startsWith('worktree ')).length > 1;
}

// `gh pr merge`, or a `gh api` call that merges or queues a merge through REST or GraphQL. `-R`/`--repo` may sit before
// or between the subcommands, so the check reads only the words that are not options or their values.
function ghMerges(args: Word[]): boolean {
  const words = args
    .filter((arg, index) => !arg.text.startsWith('-') && !['-R', '--repo'].includes(args[index - 1]?.text ?? ''))
    .map((arg) => arg.text);
  if (words[0] === 'pr') return words[1] === 'merge';
  return (
    words[0] === 'api' &&
    args.some((arg) =>
      /\/pulls\/[^/\s]+\/merge\b|mergePullRequest|enablePullRequestAutoMerge|enqueuePullRequest/u.test(arg.text),
    )
  );
}

// `gh pr create`, or a `gh pr edit` that sets the title or body.
function ghWritesPr(args: Word[]): boolean {
  const words = args
    .filter((arg, index) => !arg.text.startsWith('-') && !['-R', '--repo'].includes(args[index - 1]?.text ?? ''))
    .map((arg) => arg.text);
  if (words[0] !== 'pr') return false;
  return (
    words[1] === 'create' ||
    (words[1] === 'edit' && args.some((arg) => /^(-[tbF]|--title|--body|--body-file)(=|$)/u.test(arg.text)))
  );
}

const backpressureFile = (env: NodeJS.ProcessEnv = process.env): string =>
  env.JOB_RUNNER_BACKPRESSURE ?? '/tmp/runner-backpressure';

/**
 * Why the Mac is slowed down, or undefined while it is not. `runner/slowdown.ts` keeps the backpressure file only while
 * the Mac is slowed down, with the reason on its first line; an empty file still means slowed down, as in the runner.
 */
function slowedDown(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const file = backpressureFile(env);
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n')[0]!.trim() || `${file} exists` : undefined;
}

// The first word that is not an option, and the words from it on.
const program = (args: Word[]): Word[] =>
  args.slice(
    Math.max(
      0,
      args.findIndex((arg) => !arg.text.startsWith('-')),
    ),
  );
// Playwright options and commands that only print, and start no browser.
const playwrightInfo = /^(?:-V|--version|-h|--help|help)$/u;

type Launched = { launch: Launch; dir: string };

/**
 * Each `next dev`, Playwright and `ffmpeg` that `items` start, with the folder each starts in: run as itself, through a
 * package runner such as `npx`, or as a package script in that folder's package.json, such as `npm run dev` for
 * `next dev`. A `cd` moves the commands after it, unless it runs in a child shell. `depth` stops a script that runs itself.
 */
function launches(items: Item[], dir: string, home: string, depth = 0): Launched[] {
  let current = dir;
  return items.flatMap((item) => {
    if (item.kind === 'child') return launches(item.items, current, home, depth);
    const words = stripPrefixes(item.words);
    const name = base(words[0]?.text ?? '');
    if (name !== 'cd' && name !== 'pushd') return launch(words, current, home, depth);
    if (!item.child) current = changeDirectory(words.slice(1), current, home) ?? current;
    return [];
  });
}

function launch(words: Word[], dir: string, home: string, depth: number): Launched[] {
  const [head, ...args] = words;
  if (!head || depth > 3) return [];
  const name = base(head.text);
  const plain = args
    .filter((arg, index) => !arg.text.startsWith('-') && !packageValueFlags.has(args[index - 1]?.text ?? ''))
    .map((arg) => arg.text);
  const found = (what: Launch): Launched[] => [{ launch: what, dir }];
  if (name === 'ffmpeg') return found('`ffmpeg`');
  if (name === 'next') return plain[0] === 'dev' ? found('`next dev`') : [];
  if (name === 'playwright') return args.every((arg) => playwrightInfo.test(arg.text)) ? [] : found('Playwright');
  if (packageRunners.has(name)) return launch(program(args), dir, home, depth);
  if (shells.has(name)) {
    const flag = args.findIndex((arg) => /^-[a-z]*c[a-z]*$/u.test(arg.text));
    return flag === -1 ? [] : launches(parseScript(args[flag + 1]?.text ?? '', 0).items, dir, home, depth);
  }
  if (!packageManagers.has(name) || !plain[0]) return [];
  if (['exec', 'x', 'dlx'].includes(plain[0]))
    return launch(program(args.slice(args.findIndex((arg) => arg.text === plain[0]) + 1)), dir, home, depth);
  const named = ['run', 'run-script'].includes(plain[0]) ? plain[1] : plain[0] === 't' ? 'test' : plain[0];
  let scripts: Record<string, unknown> = {};
  try {
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
      scripts?: Record<string, unknown>;
    };
    scripts = manifest.scripts ?? {};
  } catch {
    /* no package.json here, so no script */
  }
  const script = named === undefined ? undefined : scripts[named];
  if (typeof script === 'string') return launches(parseScript(script, 0).items, dir, home, depth + 1);
  // pnpm, yarn and bun run a package's own program when no script has its name, as in `pnpm next dev`.
  return name !== 'npm' && named === plain[0] ? launch(program(args), dir, home, depth) : [];
}

/**
 * The checkout that holds `dir`, as a real path: its git worktree, or `dir` outside git. In git, `lock` is a file in the
 * worktree's own git folder, which goes when the worktree does.
 */
function checkoutOf(dir: string): { checkout: string; lock: string | undefined } {
  const git = spawnSync('git', ['rev-parse', '--show-toplevel', '--git-path', 'next-dev.lock'], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 5000,
  });
  const [top, lock] = git.status === 0 ? git.stdout.trim().split('\n') : [];
  const checkout = top ?? dir;
  return { checkout: existsSync(checkout) ? realpathSync(checkout) : checkout, lock: lock && resolve(dir, lock) };
}

// A running `next dev`: the `next-server (vX)` process it starts, or its own `next dev` command line.
const nextDevProcess = /(?:^|\/)next-server\b|(?:^|[\s/])next\s+dev\b/u;

/**
 * A `next dev` server that runs in `checkout`: its working folder or a path on its command line is in it, found as
 * `runner/reap.ts` finds a closed ticket's leftovers.
 */
function runningNextDev(checkout: string): { pid: number; command: string } | undefined {
  const ps =
    spawnSync('ps', ['-x', '-U', String(userInfo().uid), '-o', 'pid=,command='], {
      encoding: 'utf8',
      maxBuffer: 64 << 20,
      timeout: 5000,
    }).stdout ?? '';
  const servers = ps.split('\n').flatMap((line) => {
    const match = /^\s*(\d+)\s+(.*)$/u.exec(line);
    return match && nextDevProcess.test(match[2]!) ? [{ pid: Number(match[1]), command: match[2]! }] : [];
  });
  if (!servers.length) return undefined;
  // lsof exits 1 when it cannot read some process, and still prints the rest.
  const lsof =
    spawnSync('lsof', ['-a', '-d', 'cwd', '-p', servers.map((server) => server.pid).join(','), '-Fpn'], {
      encoding: 'utf8',
      timeout: 5000,
    }).stdout ?? '';
  const cwds = new Map<number, string>();
  let pid = 0;
  for (const line of lsof.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1));
    else if (line.startsWith('n')) cwds.set(pid, line.slice(1));
  }
  const inCheckout = (path: string) => path === checkout || path.startsWith(`${checkout}/`);
  return servers.find(
    (server) => inCheckout(cwds.get(server.pid) ?? '') || server.command.split(/\s+/u).some(inCheckout),
  );
}

const quote = (text: string): string => `'${text.replaceAll("'", "'\\''")}'`;

/**
 * What a runner lead's bash call may not start, or the command to run in its place. While the Mac is slowed down it
 * starts no `next dev`, Playwright or `ffmpeg`. A checkout runs one `next dev` at a time: a call may start one, and only
 * while none runs there. A server that started a moment ago may not show in `ps` yet, so the call runs holding a
 * `lockf` lock on `next-dev.lock` in the checkout's git folder, on fd 7, which the server inherits and holds while it runs, as
 * `heavy-slot` holds its slot; a second call that finds the lock held exits 75 before any of it runs.
 */
export function launchGuard(
  command: string,
  cwd: string,
  home: string = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): { reason: string } | { command: string } | undefined {
  if (!env.JOB_RUNNER_HEAVY_SLOT) return undefined;
  const found = launches(parseScript(command, 0).items, cwd, home);
  if (!found.length) return undefined;
  const why = slowedDown(env);
  if (why) return { reason: slowdownHint(found[0]!.launch, why, backpressureFile(env)) };
  const servers = found.filter((entry) => entry.launch === '`next dev`');
  if (servers.length > 1) return { reason: nextDevTwiceHint };
  if (!servers.length) return undefined;
  const { checkout, lock } = checkoutOf(servers[0]!.dir);
  const running = runningNextDev(checkout);
  if (running) return { reason: nextDevHint(running, checkout) };
  if (!lock || !existsSync('/usr/bin/lockf')) return undefined;
  return {
    command: `{ exec 7>>${quote(lock)} && /usr/bin/lockf -s -t 0 7; } || { echo ${quote(`${notRunNote} ${nextDevStartingHint(checkout, lock)}`)} >&2; exit 75; }\n${command}`,
  };
}

export function searchGuardReason(
  command: string,
  cwd: string,
  home: string = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const noMerge = env.JOB_RUNNER_NO_MERGE === '1';
  // The runner sets JOB_RUNNER_HEAVY_SLOT for every lead, sub-lead and their subagents, and for nothing else.
  const lead = !!env.JOB_RUNNER_HEAVY_SLOT;
  const visit = (items: Item[], start: string | undefined): string | undefined => {
    let current = start;
    let earlier = false;
    let opened = false;
    let pipedIn = false;
    // A pipe earlier in this `&&` or `||` list hid the exit of the steps that fed it.
    let hidden = false;
    for (const item of items) {
      if (item.kind === 'child') {
        const reason = visit(item.items, current);
        if (reason) return reason;
        earlier = true;
        continue;
      }
      if (item.backgroundsList) return backgroundListHint;
      const words = stripPrefixes(item.words);
      const head = words[0];
      const guarded = opened || blockOpeners.has(item.words[0]!.text);
      const runsAfterFailure = earlier && unconditional.has(item.follows) && !guarded;
      if (!pipedIn && item.follows !== '&&' && item.follows !== '||') hidden = false;
      const runsAfterHiddenFailure = hidden && !pipedIn && item.follows === '&&';
      pipedIn = item.pipes;
      hidden ||= item.pipes;
      earlier = true;
      opened = !head && blockOpeners.has(item.words[item.words.length - 1]!.text);
      if (!head) continue;
      const name = base(head.text);
      const args = words.slice(1);
      if (name === 'cd' || name === 'pushd') {
        if (!item.child) current = changeDirectory(args, current, home);
        continue;
      }
      if (shells.has(name)) {
        const flag = args.findIndex((arg) => /^-[a-z]*c[a-z]*$/u.test(arg.text));
        const script = flag === -1 ? undefined : args[flag + 1]?.text;
        if (script !== undefined) {
          const reason = visit(parseScript(script, 0).items, current);
          if (reason) return reason;
        }
        continue;
      }
      if (
        (name === 'grep' || name === 'egrep' || name === 'fgrep' || name === 'ggrep') &&
        grepIsUnboundedRecursive(args)
      )
        return grepHint;
      if ((name === 'find' || name === 'gfind') && findIsHomeWide(args, current, home)) return findHint;
      if (name === 'osascript') return osascriptHint;
      if (noMerge && name === 'gh' && ghMerges(args)) return mergeHint;
      if (lead && name === 'gh' && ghWritesPr(args)) return prHint;
      if (name === 'git') {
        const gitOptions = stashGitOptions(args, home);
        if (gitOptions && hasLinkedWorktrees(current ?? cwd, gitOptions)) return stashHint;
      }
      const publishes =
        (name === 'git' && args[gitSubcommand(args)]?.text === 'push') ||
        (name === 'gh' && ghMerges(args)) ||
        (name === 'ticket.ts' && args[0]?.text === 'done');
      if (publishes && runsAfterFailure) return publishHint;
      if (publishes && runsAfterHiddenFailure) return pipeHint;
    }
    return undefined;
  };
  return visit(parseScript(command, 0).items, cwd);
}

const suiteRunners = new Set(['vitest', 'jest']);
const packageManagers = new Set(['npm', 'pnpm', 'yarn', 'bun']);
const packageRunners = new Set(['npx', 'pnpx', 'bunx']);
const packageValueFlags = new Set(['--prefix', '-C', '--dir', '--cwd', '--workspace', '-w', '--filter', '-F']);

// A test file named on the command line, such as `src/a.test.ts`: a run that names one runs those files, not the suite.
const testFile = /\.(?:test|spec)\.[cm]?[jt]sx?$/u;
// vitest flags that take no value: the `parseCLI` of vitest 3.2 and 5.1 keeps the word after each as the run's filter. After
// any other option the word may be its value, as in `--exclude src/a.test.ts`, `-t name` or vitest 5's `-u src/a.test.ts`,
// which start the whole suite, so it does not count.
const noValueFlags = new Set([
  '--run',
  '--watch',
  '-w',
  '--coverage',
  '--ui',
  '--passWithNoTests',
  '--globals',
  '--isolate',
  '--allowOnly',
  '--dom',
  '--typecheck',
  '--hideSkippedTests',
  '--clearScreen',
  '--logHeapUsage',
  '--standalone',
  '--expandSnapshotDiff',
  '--printConsoleTrace',
]);
const option = (word: Word | undefined): boolean =>
  !!word &&
  word.text.startsWith('-') &&
  word.text !== '--' &&
  !word.text.includes('=') &&
  !noValueFlags.has(word.text) &&
  !word.text.startsWith('--no-');
// Words that pick no tests: a vitest subcommand, a flag's `false`, the whole folder, or a variable that may be empty.
const notFilter = /^(?:run|watch|dev|related|bench|list|true|false|\.|\$.*)$/u;

// Whether a test run picks its tests: it names a test file, or gives vitest or jest any filter word. vitest ignores the
// words after `--`. A jest option such as `--testPathIgnorePatterns a b` takes every word after it, so only the words before
// jest's first option count.
function picksTests(words: Word[]): boolean {
  const picks = (list: Word[], matches: (text: string) => boolean): boolean =>
    list.some(
      (word, index) => index > 0 && !word.text.startsWith('-') && !option(list[index - 1]) && matches(word.text),
    );
  if (picks(words, (text) => testFile.test(text))) return true;
  const runner = words.findLastIndex((word) => suiteRunners.has(base(word.text)));
  if (runner === -1) return false;
  const args = words.slice(runner);
  const jest = base(args[0]!.text) === 'jest';
  const end = args.findIndex((word) => (jest ? word.text.startsWith('-') : word.text === '--'));
  return picks(end === -1 ? args : args.slice(0, end), (text) => !notFilter.test(text));
}

// Whether a command runs tests: vitest or jest however started, the `check` script, or a package script whose name starts
// with test. A `check:content` or a repo's `.agents/verify` does not count: they run fast static checks.
function runsTests(words: Word[]): boolean {
  const [head, ...args] = words as [Word, ...Word[]];
  const name = base(head.text);
  if (suiteRunners.has(name)) return true;
  const plain = args
    .filter((arg, index) => !arg.text.startsWith('-') && !packageValueFlags.has(args[index - 1]?.text ?? ''))
    .map((arg) => arg.text);
  if (packageRunners.has(name)) return suiteRunners.has(base(plain[0] ?? ''));
  if (!packageManagers.has(name)) return false;
  const [first = '', second = ''] = plain;
  if (['exec', 'x', 'dlx'].includes(first)) return suiteRunners.has(base(second));
  const script = ['run', 'run-script'].includes(first) ? second : first;
  return script === 't' || script === 'check' || suiteRunners.has(script) || script.startsWith('test');
}

/**
 * The command to run in place of a runner lead's full test suite, so that suite takes its turn on the Mac's one heavy
 * slot and waits in line while another run holds it. A run that names its test files or a filter is short and runs at
 * once (ALE-1318). `lead.sh` sets JOB_RUNNER_HEAVY_SLOT to `<runner>/heavy-slot run KEY` for the
 * lead, its subagents and the reviewers it starts. The wait is half the call's timeout, so the suite keeps the other half,
 * or 30 minutes with no timeout. A suite that is an argument of the call's own `heavy-slot` is not a command here, so
 * `heavy-slot run KEY -- npm test` stays as it is; a chain that also runs a suite outside it is wrapped whole, and the
 * inner `heavy-slot` then runs at once, since it sees HEAVY_SLOT. A call inside the slot already stays as it is. When the
 * slot stays busy, none of the call runs, so `heavy-slot` opens its refusal with `heavySlotRefusal`, from
 * HEAVY_SLOT_REFUSAL.
 */
export function heavySlotCommand(
  command: string,
  timeout?: number,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const run = env.JOB_RUNNER_HEAVY_SLOT;
  if (!run || env.HEAVY_SLOT) return undefined;
  let suite = false;
  const visit = (items: Item[]): void => {
    for (const item of items) {
      if (item.kind === 'child') {
        visit(item.items);
        continue;
      }
      const words = stripPrefixes(item.words);
      if (!words[0]) continue;
      const name = base(words[0].text);
      const flag = shells.has(name) ? words.findIndex((word) => /^-[a-z]*c[a-z]*$/u.test(word.text)) : -1;
      if (flag !== -1) visit(parseScript(words[flag + 1]?.text ?? '', 0).items);
      else if (runsTests(words) && !picksTests(words)) suite = true;
    }
  };
  visit(parseScript(command, 0).items);
  if (!suite) return undefined;
  const wait = timeout && timeout > 0 ? Math.max(1, Math.floor(timeout / 2)) : 1800;
  return `HEAVY_SLOT_REFUSAL=${quote(heavySlotRefusal)} ${run} --wait ${wait} -- bash -c ${quote(command)}`;
}

// The words of a command that may name a shared env: each one but a search pattern, as in `--grep prod` or `--pattern=prod`.
function targetWords(words: Word[]): Word[] {
  return words.filter((word, index) => {
    const equals = word.text.indexOf('=');
    return (
      !patternFlags.has(words[index - 1]?.text ?? '') &&
      !(equals !== -1 && patternFlags.has(word.text.slice(0, equals)))
    );
  });
}

function targetOf(word: Word): string | undefined {
  const target = word.text.slice(word.text.indexOf('=') + 1).toLowerCase();
  return sharedTargets.has(target) ? target : undefined;
}

// A `for` loop's variable and the shared envs in its list. `while` and `until` loops have neither, so each `done` closes its own loop.
type Loop = { variable: string; targets: string[] };

function mentions(words: Word[], variable: string): boolean {
  return words.some((word) => new RegExp(`\\$\\{?${variable}\\b`, 'u').test(word.text));
}

export function sharedWrites(command: string): SharedWrite[] {
  const writes: SharedWrite[] = [];
  // `inherited` holds the loops around these items. A program in a loop's body runs against the loop's shared envs, since it may
  // reach them through another variable, as in `X=$PROD_URL`, unless it uses the loop's variable only as a search pattern.
  const visit = (items: Item[], inherited: Loop[] = []): void => {
    const loops: Loop[] = [];
    for (const item of items) {
      const around = [...inherited, ...loops];
      if (item.kind === 'child') {
        visit(item.items, around);
        continue;
      }
      const words = stripPrefixes(item.words);
      const head = words[0];
      if (
        item.words
          .slice(0, item.words.length - words.length)
          .some((word) => word.text === 'while' || word.text === 'until')
      )
        loops.push({ variable: '', targets: [] });
      if (!head) continue;
      if (head.text === 'for') {
        const list = words.findIndex((word) => word.text === 'in');
        loops.push({
          variable: /^[A-Za-z_]\w*$/u.test(words[1]?.text ?? '') ? words[1]!.text : '',
          targets: list === -1 ? [] : words.slice(list + 1).flatMap((word) => targetOf(word) ?? []),
        });
        continue;
      }
      if (head.text === 'done') {
        loops.pop();
        continue;
      }
      let program = base(head.text);
      let script: Word | undefined;
      if (shells.has(program)) {
        const flag = words.findIndex((word) => /^-[a-z]*c[a-z]*$/u.test(word.text));
        if (flag === -1) {
          const file = words.slice(1).find((word) => !word.text.startsWith('-'));
          if (file) program = base(file.text);
        } else {
          // A target on the shell itself, as in `DEPLOY_ENV=staging bash -c './deploy'`, belongs to the script's first program.
          script = words[flag + 1];
          const inner = parseScript(script?.text ?? '', 0).items;
          visit(inner, around);
          const first = inner.find((entry) => entry.kind === 'command');
          const firstHead = first?.kind === 'command' ? stripPrefixes(first.words)[0] : undefined;
          if (firstHead) program = base(firstHead.text);
        }
      }
      if (localTools.has(program) || runsTests(words)) continue;
      const named = targetWords(item.words).filter((word) => word !== script);
      const looped = around.filter(
        ({ variable }) => !variable || !mentions(item.words, variable) || mentions(named, variable),
      );
      for (const target of [
        ...looped.flatMap((loop) => loop.targets),
        ...named.flatMap((word) => targetOf(word) ?? []),
      ]) {
        if (!writes.some((write) => write.program === program && write.target === target))
          writes.push({ program, target });
      }
    }
  };
  visit(parseScript(command, 0).items);
  return writes;
}

// The text of the assistant message that carries the current call. Pi syncs the session through that message before `tool_call`.
function callingMessageText(ctx: ExtensionContext): string {
  const branch = ctx.sessionManager.getBranch();
  for (let index = branch.length - 1; index >= 0; index--) {
    const entry = branch[index]!;
    if (entry.type !== 'message' || entry.message.role !== 'assistant') continue;
    return entry.message.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n');
  }
  return '';
}

function announces(text: string, { program, target }: SharedWrite): boolean {
  return text
    .toLowerCase()
    .split('\n')
    .some(
      (line) => line.includes(program.toLowerCase()) && line.includes(target) && /\b(?:hosted|local)\b/u.test(line),
    );
}

export function registerSearchGuard(pi: ExtensionAPI): void {
  pi.on('tool_call', (event, ctx) => {
    // The interactive-subagents extension's `subagent` tool starts a sub-lead in its own Pi, which runs its own suites and servers.
    if (
      event.toolName === 'subagent' &&
      (event.input as { agent?: unknown }).agent === 'sub-lead' &&
      process.env.JOB_RUNNER_HEAVY_SLOT
    ) {
      const why = slowedDown();
      if (why)
        return {
          block: true,
          reason: `Blocked: the sub-lead did not start. ${slowdownHint('a sub-lead', why, backpressureFile())}`,
        };
    }
    if (!isToolCallEventType('bash', event)) return;
    const reason = searchGuardReason(event.input.command, ctx.cwd);
    if (reason) return { block: true, reason: `${notRunNote} ${reason}` };
    const writes = sharedWrites(event.input.command);
    if (writes.length) {
      const text = callingMessageText(ctx);
      const unannounced = writes.filter((write) => !announces(text, write));
      if (unannounced.length) return { block: true, reason: `${notRunNote} ${sharedWriteHint(unannounced)}` };
    }
    const launched = launchGuard(event.input.command, ctx.cwd);
    if (launched && 'reason' in launched) return { block: true, reason: `${notRunNote} ${launched.reason}` };
    if (launched) event.input.command = launched.command;
    // Pi runs the call as patched here: a runner lead's test suite waits for the heavy slot (ALE-1177).
    const slotted = heavySlotCommand(event.input.command, event.input.timeout);
    if (slotted) event.input.command = slotted;
  });
}
