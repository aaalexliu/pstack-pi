import { closeSync, existsSync, fstatSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openToRead } from './state-files.ts';

export const agentDir = () => process.env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), '.pi', 'agent');
export const sessionFolder = (cwd: string) =>
  path.join(agentDir(), 'sessions', `--${cwd.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`);

type LogEntry = {
  type?: string;
  message?: { role?: string; stopReason?: string; content?: string | { text?: string }[] };
};

export function lastMessage(
  file: string,
): { role?: string; stopReason?: string; text?: string; unknown?: boolean } | null {
  const fd = openToRead(file);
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
        continue;
      }
    }
    return buffer.length < size ? { unknown: true } : null;
  } finally {
    closeSync(fd);
  }
}

const list = (dir: string) => (existsSync(dir) ? readdirSync(dir) : []);

export function subagentActivity(folder: string) {
  const artifacts = path.join(folder, 'artifacts');
  return list(artifacts).flatMap((session) => {
    const dir = path.join(artifacts, session, 'subagent-activity');
    return list(dir)
      .filter((name) => name.endsWith('.json'))
      .flatMap((name) => {
        try {
          const { updatedAt, phase } = JSON.parse(readFileSync(path.join(dir, name), 'utf8')) as {
            updatedAt?: unknown;
            phase?: unknown;
          };
          return typeof updatedAt === 'number' ? [{ at: updatedAt, busy: phase === 'active' }] : [];
        } catch {
          return [];
        }
      });
  });
}

export const reviewsDir = () => path.join(os.tmpdir(), 'job-runner-reviews');

export function reviewers(quietMs: number) {
  const dir = reviewsDir();
  return list(dir).filter((name) => {
    if (!name.endsWith('.json')) return false;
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

export const compactedSince = (log: string, since: number) =>
  log
    .split('\n')
    .slice(0, -1)
    .filter((line) => line.includes('"type":"compaction"'))
    .map((line) => JSON.parse(line) as { type: string; timestamp: string })
    .some((entry) => entry.type === 'compaction' && Date.parse(entry.timestamp) >= since);
