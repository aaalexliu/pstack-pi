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
export type Launch = '`next dev`' | 'Playwright' | '`ffmpeg`' | 'a sub-lead';
export const slowdownHint = (launch: Launch, why: string, file: string): string =>
  `This call starts ${launch}, and the Mac is slowed down: ${why}. While \`${file}\` exists, a runner lead starts no \`next dev\`, Playwright, \`ffmpeg\` or sub-lead, since each takes memory the Mac does not have. Retry once that file is gone; steps that need none of them can run now. This is a routine redirect, not a papercut.`;
export const nextDevTwiceHint =
  "This call starts `next dev` more than once, and a runner lead's checkout runs one at a time (ALE-1371). Start one server and use it for each step. This is a routine redirect, not a papercut.";
const nextDevStartingHint = (checkout: string, lock: string): string =>
  `Another call started a \`next dev\` in this checkout, \`${checkout}\`, and it still runs, though it may not show in \`ps\` yet: \`lsof ${lock}\` names it. A runner lead's checkout runs one at a time (ALE-1371). Use that one, or stop it and start yours again. This is a routine redirect, not a papercut.`;
export const nextDevHint = (server: { pid: number; command: string }, checkout: string): string =>
  `A \`next dev\` server already runs in this checkout, \`${checkout}\`: pid ${server.pid}, \`${server.command}\`. A runner lead's checkout runs one at a time (ALE-1371). Use that one, as \`lsof -a -p ${server.pid} -iTCP -sTCP:LISTEN\` shows its port, or stop it with \`kill ${server.pid}\` and start yours again. This is a routine redirect, not a papercut.`;
type SharedWrite = { program: string; target: string };

export const sharedWriteHint = (writes: SharedWrite[]): string => {
  const runs = writes.map(({ program, target }) => `\`${program}\` against \`${target}\``).join(' and ');
  const { program, target } = writes[0]!;
  return `Shared-system write: this command runs ${runs}, a shared environment, and the text of the message that holds it has no line naming that. Before it runs, write one line of reply text, not thinking, for each: name the program, the target, and whether the target is local or hosted, such as "Running \`${program}\` against ${target} (hosted)." Then call it again in the message that holds the lines. This is a routine redirect, not a papercut.`;
};

const sharedTargets = new Set(['staging', 'prod', 'production']);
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
const patternFlags = new Set(['--grep', '--regexp', '--pattern']);

const maxFindDepth = 3;

type Word = { text: string; quotedStart: boolean };
type Item =
  | {
      kind: 'command';
      words: Word[];
      inChildShell: boolean;
      separatorBefore: string;
      backgroundsList: boolean;
      pipesOutput: boolean;
    }
  | { kind: 'childShell'; items: Item[] };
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
const stashCommandsLeavingListAlone = new Set(['list', 'show', 'create']);
const separatorsIgnoringFailure = new Set([';', '\n', '&']);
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

