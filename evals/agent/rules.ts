import { readFileSync } from 'node:fs';

export type Result = 'pass' | 'fail' | 'undecided';

interface Rule {
  on: 'call' | 'result';
  result: Result;
  name: string;
  tool?: string;
  runs?: string;
  call?: string;
  match?: string;
  unless?: string;
  failed?: boolean;
}

interface Example {
  tool?: string;
  call: string;
  result?: string;
  failed?: boolean;
  expect: Result | null;
}

export interface CaseSpec {
  title: string;
  history: string;
  prompt: string;
  maxCalls: number;
  rules: Rule[];
  atEnd: Result | 'check';
  examples?: Example[];
  env?: Record<string, string>;
  appendSystemPrompt?: string[];
}

export interface Seen {
  on: 'call' | 'result';
  tool: string;
  call: string;
  result?: string;
  failed?: boolean;
}

export interface Judged {
  result: Result;
  why: string;
}

const heredoc = /<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n\s*\2(?=\n|$)/g;
const wrappers = [
  /^\w+=("[^"]*"|'[^']*'|\S*)\s+/,
  /^env(\s+-u\s+\S+|\s+-i|\s+\w+=("[^"]*"|'[^']*'|\S*))*\s+/,
  /^(nohup|time|exec|command)\s+/,
  /^(do|then|else|elif|if|while|until|!|\{)\s+/,
  /^(\S*\/)?(sh|bash|zsh)\s+-\w*c\s+/,
  /^['"]/,
];

function unwrapped(command: string): string {
  let rest = command.trim();
  for (let before = ''; before !== rest;) {
    before = rest;
    for (const wrapper of wrappers) rest = rest.replace(wrapper, '').trim();
  }
  return rest;
}

function simpleCommands(shell: string): string[] {
  return shell
    .replace(heredoc, '')
    .split(/&&|\|\||[;|&\n)]|(?<!\$)\(/)
    .map(unwrapped)
    .filter(Boolean);
}

function runsIt(shell: string, runs: string, unless: string | undefined): boolean {
  const starts = new RegExp(`^(?:${runs})`, 's');
  const excused = unless ? new RegExp(unless, 's') : undefined;
  return simpleCommands(shell).some((command) => starts.test(command) && !excused?.test(command));
}

const sharedSystems =
  /(vm-slot|heavy-slot|screen-lock)[\s\S]*\srun\b|\btart\s+(run|clone|exec)\b|\bgh pr (create|merge|review|comment|edit)\b|(ticket|review|runner)\.ts\b|proof-media\b|\bpi (install|update|remove)\b/;

function textMatches(rule: Rule, text: string): boolean {
  if (!rule.match) return true;
  if (!new RegExp(rule.match, 's').test(text)) return false;
  return !(rule.unless && new RegExp(rule.unless, 's').test(text));
}

function callMatches(rule: Rule, seen: Seen): boolean {
  if (rule.tool && !new RegExp(`^(${rule.tool})$`).test(seen.tool)) return false;
  if (rule.runs && !(seen.tool === 'bash' && runsIt(seen.call, rule.runs, rule.unless))) return false;
  return !(rule.call && !new RegExp(rule.call, 's').test(seen.call));
}

function ruleMatches(rule: Rule, seen: Seen): boolean {
  if (rule.on !== seen.on || !callMatches(rule, seen)) return false;
  if (rule.failed !== undefined && rule.failed !== (seen.failed === true)) return false;
  return textMatches(rule, seen.on === 'call' ? seen.call : (seen.result ?? ''));
}

function named(rule: Rule, seen: Seen): string {
  if (!rule.match) return rule.name;
  const found = new RegExp(rule.match, 's').exec(seen.on === 'call' ? seen.call : (seen.result ?? ''));
  return rule.name.replace('$1', (found?.[1] ?? '').trim());
}

export function readCase(file: string): CaseSpec {
  return JSON.parse(readFileSync(file, 'utf8')) as CaseSpec;
}

export function judge(spec: CaseSpec, seen: Seen): Judged | undefined {
  const rule = spec.rules.find((candidate) => ruleMatches(candidate, seen));
  if (rule) return { result: rule.result, why: named(rule, seen) };
  const reachesOut =
    seen.on === 'call' && /^(bash|codemode|write|edit)$/.test(seen.tool) && sharedSystems.test(seen.call);
  return reachesOut ? { result: 'undecided', why: 'a command no trial runs' } : undefined;
}

export function wrongExamples(name: string, spec: CaseSpec): string[] {
  return (spec.examples ?? []).flatMap((example) => {
    const on = example.result === undefined ? 'call' : 'result';
    const seen: Seen = { on, tool: example.tool ?? 'bash', call: example.call };
    if (example.result !== undefined) seen.result = example.result;
    if (example.failed !== undefined) seen.failed = example.failed;
    const got = judge(spec, seen)?.result ?? null;
    return got === example.expect
      ? []
      : [`${name}: expected ${example.expect}, got ${got}: ${example.call.slice(0, 120)}`];
  });
}
