declare const isEntry: unique symbol;
type Wait = number & { [isEntry]: true };
const seconds = (n: number) => (n * 1000) as Wait;
const minutes = (n: number) => seconds(n * 60);

export const timers = {
  poll: (config: { pollSeconds: number }) => seconds(config.pollSeconds),
  routinesAndUpdate: (config: { pollSeconds: number }) => seconds(config.pollSeconds),
  heartbeat: seconds(30),
  backupPoll: minutes(10),
  quietWhileIdle: (config: { stallMinutes: number }) => minutes(config.stallMinutes),
  quietWhileBusy: (config: { toolQuietMinutes: number }) => minutes(config.toolQuietMinutes),
  escapeToNudge: seconds(0.5),
  retypeEvent: minutes(1),
  evictWait: minutes(15),
  webhookWindow: minutes(1),
  rateLimitWait: (retryAfter: string | null) => seconds(Number(retryAfter) || 60),
  integrationLink: seconds(2),
  routineCall: seconds(30),
  routineSchedule: /^(?:daily|weekly (Sun|Mon|Tue|Wed|Thu|Fri|Sat)) ([01]\d|2[0-3]):([0-5]\d)$/,
  ping: seconds(10),
};

export const sleep = (wait: Wait) => new Promise((resolve) => setTimeout(resolve, wait));

export function every(wait: Wait, work: () => void) {
  const timer = setInterval(work, wait);
  return () => clearInterval(timer);
}

export const limit = (wait: Wait) => AbortSignal.timeout(wait);