function parseScript(command: string, start: number, closer?: ')' | '`'): Parsed {
  const items: Item[] = [];
  let words: Word[] = [];
  let text = '';
  let quoted = false;
  let quotedStart = false;
  let started = false;
  let dropNext = false;
  let piped = false;
  let separatorBefore = '';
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
    const listContinues = !words.length && (separator === '\n' || separator === '');
    if (listContinues) return;
    const pipes = separator === '|' || separator === '|&';
    if (words.length)
      items.push({
        kind: 'command',
        words,
        inChildShell: piped || pipes || separator === '&',
        separatorBefore,
        backgroundsList: separator === '&' && andOr,
        pipesOutput: pipes,
      });
    words = [];
    piped = pipes;
    if (pipes) return;
    andOr = separator === '&&' || separator === '||';
    separatorBefore = separator;
  };
  const child = (from: number, close: ')' | '`'): number => {
    const parsed = parseScript(command, from, close);
    items.push({ kind: 'childShell', items: parsed.items });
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

function gitSubcommandIndex(args: Word[]): number {
  let index = 0;
  while (args[index]?.text.startsWith('-')) index += gitArgOptions.has(args[index]!.text) ? 2 : 1;
  return index;
}

function gitOptionsBeforeSharedStash(args: Word[], home: string): string[] | undefined {
  const at = gitSubcommandIndex(args);
  if (args[at]?.text !== 'stash' || stashCommandsLeavingListAlone.has(args[at + 1]?.text ?? '')) return undefined;
  return args.slice(0, at).map((arg, index) => {
    const tildeStaysLiteral = arg.quotedStart && arg.text.startsWith('~');
    const textFromShell = tildeStaysLiteral ? arg.text : (expandHome(arg.text, home) ?? arg.text);
    return gitArgOptions.has(args[index - 1]?.text ?? '') ? textFromShell : arg.text;
  });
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

function slowdownReason(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const file = backpressureFile(env);
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n')[0]!.trim() || `${file} exists` : undefined;
}

const fromFirstNonOption = (args: Word[]): Word[] =>
  args.slice(
    Math.max(
      0,
      args.findIndex((arg) => !arg.text.startsWith('-')),
    ),
  );
const playwrightPrintsOnly = /^(?:-V|--version|-h|--help|help)$/u;

const maxNestedScripts = 3;

type Launched = { launch: Launch; dir: string; reusesServer?: true };

function launches(items: Item[], dir: string, home: string, nestedScripts = 0): Launched[] {
  let current = dir;
  return items.flatMap((item) => {
    if (item.kind === 'childShell') return launches(item.items, current, home, nestedScripts);
    const words = stripPrefixes(item.words);
    const name = base(words[0]?.text ?? '');
    if (name !== 'cd' && name !== 'pushd') return launch(words, current, home, nestedScripts);
    if (!item.inChildShell) current = changeDirectory(words.slice(1), current, home) ?? current;
    return [];
  });
}

function launch(words: Word[], dir: string, home: string, nestedScripts: number): Launched[] {
  const [head, ...args] = words;
  if (!head || nestedScripts > maxNestedScripts) return [];
  const name = base(head.text);
  const plain = plainArgs(args);
  const found = (what: Launch): Launched[] => [{ launch: what, dir }];
  if (name === 'ffmpeg') return found('`ffmpeg`');
  if (name === 'next') return plain[0] === 'dev' ? found('`next dev`') : [];
  if (name === 'playwright') return args.every((arg) => playwrightPrintsOnly.test(arg.text)) ? [] : found('Playwright');
  if (packageRunners.has(name)) return launch(fromFirstNonOption(args), dir, home, nestedScripts);
  if (shells.has(name)) {
    const flag = args.findIndex((arg) => /^-[a-z]*c[a-z]*$/u.test(arg.text));
    return flag === -1 ? [] : launches(parseScript(args[flag + 1]?.text ?? '', 0).items, dir, home, nestedScripts);
  }
  if (!packageManagers.has(name) || !plain[0]) return [];
  if (['exec', 'x', 'dlx'].includes(plain[0]))
    return launch(
      fromFirstNonOption(args.slice(args.findIndex((arg) => arg.text === plain[0]) + 1)),
      dir,
      home,
      nestedScripts,
    );
  const named = ['run', 'run-script'].includes(plain[0]) ? plain[1] : plain[0] === 't' ? 'test' : plain[0];
  if (named === 'proof-app') return plain.at(-1) === 'stop' ? [] : [{ launch: '`next dev`', dir, reusesServer: true }];
  let scripts: Record<string, unknown>;
  try {
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
      scripts?: Record<string, unknown>;
    };
    scripts = manifest.scripts ?? {};
  } catch {
    scripts = {};
  }
  const script = named === undefined ? undefined : scripts[named];
  if (typeof script === 'string') return launches(parseScript(script, 0).items, dir, home, nestedScripts + 1);
  const runsPackagePrograms = name !== 'npm';
  return runsPackagePrograms && named === plain[0] ? launch(fromFirstNonOption(args), dir, home, nestedScripts) : [];
}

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

const nextDevProcess = /(?:^|\/)next-server\b|(?:^|[\s/])next\s+dev\b/u;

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
  const lsofOutputEvenIfPartial =
    spawnSync('lsof', ['-a', '-d', 'cwd', '-p', servers.map((server) => server.pid).join(','), '-Fpn'], {
      encoding: 'utf8',
      timeout: 5000,
    }).stdout ?? '';
  const cwds = new Map<number, string>();
  let pid = 0;
  for (const line of lsofOutputEvenIfPartial.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1));
    else if (line.startsWith('n')) cwds.set(pid, line.slice(1));
  }
  const inCheckout = (path: string) => path === checkout || path.startsWith(`${checkout}/`);
  return servers.find(
    (server) => inCheckout(cwds.get(server.pid) ?? '') || server.command.split(/\s+/u).some(inCheckout),
  );
}

const quote = (text: string): string => `'${text.replaceAll("'", "'\\''")}'`;

