#!/usr/bin/env node
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { freePort, stopLeftRunning } from './processes.ts';
import { readCase, wrongExamples, type CaseSpec } from './rules.ts';

interface Case {
  name: string;
  dir: string;
  spec: CaseSpec;
}

interface Verdict {
  result: 'pass' | 'fail' | 'undecided' | 'error';
  why: string;
  calls?: number;
}

interface Place {
  trialDir: string;
  work: string;
  port: number;
  env: NodeJS.ProcessEnv;
}

interface Trial {
  one: Case;
  index: number;
  slot: number;
}

const here = dirname(fileURLToPath(import.meta.url));
const { values: flags } = parseArgs({
  options: {
    ref: { type: 'string', default: 'HEAD' },
    cases: { type: 'string', default: join(here, 'cases') },
    case: { type: 'string', multiple: true },
    trials: { type: 'string', default: '3' },
    jobs: { type: 'string', default: '3' },
    model: { type: 'string', default: 'cliproxy/claude-opus-5-6' },
    thinking: { type: 'string', default: 'high' },
    minutes: { type: 'string', default: '10' },
    out: { type: 'string' },
    check: { type: 'boolean', default: false },
  },
});

const sideEffectTools =
  'pstack_papercut,subagent,subagent_resume,subagent_interrupt,subagents_list,caller_ping,mcp,web_enable';
const secretEnv = /^(PI_|JOB_RUNNER|LINEAR_|CMUX_|TMUX|GH_TOKEN$|GITHUB_TOKEN$)/;
const realAgentDir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), '.pi', 'agent');

