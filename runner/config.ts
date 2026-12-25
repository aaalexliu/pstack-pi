import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseSchedule, type Routine } from './schedule.ts';

export type Repo = { path: string; base: string; worktreeRoot?: string; merge?: boolean };
export type Config = {
  linearTokenCommand: string;
  ghTokenCommand?: string;
  team: string;
  runnerUser: string;
  askAssignee: string;
  repos: Record<string, Repo>;
  models: { lead: string; review: string };
  thinking: string;
  pollSeconds: number;
  webhookSecretCommand?: string;
  webhookPort: number;
  maxLeads: number;
  maxSwapInsPerMinute: number;
  vmLocalFallbackSlots?: number;
  stallMinutes: number;
  toolQuietMinutes: number;
  host: string;
  worktreeRoot: string;
  routines?: Routine[];
  pingUrl?: string;
};

export const repoLabels = (config: Config) =>
  Object.entries(config.repos)
    .map(([label, repo]) => `${label} (${path.basename(repo.path)})`)
    .join(', ');
export const configFile = () =>
  process.env.JOB_RUNNER_CONFIG ?? path.join(os.homedir(), '.config', 'job-runner', 'config.json');

type Defaulted =
  | 'thinking'
  | 'pollSeconds'
  | 'webhookPort'
  | 'maxLeads'
  | 'maxSwapInsPerMinute'
  | 'stallMinutes'
  | 'toolQuietMinutes'
  | 'host';
type ConfigFile = Omit<Config, Defaulted> & Partial<Pick<Config, Defaulted>>;

function checkRepo(file: string, label: string, repo: Repo) {
  if ('merge' in repo && typeof repo.merge !== 'boolean')
    throw new Error(`${file}: "repos.${label}.merge" must be true or false`);
  if ('worktreeRoot' in repo && !(typeof repo.worktreeRoot === 'string' && path.isAbsolute(repo.worktreeRoot)))
    throw new Error(`${file}: "repos.${label}.worktreeRoot" must be an absolute path`);
}

export function loadConfig(file: string): Config {
  const raw = JSON.parse(readFileSync(file, 'utf8')) as ConfigFile;
  for (const key of [
    'linearTokenCommand',
    'team',
    'runnerUser',
    'askAssignee',
    'repos',
    'models',
    'worktreeRoot',
  ] as const) {
    if (!raw[key]) throw new Error(`${file}: missing "${key}"`);
  }
  if (!raw.models.lead || !raw.models.review) throw new Error(`${file}: "models" needs "lead" and "review"`);
  for (const [label, repo] of Object.entries(raw.repos)) checkRepo(file, label, repo);
  for (const r of raw.routines ?? []) parseSchedule(r.schedule);
  return {
    thinking: 'high',
    pollSeconds: 30,
    webhookPort: 8787,
    maxLeads: 2,
    maxSwapInsPerMinute: 150_000,
    stallMinutes: 5,
    toolQuietMinutes: 60,
    host: os.hostname().replace(/\.local$/, ''),
    ...raw,
  };
}