export function launchGuard(
  command: string,
  cwd: string,
  home: string = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): { reason: string } | { command: string } | undefined {
  if (!env.JOB_RUNNER_HEAVY_SLOT) return undefined;
  const found = launches(parseScript(command, 0).items, cwd, home);
  if (!found.length) return undefined;
  const why = slowdownReason(env);
  const started = why && found.find((entry) => !entry.reusesServer || !runningNextDev(checkoutOf(entry.dir).checkout));
  if (started) return { reason: slowdownHint(started.launch, why, backpressureFile(env)) };
  const servers = found.filter((entry) => entry.launch === '`next dev`' && !entry.reusesServer);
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

const refuseUnsafeSoftReset = `  (
    soft='' reset='' base=HEAD
    for arg in "$@"; do
      shift
      if [ "$reset" ]; then
        case $arg in --soft) soft=yes ;; -*) ;; *) base=$arg ;; esac
      elif [ "$arg" = reset ]; then reset=yes
      else set -- "$@" "$arg"
      fi
    done
    [ "$soft" ] || exit 0
    case $base in ORIG_HEAD | HEAD@*) exit 0 ;; esac
    command git "$@" merge-base --is-ancestor "$base" HEAD 2>/dev/null
    [ $? = 1 ] || exit 0
    printf '%s\\n' "Blocked: this git reset --soft did not run; the steps before it did. $base has commits this branch does not contain, and your files predate them, so the next commit would undo them. To move the branch onto $base, commit and run: git rebase $base. To squash the branch, run: git reset --soft \\$(git merge-base HEAD $base). This is a routine redirect, not a papercut." >&2
    exit 1
  ) || return`;

const escapesGitExtendedRegexpLacks = '[bBwWsSdD]';
const grepThoseEscapesAsPerl = `  local at=global type='' escaped='' arg='' flags='' pattern=''
  for arg in "$@"; do
    shift
    flags='' pattern=''
    case $at in
      global)
        case $arg in
          grep) at=options ;;
          ${[...gitArgOptions].join(' | ')}) at=globalValue ;;
          -*) ;;
          *) at=done ;;
        esac ;;
      globalValue) at=global ;;
      value) at=options ;;
      options)
        case $arg in
          --extended-regexp) flags=E ;;
          --basic-regexp | --fixed-strings | --perl-regexp) flags=G ;;
          --max-depth | --max-count | --threads | --context | --after-context | --before-context) at=value ;;
          --) at=done pattern=$1 ;;
          --* | '(' | ')') ;;
          -*) flags=\${arg#-} ;;
          *) at=done pattern=$arg ;;
        esac
        while [ "$flags" ]; do
          case $flags in
            E*) type=E ;;
            [FGP]*) type='' ;;
            e) at=value pattern=$1 ;;
            [fmABC]) at=value ;;
            e*) pattern=$flags flags='' ;;
            [fmABCO]*) flags='' ;;
          esac
          flags=\${flags#?}
        done
        case $pattern in *\\\\${escapesGitExtendedRegexpLacks}*) escaped=yes ;; esac
        if [ "$at$type$escaped" = doneEyes ]; then set -- "$@" -P; fi ;;
    esac
    set -- "$@" "$arg"
  done
  if [ "$at$type$escaped" = optionsEyes ]; then set -- "$@" -P; fi`;

function guardedGitCommand(command: string): string {
  const runsGit = (subcommand: string, hasOption: (arg: string) => boolean): boolean =>
    commandsIn(command).some(
      ([head, ...args]) =>
        base(head.text) === 'git' &&
        args[gitSubcommandIndex(args)]?.text === subcommand &&
        args.some((arg) => hasOption(arg.text)),
    );
  const steps = [
    ...(runsGit('reset', (arg) => arg === '--soft') ? [refuseUnsafeSoftReset] : []),
    ...(new RegExp(`\\\\${escapesGitExtendedRegexpLacks}`, 'u').test(command) &&
    runsGit('grep', (arg) => /^-(?:[^-]*E|-extended-regexp$)/u.test(arg))
      ? [grepThoseEscapesAsPerl]
      : []),
  ];
  return steps.length ? `git() {\n${steps.join('\n')}\n  command git "$@"\n}\n${command}` : command;
}

export function searchGuardReason(
  command: string,
  cwd: string,
  home: string = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const noMerge = env.JOB_RUNNER_NO_MERGE === '1';
  const inLeadSession = !!env.JOB_RUNNER_HEAVY_SLOT;
  const visit = (items: Item[], start: string | undefined): string | undefined => {
    let current = start;
    let earlier = false;
    let opened = false;
    let pipedIn = false;
    let pipeHidFailure = false;
    for (const item of items) {
      if (item.kind === 'childShell') {
        const reason = visit(item.items, current);
        if (reason) return reason;
        earlier = true;
        continue;
      }
      if (item.backgroundsList) return backgroundListHint;
      const words = stripPrefixes(item.words);
      const head = words[0];
      const guarded = opened || blockOpeners.has(item.words[0]!.text);
      const runsAfterFailure = earlier && separatorsIgnoringFailure.has(item.separatorBefore) && !guarded;
      if (!pipedIn && item.separatorBefore !== '&&' && item.separatorBefore !== '||') pipeHidFailure = false;
      const runsAfterHiddenFailure = pipeHidFailure && !pipedIn && item.separatorBefore === '&&';
      pipedIn = item.pipesOutput;
      pipeHidFailure ||= item.pipesOutput;
      earlier = true;
      opened = !head && blockOpeners.has(item.words[item.words.length - 1]!.text);
      if (!head) continue;
      const name = base(head.text);
      const args = words.slice(1);
      if (name === 'cd' || name === 'pushd') {
        if (!item.inChildShell) current = changeDirectory(args, current, home);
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
      if (inLeadSession && name === 'gh' && ghWritesPr(args)) return prHint;
      if (name === 'git') {
        const gitOptions = gitOptionsBeforeSharedStash(args, home);
        if (gitOptions && hasLinkedWorktrees(current ?? cwd, gitOptions)) return stashHint;
      }
      const publishes =
        (name === 'git' && args[gitSubcommandIndex(args)]?.text === 'push') ||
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

function plainArgs(args: Word[]): string[] {
  return args
    .filter((arg, index) => !arg.text.startsWith('-') && !packageValueFlags.has(args[index - 1]?.text ?? ''))
    .map((arg) => arg.text);
}

const testFile = /\.(?:test|spec)\.[cm]?[jt]sx?$/u;
const vitestFlagsWithoutValue = new Set([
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
const optionThatMayTakeValue = (word: Word | undefined): boolean =>
  !!word &&
  word.text.startsWith('-') &&
  word.text !== '--' &&
  !word.text.includes('=') &&
  !vitestFlagsWithoutValue.has(word.text) &&
  !word.text.startsWith('--no-');
const wordsThatPickNoTests = /^(?:run|watch|dev|related|bench|list|true|false|\.)$/u;

function picksTests(words: Word[]): boolean {
  const picks = (list: Word[], matches: (text: string) => boolean): boolean =>
    list.some(
      (word, index) =>
        index > 0 && !word.text.startsWith('-') && !optionThatMayTakeValue(list[index - 1]) && matches(word.text),
    );
  if (picks(words, (text) => testFile.test(text))) return true;
  const runner = words.findLastIndex((word) => suiteRunners.has(base(word.text)));
  const isPackageScript = runner === -1;
  const scriptArgs = Math.max(
    0,
    words.findIndex((word) => word.text === '--'),
  );
  const args = words.slice(isPackageScript ? scriptArgs : runner);
  const isVitest = base(args[0]!.text) === 'vitest';
  const filtersEnd = args.findIndex(
    (word, index) => index > 0 && (isVitest ? word.text === '--' : word.text.startsWith('-')),
  );
  return picks(filtersEnd === -1 ? args : args.slice(0, filtersEnd), (text) =>
    isPackageScript ? text.startsWith('$') : !wordsThatPickNoTests.test(text),
  );
}

function runsTests(words: Word[]): boolean {
  const [head, ...args] = words as [Word, ...Word[]];
  const name = base(head.text);
  if (suiteRunners.has(name)) return true;
  const plain = plainArgs(args);
  if (packageRunners.has(name)) return suiteRunners.has(base(plain[0] ?? ''));
  if (!packageManagers.has(name)) return false;
  const [first = '', second = ''] = plain;
  if (['exec', 'x', 'dlx'].includes(first)) return suiteRunners.has(base(second));
  const script = ['run', 'run-script'].includes(first) ? second : first;
  return script === 't' || script === 'check' || suiteRunners.has(script) || script.startsWith('test');
}

type Command = [Word, ...Word[]];

function commandsIn(script: string): Command[] {
  const visit = (items: Item[]): Command[] =>
    items.flatMap((item) => {
      if (item.kind === 'childShell') return visit(item.items);
      const [head, ...args] = stripPrefixes(item.words);
      if (!head) return [];
      const flag = shells.has(base(head.text)) ? args.findIndex((arg) => /^-[a-z]*c[a-z]*$/u.test(arg.text)) : -1;
      return flag === -1 ? [[head, ...args]] : commandsIn(args[flag + 1]?.text ?? '');
    });
  return visit(parseScript(script, 0).items);
}

const gitCommandsChangingCheckout = new Set([
  'commit',
  'pull',
  'push',
  'merge',
  'rebase',
  'reset',
  'checkout',
  'switch',
  'restore',
  'cherry-pick',
  'am',
]);

export function changesCheckout(command: string): boolean {
  return commandsIn(command).some(([head, ...args]) => {
    const name = base(head.text);
    if (name === 'gh') return ghMerges(args);
    if (name === 'npm') return plainArgs(args)[0] === 'ci';
    if (name !== 'git' || args.some((arg) => arg.text === '--dry-run')) return false;
    const [subcommand, action] = args.slice(gitSubcommandIndex(args)).map((arg) => arg.text);
    return gitCommandsChangingCheckout.has(subcommand ?? '') || (subcommand === 'worktree' && action === 'add');
  });
}

export function fetchesCommits(command: string): boolean {
  return commandsIn(command).some(
    ([head, ...args]) => base(head.text) === 'git' && args[gitSubcommandIndex(args)]?.text === 'fetch',
  );
}

export function heavySlotCommand(
  command: string,
  timeout?: number,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const run = env.JOB_RUNNER_HEAVY_SLOT;
  if (!run || env.HEAVY_SLOT) return undefined;
  if (!commandsIn(command).some((words) => runsTests(words) && !picksTests(words))) return undefined;
  const wait = timeout && timeout > 0 ? Math.max(1, Math.floor(timeout / 2)) : 1800;
  return `HEAVY_SLOT_REFUSAL=${quote(heavySlotRefusal)} ${run} --wait ${wait} -- bash -c ${quote(command)}`;
}

const maxTestWorkersOutsideSlot = 2;

function testWorkersAskedFor(words: Word[]): number | 'default' | 'unreadable' {
  const args = words.map((word) => word.text);
  if (args.some((arg) => /^--(?:no-file-?parallelism|file-?parallelism=false)$/iu.test(arg))) return 1;
  const flag = args.findLastIndex((arg) => /^--max-?workers(?:=|$)/iu.test(arg));
  if (flag === -1) return 'default';
  const count = args[flag]!.split('=')[1] ?? args[flag + 1] ?? '';
  return /^\d+$/u.test(count) ? Number(count) : 'unreadable';
}

function cappedTestCommand(command: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (!env.JOB_RUNNER_HEAVY_SLOT || env.HEAVY_SLOT) return undefined;
  const asked = commandsIn(command).filter(runsTests).map(testWorkersAskedFor);
  if (!asked.length || asked.includes('unreadable')) return undefined;
  const counts = asked.filter((count) => typeof count === 'number');
  return `export VITEST_MAX_WORKERS=${Math.min(maxTestWorkersOutsideSlot, ...counts)}; ${command}`;
}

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

type Loop = { variable: string; targets: string[] };

function mentions(words: Word[], variable: string): boolean {
  return words.some((word) => new RegExp(`\\$\\{?${variable}\\b`, 'u').test(word.text));
}

export function sharedWrites(command: string): SharedWrite[] {
  const writes: SharedWrite[] = [];
  const visit = (items: Item[], enclosingLoops: Loop[] = []): void => {
    const openLoops: Loop[] = [];
    for (const item of items) {
      const around = [...enclosingLoops, ...openLoops];
      if (item.kind === 'childShell') {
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
        openLoops.push({ variable: '', targets: [] });
      if (!head) continue;
      if (head.text === 'for') {
        const list = words.findIndex((word) => word.text === 'in');
        openLoops.push({
          variable: /^[A-Za-z_]\w*$/u.test(words[1]?.text ?? '') ? words[1]!.text : '',
          targets: list === -1 ? [] : words.slice(list + 1).flatMap((word) => targetOf(word) ?? []),
        });
        continue;
      }
      if (head.text === 'done') {
        openLoops.pop();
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

function savedCallingMessageText(ctx: ExtensionContext): string {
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
    if (
      event.toolName === 'subagent' &&
      (event.input as { agent?: unknown }).agent === 'sub-lead' &&
      process.env.JOB_RUNNER_HEAVY_SLOT
    ) {
      const why = slowdownReason();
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
      const text = savedCallingMessageText(ctx);
      const unannounced = writes.filter((write) => !announces(text, write));
      if (unannounced.length) return { block: true, reason: `${notRunNote} ${sharedWriteHint(unannounced)}` };
    }
    const launched = launchGuard(event.input.command, ctx.cwd);
    if (launched && 'reason' in launched) return { block: true, reason: `${notRunNote} ${launched.reason}` };
    if (launched) event.input.command = launched.command;
    event.input.command = guardedGitCommand(event.input.command);
    event.input.command =
      heavySlotCommand(event.input.command, event.input.timeout) ??
      cappedTestCommand(event.input.command) ??
      event.input.command;
  });
}
