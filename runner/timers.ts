import type { Config } from './runner.ts';

export const timers = {
  poll: (config: Config) => config.pollSeconds * 1000,
  routinesAndUpdate: (config: Config) => config.pollSeconds * 1000,
  heartbeat: 30_000,
  backupPoll: 600_000,
  quietWhileIdle: (config: Config) => config.stallMinutes * 60_000,
  quietWhileBusy: (config: Config) => config.toolQuietMinutes * 60_000,
  escapeToNudge: 500,
  retypeEvent: 60_000,
  webhookWindow: 60_000,
  rateLimitWait: (retryAfter: string | null) => (Number(retryAfter) || 60) * 1000,
  integrationLink: 2000,
  routineCall: 30_000,
  routineSchedule: /^(?:daily|weekly (Sun|Mon|Tue|Wed|Thu|Fri|Sat)) ([01]\d|2[0-3]):([0-5]\d)$/,
  ping: 10_000,
};

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