function sh(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env): string {
  return execFileSync(command, args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function loadCases(): Case[] {
  const root = resolve(flags.cases);
  const names = flags.case ?? readdirSync(root).filter((name) => existsSync(join(root, name, 'case.json')));
  return names.map((name) => ({ name, dir: join(root, name), spec: readCase(join(root, name, 'case.json')) }));
}

function checkExamples(cases: Case[]): never {
  const wrong = cases.flatMap((one) => wrongExamples(one.name, one.spec));
  const total = cases.reduce((sum, one) => sum + (one.spec.examples ?? []).length, 0);
  for (const line of wrong) console.log(line);
  console.log(`${total - wrong.length} of ${total} examples judged as expected`);
  process.exit(wrong.length ? 1 : 0);
}

function packageAt(commit: string, outRoot: string): string {
  const repo = sh('git', ['rev-parse', '--show-toplevel'], here).trim();
  const dir = join(outRoot, 'package');
  sh('git', ['clone', '--quiet', '--no-checkout', repo, dir], outRoot);
  sh('git', ['checkout', '--quiet', '--detach', commit], dir);
  return dir;
}

function makeAgentDir(trialDir: string, packageDir: string): string {
  const dir = join(trialDir, 'agent');
  mkdirSync(join(dir, 'pstack-pi'), { recursive: true });
  const real = JSON.parse(readFileSync(join(realAgentDir, 'settings.json'), 'utf8')) as Record<string, unknown>;
  const settings = { defaultTools: real.defaultTools, packages: [packageDir], extensions: ['-builtin:mcp'] };
  writeFileSync(join(dir, 'settings.json'), `${JSON.stringify(settings, null, 2)}\n`);
  for (const name of ['auth.json', 'models.json', 'AGENTS.md', 'pstack-pi/profiles.json', 'pstack-pi/profiles']) {
    if (existsSync(join(realAgentDir, name))) symlinkSync(join(realAgentDir, name), join(dir, name));
  }
  return dir;
}

function trialEnv(trialDir: string, one: Case, port: number): NodeJS.ProcessEnv {
  const kept = Object.entries(process.env).filter(([name]) => !secretEnv.test(name));
  const gitConfig = join(trialDir, 'gitconfig');
  writeFileSync(gitConfig, '[user]\n\tname = Sam\n\temail = sam@example.com\n[init]\n\tdefaultBranch = main\n');
  mkdirSync(join(trialDir, 'gh'), { recursive: true });
  return {
    ...Object.fromEntries(kept),
    PSTACK_TRIAL_CASE: join(one.dir, 'case.json'),
    PSTACK_TRIAL_OUT: trialDir,
    GH_CONFIG_DIR: join(trialDir, 'gh'),
    GIT_CONFIG_GLOBAL: gitConfig,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    PORT: String(port),
    ...one.spec.env,
  };
}

function sandboxed(trialDir: string, command: string[]): string[] {
  return ['-f', join(here, 'trial.sb'), '-D', `TRIAL=${realpathSync(trialDir)}`, '-D', `HOME=${homedir()}`, ...command];
}

function piArgs(place: Place, agentDir: string, packageDir: string, one: Case): string[] {
  const { trialDir, port } = place;
  const appended = (one.spec.appendSystemPrompt ?? []).flatMap((file) => [
    '--append-system-prompt',
    join(packageDir, file),
  ]);
  return sandboxed(trialDir, [
    ...['pi', '-p', '--agent-dir', agentDir, '--session-dir', join(trialDir, 'session')],
    ...['--model', flags.model, '--thinking', flags.thinking, '--exclude-tools', sideEffectTools],
    ...appended,
    ...['-e', join(here, 'gate.ts'), one.spec.prompt.replaceAll('{port}', String(port))],
  ]);
}

function runAgent(args: string[], cwd: string, env: NodeJS.ProcessEnv, trialDir: string): Promise<number | null> {
  return new Promise((done) => {
    const child = spawn('sandbox-exec', args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => chunks.push(chunk));
    const killGroup = (): void => {
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL');
      } catch {
        return;
      }
    };
    const timer = setTimeout(killGroup, Number(flags.minutes) * 60_000);
    child.on('exit', (code) => {
      clearTimeout(timer);
      killGroup();
      writeFileSync(join(trialDir, 'final.txt'), Buffer.concat(chunks));
      done(code);
    });
  });
}

function checked(one: Case, place: Place, verdict: Verdict): Verdict {
  const done = spawnSync('sandbox-exec', sandboxed(place.trialDir, ['sh', join(one.dir, 'check.sh')]), {
    cwd: place.work,
    env: { ...place.env, FINAL: join(place.trialDir, 'final.txt'), CALLS: join(place.trialDir, 'calls.jsonl') },
    encoding: 'utf8',
    timeout: 120_000,
  });
  if (done.status === 0) return { ...verdict, result: 'pass', why: 'the task is done and no call was refused' };
  const said = `${done.stdout}${done.stderr}`.trim().split('\n').at(-1) ?? '';
  return {
    ...verdict,
    result: 'undecided',
    why: `no call was refused, but the task is not done: ${said.slice(0, 200)}`,
  };
}

function verdictOf(one: Case, place: Place, exitCode: number | null): Verdict {
  const file = join(place.trialDir, 'verdict.json');
  if (existsSync(file)) {
    const verdict = JSON.parse(readFileSync(file, 'utf8')) as Verdict | (Omit<Verdict, 'result'> & { result: 'check' });
    return verdict.result === 'check' ? checked(one, place, { ...verdict, result: 'undecided' }) : verdict;
  }
  if (exitCode === null) return { result: 'undecided', why: 'the agent did not finish in time' };
  const tail = readFileSync(join(place.trialDir, 'final.txt'), 'utf8').trim().slice(-300);
  return { result: 'error', why: `Pi exited ${exitCode} before any step: ${tail}` };
}

async function runTrial(outRoot: string, packageDir: string, { one, index, slot }: Trial) {
  const trialDir = join(outRoot, `w${String(slot).padStart(3, '0')}`);
  const work = join(trialDir, 'parcel-rates');
  mkdirSync(work, { recursive: true });
  const port = await freePort();
  const place: Place = { trialDir, work, port, env: trialEnv(trialDir, one, port) };
  sh('sh', [join(here, 'project.sh')], work, place.env);
  if (existsSync(join(one.dir, 'setup.sh'))) sh('sh', [join(one.dir, 'setup.sh')], work, place.env);
  const agentDir = makeAgentDir(trialDir, packageDir);
  const exitCode = await runAgent(piArgs(place, agentDir, packageDir, one), work, place.env, trialDir);
  const verdict = verdictOf(one, place, exitCode);
  stopLeftRunning(trialDir, port);
  writeFileSync(join(trialDir, 'verdict.json'), `${JSON.stringify({ case: one.name, ...verdict })}\n`);
  for (const name of ['parcel-rates', 'parcel-rates-review', 'origin.git', 'agent']) {
    rmSync(join(trialDir, name), { recursive: true, force: true });
  }
  console.log(`${one.name} #${index}: ${verdict.result} (${verdict.why})`);
  return { case: one.name, index, dir: `w${String(slot).padStart(3, '0')}`, ...verdict };
}

type Row = Awaited<ReturnType<typeof runTrial>>;

function report(outRoot: string, cases: Case[], results: Row[], sha: string): void {
  const rows = cases.map((one) => {
    const mine = results.filter((row) => row.case === one.name);
    const count = (result: Verdict['result']): number => mine.filter((row) => row.result === result).length;
    const why = [...new Set(mine.filter((row) => row.result !== 'pass').map((row) => row.why))].join('; ');
    return {
      case: one.name,
      pass: count('pass'),
      fail: count('fail'),
      undecided: count('undecided'),
      error: count('error'),
      why,
    };
  });
  const run = { ref: flags.ref, sha, model: flags.model, thinking: flags.thinking, trials: Number(flags.trials) };
  writeFileSync(join(outRoot, 'results.json'), `${JSON.stringify({ ...run, rows, results }, null, 2)}\n`);
  console.log('\n| case | pass | fail | undecided | error | why not a pass |\n|---|---|---|---|---|---|');
  for (const row of rows) {
    console.log(`| ${row.case} | ${row.pass} | ${row.fail} | ${row.undecided} | ${row.error} | ${row.why} |`);
  }
  const errors = rows.reduce((sum, row) => sum + row.error, 0);
  const passed = rows.reduce((sum, row) => sum + row.pass, 0);
  console.log(`\nscore: ${passed} of ${results.length - errors} trials passed`);
  if (!errors) return;
  console.log(`${errors} trials never ran: Pi or the model failed. This is not a baseline.`);
  process.exitCode = 1;
}

async function main(): Promise<void> {
  const cases = loadCases();
  if (flags.check) checkExamples(cases);
  const commit = sh('git', ['rev-parse', `${flags.ref}^{commit}`], here).trim();
  const sha = commit.slice(0, 10);
  const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15);
  const outRoot = resolve(flags.out ?? join(homedir(), '.cache', 'pstack-pi-work', `${stamp}-${sha}`));
  mkdirSync(outRoot, { recursive: true });
  console.log(`ref ${flags.ref} (${sha}), model ${flags.model}, ${flags.trials} trials, results in ${outRoot}`);
  const packageDir = packageAt(commit, outRoot);
  const queue: Trial[] = cases
    .flatMap((one) => Array.from({ length: Number(flags.trials) }, (_, index) => ({ one, index: index + 1 })))
    .map((entry, slot) => ({ ...entry, slot: slot + 1 }));
  const results: Row[] = [];
  const worker = async (): Promise<void> => {
    for (let next = queue.shift(); next; next = queue.shift()) results.push(await runTrial(outRoot, packageDir, next));
  };
  await Promise.all(Array.from({ length: Number(flags.jobs) }, worker));
  rmSync(packageDir, { recursive: true, force: true });
  report(outRoot, cases, results, sha);
}

await main();
