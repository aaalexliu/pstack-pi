import assert from 'node:assert/strict';
import { test } from 'node:test';
import { entries, ledgerRows } from './ledger.ts';
import * as linearWrites from './linear-writes.ts';
import * as otherWrites from './writes.ts';

const headings: Record<keyof typeof entries, string> = {
  writes: 'Writes and processes',
  facts: 'State and remembered facts',
  timers: 'Timers and schedules',
  configFields: 'Config fields',
};

for (const [count, heading] of Object.entries(headings) as [keyof typeof entries, string][])
  test(`each entry of the ${count} count has one row under "${heading}", and each row names one entry`, () => {
    assert.deepEqual(
      entries[count].filter((name, i, all) => all.indexOf(name) !== i),
      [],
      'two entries share a name, so one row would cover both',
    );
    const rows = ledgerRows(heading);
    for (const row of rows) assert.equal(row.length, 3, `the row "${row[0]}" needs 3 cells`);
    const named = rows.map((row) => /^`([^`]+)`/.exec(row[0]!)?.[1] ?? row[0]!);
    const once = new Set(named);
    assert.deepEqual(
      {
        'entries with no row': entries[count].filter((name) => !once.has(name)),
        'rows with no entry': named.filter((name) => !entries[count].includes(name)),
        'entries with two rows': named.filter((name, i) => named.indexOf(name) !== i),
      },
      { 'entries with no row': [], 'rows with no entry': [], 'entries with two rows': [] },
    );
  });

test('each write counts its own fires, by its own name, but the write of the log', () => {
  const uncounted = ['tmuxRead', 'writeFireLog'];
  for (const [name, write] of Object.entries({ ...linearWrites, ...otherWrites }))
    assert.equal('entry' in write ? write.entry : null, uncounted.includes(name) ? null : name, name);
});
