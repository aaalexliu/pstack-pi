import { timers } from './timers.ts';

export type Routine = { name: string; schedule: string; repo: string; title: string; prompt: string };
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export function parseSchedule(schedule: string) {
  const m = timers.routineSchedule.exec(schedule);
  if (!m)
    throw new Error(
      `Bad routine schedule "${schedule}": use "daily HH:MM" or "weekly Mon HH:MM", hours 00-23, minutes 00-59`,
    );
  return { day: m[1], hour: Number(m[2]), minute: Number(m[3]) };
}

export function lastDue(schedule: string, now: Date): Date {
  const { day, hour, minute } = parseSchedule(schedule);
  for (let back = 0; ; back++) {
    const due = new Date(now.getFullYear(), now.getMonth(), now.getDate() - back, hour, minute);
    if ((!day || DAYS[due.getDay()] === day) && due <= now) return due;
  }
}

export function startHold(description: string, now: Date): string | null {
  const line = /^[^a-z\d\n]*Start at[^a-z\d\n]*:(.*)$/im.exec(description);
  if (!line) return null;
  const m = /^(\d{4})-(\d\d)-(\d\d)(?:[ T]([01]\d|2[0-3]):([0-5]\d))?$/.exec(line[1]!.replace(/^[\W_]+|[\W_]+$/g, ''));
  const at = m && new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4] ?? 0), Number(m[5] ?? 0));
  if (!at || at.getMonth() !== Number(m[2]) - 1 || at.getDate() !== Number(m[3])) {
    return "its `Start at:` line is not a time the runner can read; write `Start at: 2026-12-01 09:00`, or `Start at: 2026-12-01` for the start of that day, in the runner Mac's local time";
  }
  return at > now
    ? `scheduled to start at ${at.toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' })}`
    : null;
}
