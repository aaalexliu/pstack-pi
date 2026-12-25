#!/usr/bin/env node
import { writeEntries } from './entries.ts';
import { firstDayOf, readFires } from './fire-log.ts';
import { configFile, loadConfig } from './config.ts';
import { stateFiles } from './state-files.ts';

const SHOWN_DAYS = 30;
const countsNothing = 'writeFireLog';

const fires = readFires(loadConfig(configFile()));
const days = Object.keys(fires)
  .filter((day) => day >= firstDayOf(SHOWN_DAYS, new Date()))
  .sort();
const totals = [...writeEntries, ...Object.keys(stateFiles)]
  .filter((entry) => entry !== countsNothing)
  .map((entry) => ({ entry, count: days.reduce((sum, day) => sum + (fires[day]![entry] ?? 0), 0) }))
  .sort((a, b) => b.count - a.count);
const none = totals.filter(({ count }) => !count);

const covered = days.length ? `has ${days.length} of them, from ${days[0]}` : 'is empty';
console.log(`Fires in the last ${SHOWN_DAYS} days. The log ${covered}.`);
for (const { entry, count } of totals) if (count) console.log(`${String(count).padStart(8)}  ${entry}`);
console.log(`\n${none.length} with none:`);
for (const { entry } of none) console.log(`          ${entry}`);
