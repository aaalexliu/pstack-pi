import { dayOf, stateFiles, type Fires } from './state-files.ts';
import { writeFireLog } from './writes.ts';

const KEPT_DAYS = 60;
const log = stateFiles['fires.json'];

export const firstDayOf = (days: number, now: Date) =>
  dayOf(new Date(now.getFullYear(), now.getMonth(), now.getDate() - days + 1));

export const readFires = (config: { worktreeRoot: string }) => JSON.parse(log.read(config) ?? '{}') as Fires;

export function saveFires(config: { worktreeRoot: string }, now = new Date()) {
  try {
    const fires = readFires(config);
    for (const [day, counts] of Object.entries(log.unsaved)) {
      const saved = (fires[day] ??= {});
      for (const [entry, count] of Object.entries(counts)) saved[entry] = (saved[entry] ?? 0) + count;
    }
    const kept = Object.entries(fires).filter(([day]) => day >= firstDayOf(KEPT_DAYS, now));
    writeFireLog(log.path(config), `${JSON.stringify(Object.fromEntries(kept.sort()), null, 2)}\n`);
    log.unsaved = {};
  } catch (error) {
    console.error('writing the fire log failed; the next pass tries again', error);
  }
}
