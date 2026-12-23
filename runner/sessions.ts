import { closeSync, existsSync, fstatSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Pi's session logs as the runner reads them: a lead's heartbeat, and which `review.ts` reviewers still run. */

export const agentDir = () => process.env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), '.pi', 'agent');
/** Pi's session folder for a cwd, named the way Pi names it. */
export const sessionFolder = (cwd: string) =>
  path.join(agentDir(), 'sessions', `--${cwd.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`);

/** The fields the runner reads of one line of a Pi session log. */
type LogEntry = {
  type?: string;
  message?: { role?: string; stopReason?: string; content?: string | { text?: string }[] };
};

/**
 * The last message in the last 1 MB of a session log, or null. A tail with no whole message, such as one huge
 * screenshot result, reads as `unknown`, which counts as busy so the longer limit applies.
 */
export function lastMessage(
  file: string,
): { role?: string; stopReason?: string; text?: string; unknown?: boolean } | null {
  const fd = openSync(file, 'r');
  try {
    const size = fstatSync(fd).size;
    const buffer = Buffer.alloc(Math.min(size, 1 << 20));
    readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    for (const line of buffer.toString('utf8').trimEnd().split('\n').reverse()) {
      try {
        const entry = JSON.parse(line) as LogEntry;
        if (entry.type !== 'message') continue;
        const content = entry.message?.content;
        return {
          ...entry.message,
          text:
            typeof content === 'string'
              ? content
              : Array.isArray(content)
                ? content.map((c) => c.text ?? '').join('')
                : '',
        };
      } catch {
        /* a partial first line */
      }
    }
    return buffer.length < size ? { unknown: true } : null;
  } finally {
    closeSync(fd);
  }
}

/** `review.ts` writes one file here per PR head and round, naming its reviewer's pid, Pi session id and folder. */
export const reviewsDir = () => path.join(os.tmpdir(), 'job-runner-reviews');

/**
 * How many `review.ts` reviewers run now. One runs while its pid is alive and its Pi session log, written in the last
 * `quietMs`, does not end on the reviewer's answer. The pid alone is not enough: alex-m1 used about 15,000 pids a minute
 * on 2026-12-17, so a dead reviewer's pid soon names another process. `review.ts` checks the pid's start time with `ps`,
 * but in the runner that would be one more process. A round file with no `cwd`, from before ALE-1378, never counts.
 */
export function reviewers(quietMs: number) {
  const dir = reviewsDir();
  return (existsSync(dir) ? readdirSync(dir) : []).filter((name) => {
    if (!name.endsWith('.json')) return false;
    // review.ts may be writing the file, or its reviewer may have just ended: any read that fails means no reviewer.
    try {
      const round = JSON.parse(readFileSync(path.join(dir, name), 'utf8')) as {
        pid?: number;
        sessionId?: string;
        cwd?: string;
      };
      if (!round.cwd || !round.sessionId || !(Number(round.pid) > 0)) return false;
      process.kill(Number(round.pid), 0);
      const folder = sessionFolder(round.cwd);
      const log = readdirSync(folder).find((f) => f.endsWith(`_${round.sessionId}.jsonl`));
      if (!log || Date.now() - statSync(path.join(folder, log)).mtimeMs > quietMs) return false;
      const last = lastMessage(path.join(folder, log));
      return !(last?.role === 'assistant' && last.stopReason !== 'toolUse');
    } catch {
      return false;
    }
  }).length;
}
